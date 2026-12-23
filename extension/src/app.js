// Rin Shade application: lifecycle, animation, modal session, debug entrypoints.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {snapTiming, settle} from './motion.js';
import {CONFIG} from './config.js';
import {SignalSet} from './signals.js';
import {Shade} from './shade.js';
import {ModalSession} from './modal.js';
import {GestureController} from './gesture.js';
import {DebugDBus} from './debug.js';
import {NotificationBoard} from './notifications.js';
import {MediaCard} from './media.js';
import {ControlsPanel} from './controls.js';
import {Focus} from './focus.js';
import {SettingsCard} from './settings.js';
import {BatteryCard} from './battery.js';
import {DownloadsCard} from './downloads.js';

Gio._promisify(Shell.Screenshot.prototype, 'screenshot');

export const STATE = {
    HIDDEN: 'hidden',
    DRAGGING: 'dragging',
    OPENING: 'opening',
    OPEN: 'open',
    PEEK: 'peek',
    CLOSING: 'closing',
};

export class RinShadeApp {
    constructor(extension, implDir) {
        this._extension = extension;
        this._implDir = implDir;
        this._destroyed = false;
        this._disableStarted = false;
        this._signals = new SignalSet();

        this._shade = null;
        this._modal = null;
        this._gesture = null;
        this._debug = null;
        this._notifications = null;
        this._media = null;
        this._controls = null;
        this._battery = null;
        this._downloads = null;

        this._glassOpacity = 1;
        this._saveGlassId = 0;
        this._uiConfigPath = GLib.build_filenamev([
            GLib.get_user_config_dir(), 'rin-shade', 'ui.json',
        ]);

        this._state = STATE.HIDDEN;
        this._progress = 0;
        this._timeline = null;
        this._fallbackId = 0;
        this._animToken = 0;
        this._watchdogId = 0;
        this._lastDragAt = 0;
        this._lastGesture = null;
    }

    async enable() {
        this._shade = new Shade(this);
        this._shade.addToChrome();

        this._modal = new ModalSession(this._shade.actor);

        this.focus = new Focus(this);
        this._settingsCard = new SettingsCard(this);
        this._gesture = new GestureController(this);
        this._gesture.enable();

        this._notifications = new NotificationBoard(this);
        this._media = new MediaCard(this);
        this._controls = new ControlsPanel(this);
        this._battery = new BatteryCard(this);
        this._downloads = new DownloadsCard(this);

        this._battery.setEmbedded?.(true);
        this._controls.attachBattery?.(this._battery.actor);

        this._glassOpacity = this._loadGlassOpacity();

        this._shade.setComponents({
            controls: this._controls.actor,
            settings: this._settingsCard.actor,
            media: this._media.actor,
            downloads: this._downloads.actor,
            notifications: this._notifications.actor,
        });

        this._shade.peek.connectSources(this._battery, this._media, this._notifications);
        this._notifications.enable();
        this._media.enable();
        this._controls.enable();
        this._battery.enable();
        this._downloads.enable();
        this.setGlassOpacity(this._glassOpacity, false);

        this._debug = new DebugDBus(this);
        this._debug.export();

        this._signals.connect(Main.sessionMode, 'updated',
            () => this._onSessionUpdated());
        this._signals.connect(Main.overview, 'showing',
            () => this._onOverviewShowing());

        this._watchdogId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT, 1, () => this._watchdog());

        this._log(`enabled (revision ${this._implDir.get_basename()})`);
    }

    // ---- public state -------------------------------------------------

    get progress() {
        return this._progress;
    }

    get state() {
        return this._state;
    }

    get shadeVisible() {
        return this._state !== STATE.HIDDEN && this._progress > 0.001;
    }

    get modalActive() {
        return !!this._modal?.active;
    }

    canOwnFourFinger() {
        try {
            return Main.sessionMode.currentMode === 'user' &&
                !Main.sessionMode.isLocked &&
                !Main.overview.visible &&
                Main.actionMode === Shell.ActionMode.NORMAL;
        } catch (_e) {
            return false;
        }
    }

    setLastGesture(info) {
        this._lastGesture = info;
    }

    // ---- drag / animation --------------------------------------------

    dragStart() {
        if (this._destroyed)
            return false;
        if (this._state === STATE.HIDDEN && !this.canOwnFourFinger())
            return false;
        this._cancelAnimation();
        if (!this._ensureShadeShown())
            return false;
        this._shade.beginDrag();
        this._state = STATE.DRAGGING;
        this._lastDragAt = GLib.get_monotonic_time() / 1000;
        return true;
    }

    dragTo(progress) {
        if (this._destroyed)
            return;
        if (!this._modal.active && !this._ensureShadeShown())
            return;
        this._lastDragAt = GLib.get_monotonic_time() / 1000;
        this._setProgress(progress);
    }

    dragEnd(target, velocity = 0) {
        if (this._destroyed || !this.modalActive)
            return;
        const delta = target - this._progress;
        const {duration, tangent} = snapTiming(delta, velocity,
            CONFIG.SNAP_MIN_MS, CONFIG.SNAP_MAX_MS);
        this._animateTo(target, duration, tangent);
    }

    openFromDebug() {
        if (this._destroyed)
            return;
        if (!this._ensureShadeShown())
            return;
        this.dragEnd(1);
    }

    setProgressFromDebug(progress) {
        if (this._destroyed)
            return;
        if (progress <= 0.001) {
            this.forceClose('debug-zero');
            return;
        }
        if (!this._ensureShadeShown())
            return;
        this._cancelAnimation();
        this._shade.beginDrag();
        this._state = progress === CONFIG.PEEK ? STATE.PEEK : STATE.OPEN;
        this._setProgress(progress);
    }

    _ensureShadeShown() {
        if (this._destroyed || !this._shade)
            return false;
        if (!this._shade.actor.visible)
            this._shade.show();
        if (!this._modal.active) {
            if (!this._modal.push()) {
                this.forceClose('modal-push-failed');
                return false;
            }
            this.focus?.foreground?.();
            this._settingsCard.refresh();
        }
        return true;
    }

    _setProgress(progress) {
        this._progress = clamp(progress, 0, 1);
        if (this._shade)
            this._shade.setProgress(this._progress);
    }

    _animateTo(target, duration, tangent) {
        this._cancelAnimation();
        const token = this._animToken;
        const start = this._progress;
        const delta = target - start;
        this._state = delta < 0 ? STATE.CLOSING : STATE.OPENING;
        this._shade.beginSnap(target);
        if (Math.abs(delta) < 0.001 || !this._shade.motionEnabled) {
            this._finishAnimation(target);
            return;
        }

        const finish = () => {
            if (token !== this._animToken)
                return;
            this._cancelAnimation();
            this._finishAnimation(target);
        };

        // The actor supplies the monitor frame clock. Always release the
        // modal grab even if the monitor disappears during a transition.
        this._fallbackId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            duration + 160, () => {
                this._fallbackId = 0;
                finish();
                return GLib.SOURCE_REMOVE;
            });
        try {
            this._timeline = Clutter.Timeline.new_for_actor(this._shade.actor, duration);
            this._timeline.connect('new-frame', (_timeline, elapsed) => {
                if (token !== this._animToken)
                    return;
                const t = Math.min(1, elapsed / duration);
                this._setProgress(start + delta * settle(t, tangent));
            });
            this._timeline.connect('completed', finish);
            this._timeline.start();
        } catch (e) {
            logError(e, 'Rin Shade: cannot start transition');
            finish();
        }
    }

    _finishAnimation(target) {
        if (this._destroyed)
            return;
        if (target === 0) {
            this.forceClose('settled');
            return;
        }
        this._state = target === CONFIG.PEEK ? STATE.PEEK : STATE.OPEN;
        this._setProgress(target);
    }

    _cancelAnimation() {
        this._animToken++;
        if (this._fallbackId) {
            GLib.source_remove(this._fallbackId);
            this._fallbackId = 0;
        }
        if (this._timeline) {
            this._timeline.stop();
            this._timeline = null;
        }
    }

    forceClose(reason) {
        if (this._destroyed)
            return;
        this._log(`forceClose: ${reason}`);
        this._gesture?.cancel();
        this._cancelAnimation();
        this._state = STATE.HIDDEN;
        this._progress = 0;
        try {
            this._shade?.setProgress(0);
            this._shade?.hide();
            this._notifications?.collapseAll();
        } catch (_e) {}
        try {
            this._modal?.pop();
            this.focus?.foreground?.();
        } catch (_e) {}
    }

    // ---- system events -------------------------------------------------

    _watchdog() {
        if (this._destroyed)
            return GLib.SOURCE_REMOVE;
        try {
            if (this._state === STATE.DRAGGING && this._lastDragAt &&
                (GLib.get_monotonic_time() / 1000 - this._lastDragAt) > 3000) {
                this._gesture.cancel();
                if (this._progress > 0.5)
                    this.dragEnd(1);
                else
                    this.forceClose('watchdog-stuck-gesture');
            }

            if (this._modal?.active) {
                if (Main.sessionMode.isLocked ||
                    Main.sessionMode.currentMode !== 'user' ||
                    Main.overview.visible) {
                    this.forceClose('watchdog-session');
                } else if (Main.actionMode !== Shell.ActionMode.SYSTEM_MODAL) {
                    this.forceClose('watchdog-action-mode');
                } else {
                    const grabActor = global.stage.get_grab_actor?.();
                    const shadeActor = this._shade?.actor;
                    if (grabActor && shadeActor &&
                        grabActor !== shadeActor &&
                        !shadeActor.contains(grabActor)) {
                        this.forceClose('watchdog-grab-actor');
                    }
                }
            }
        } catch (e) {
            logError(e, 'Rin Shade: watchdog error');
            this.forceClose('watchdog-error');
        }
        return GLib.SOURCE_CONTINUE;
    }

    _onSessionUpdated() {
        try {
            if (Main.sessionMode.isLocked ||
                Main.sessionMode.currentMode !== 'user')
                this.forceClose('session-mode');
        } catch (e) {
            logError(e, 'Rin Shade: session mode handler failed');
        }
    }

    _onOverviewShowing() {
        if (this._state !== STATE.HIDDEN)
            this.forceClose('overview-showing');
    }

    refreshGlass() {
        this.setGlassOpacity(this._glassOpacity, false);
    }

    setGlassOpacity(value, persist = true) {
        this._glassOpacity = clamp(Number(value), 0, 1);
        this._settingsCard?.setGlassOpacity(this._glassOpacity);
        this._controls?.setGlassOpacity?.(this._glassOpacity);
        this._media?.setGlassOpacity?.(this._glassOpacity);
        this._battery?.setGlassOpacity?.(this._glassOpacity);
        this._downloads?.setGlassOpacity?.(this._glassOpacity);
        this._notifications?.setGlassOpacity?.(this._glassOpacity);
        if (persist)
            this._scheduleGlassSave();
    }

    _loadGlassOpacity() {
        try {
            const [ok, contents] = GLib.file_get_contents(this._uiConfigPath);
            if (!ok)
                return 1;
            const data = JSON.parse(new TextDecoder().decode(contents));
            const value = Number(data.glassOpacity);
            return Number.isFinite(value) ? clamp(value, 0, 1) : 1;
        } catch (_e) {
            return 1;
        }
    }

    _scheduleGlassSave() {
        if (this._saveGlassId) {
            GLib.source_remove(this._saveGlassId);
            this._saveGlassId = 0;
        }
        this._saveGlassId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, 400, () => {
                this._saveGlassId = 0;
                this._saveGlassOpacity();
                return GLib.SOURCE_REMOVE;
            });
    }

    _saveGlassOpacity() {
        try {
            GLib.mkdir_with_parents(
                GLib.path_get_dirname(this._uiConfigPath), 0o755);
            GLib.file_set_contents(this._uiConfigPath,
                JSON.stringify({glassOpacity: this._glassOpacity}));
        } catch (e) {
            logError(e, 'Rin Shade: failed to save glass opacity');
        }
    }

    closeAndActivate(callback) {
        this.forceClose('activate');
        GLib.idle_add_once(GLib.PRIORITY_DEFAULT, () => {
            try {
                callback();
            } catch (e) {
                logError(e, 'Rin Shade: activate callback failed');
            }
        });
    }

    // ---- debug ---------------------------------------------------------

    getDebugState() {
        let actionMode = -1;
        let sessionMode = 'unknown';
        let overviewVisible = false;
        let monitor = null;
        let bannerBlocked = null;
        try {
            actionMode = Main.actionMode;
            sessionMode = Main.sessionMode.currentMode;
            overviewVisible = Main.overview.visible;
            bannerBlocked = Main.messageTray?._bannerBlocked ?? null;
            const m = this._shade?.monitor;
            if (m)
                monitor = `${m.width}x${m.height}`;
        } catch (_e) {}
        return JSON.stringify({
            state: this._state,
            progress: this._progress,
            modal: this.modalActive,
            actionMode,
            sessionMode,
            overviewVisible,
            monitor,
            bannerBlocked,
            glassOpacity: this._glassOpacity,
            focus: this.focus?.session ? (this.focus.session.duration ? 'countdown' : 'elapsed') : null,
            fastTapReady: this._gesture?.fastTapReady ?? false,
            lastGesture: this._lastGesture,
        });
    }

    async captureScreenshot(path) {
        try {
            const shooter = new Shell.Screenshot();
            const stream = Gio.MemoryOutputStream.new_resizable();
            await shooter.screenshot(false, stream);
            stream.close(null);
            const bytes = stream.steal_as_bytes();
            const ok = GLib.file_set_contents(path, bytes.get_data());
            return ok ? path : 'ERROR: file_set_contents failed';
        } catch (e) {
            logError(e, 'Rin Shade: screenshot failed');
            return `ERROR: ${e}`;
        }
    }

    _log(message) {
        if (CONFIG.DEBUG_LOG)
            console.log(`[rin-shade] ${message}`);
    }

    // ---- teardown ------------------------------------------------------

    disable() {
        if (this._disableStarted)
            return;
        this._disableStarted = true;

        if (this._watchdogId) {
            GLib.source_remove(this._watchdogId);
            this._watchdogId = 0;
        }

        this.forceClose('disable');
        this._destroyed = true;

        try {
            this._debug?.destroy();
        } catch (e) {
            logError(e, 'Rin Shade: debug teardown failed');
        }

        try {
            this._gesture?.disable();
        } catch (e) {
            logError(e, 'Rin Shade: gesture teardown failed');
        }

        this._signals.disconnectAll();
        try {
            this.focus?.destroy();
        } catch (e) {
            logError(e, 'Rin Shade: focus teardown failed');
        }
        this._settingsCard?.destroy();

        if (this._saveGlassId) {
            GLib.source_remove(this._saveGlassId);
            this._saveGlassId = 0;
        }
        this._saveGlassOpacity();

        // Stop the components but do NOT destroy their actors here: the
        // actors are children of the shade and are destroyed together with it.
        try {
            this._media?.disable();
        } catch (e) {
            logError(e, 'Rin Shade: media teardown failed');
        }

        try {
            this._controls?.disable();
        } catch (e) {
            logError(e, 'Rin Shade: controls teardown failed');
        }

        try {
            this._battery?.disable();
        } catch (e) {
            logError(e, 'Rin Shade: battery teardown failed');
        }

        try {
            this._downloads?.disable();
        } catch (e) {
            logError(e, 'Rin Shade: downloads teardown failed');
        }

        try {
            this._notifications?.disable();
        } catch (e) {
            logError(e, 'Rin Shade: notification teardown failed');
        }

        try {
            this._shade?.destroy();
        } catch (e) {
            logError(e, 'Rin Shade: shade teardown failed');
        }

        this._debug = null;
        this._gesture = null;
        this._modal = null;
        this._notifications = null;
        this._media = null;
        this._controls = null;
        this._battery = null;
        this._downloads = null;
        this._shade = null;
        this._log('disabled');
    }
}

function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
}
