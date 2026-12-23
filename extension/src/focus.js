import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {FocusIsland} from './island.js';
import {SignalSet} from './signals.js';
import {clockText, Session} from './session.js';
import {durationDialog, reportDialog} from './focusDialogs.js';

const now = () => GLib.get_monotonic_time() / 1000;

// Never use window titles, including Shell.App names derived from windows.
function identity(app) {
    if (!app)
        return null;
    const info = app.get_app_info();
    const name = info?.get_display_name() || app.get_windows()[0]?.get_wm_class();
    return name ? [app.get_id(), name] : null;
}

export class Focus {
    constructor(app) {
        this.app = app;
        this.signals = new SignalSet();
        this.session = null;
        this.dialog = null;
        this.timer = 0;
        this._pointerId = 0;
        this.island = new FocusIsland(app, () => this._togglePause(), () => this.stop());
    }

    tap(double) {
        if (this.dialog || (!this.app.modalActive && !this.app.canOwnFourFinger()))
            return;
        if (this.session) {
            if (!double)
                this.stop();
            return;
        }
        this.app.forceClose('focus');
        if (double)
            this._open(durationDialog(seconds => this.start(seconds)));
        else
            this.start(0);
    }

    _open(dialog) {
        this.dialog = dialog;
        dialog.connect('destroy', () => {
            if (this.dialog === dialog)
                this.dialog = null;
        });
        if (!dialog.open())
            dialog.destroy();
    }

    start(duration) {
        if (this.session || this.app._destroyed)
            return;
        const apps = Shell.AppSystem.get_default();
        const tracker = Shell.WindowTracker.get_default();
        this.session = new Session(now(), duration, apps.get_running().map(identity).filter(Boolean));
        const foreground = () => {
            if (this.app.modalActive || Main.overview.visible)
                this.island.dismissElapsed();
            if (!this.session.paused)
                this.session.changeFocus(now(), this.app.modalActive || Main.overview.visible
                    ? null : identity(tracker.focus_app));
        };
        this.foreground = foreground;
        this.signals.connect(tracker, 'notify::focus-app', foreground);
        this.signals.connect(Main.overview, 'showing', foreground);
        this.signals.connect(Main.overview, 'hidden', foreground);
        this.signals.connect(apps, 'app-state-changed', (_sys, app) => {
            if (this.session.paused)
                return;
            if (app.state === Shell.AppState.STOPPED) {
                this.session.changeApp(now(), [app.get_id()], false);
            } else if (app.state === Shell.AppState.RUNNING) {
                const item = identity(app);
                if (item)
                    this.session.changeApp(now(), item, true);
            }
        });
        foreground();
        this.app._settingsCard.setRunning(true);
        const panel = Main.layoutManager.panelBox;
        this.panelY = panel.translation_y;
        this.clip = panel.has_clip ? panel.get_clip() : null;
        this.signals.connect(Main.layoutManager, 'monitors-changed', () => this._place());
        this.signals.connect(panel, 'notify::height', () => this._place());
        this._place();
        if (!duration) {
            // Wayland clients can receive motion without a Shell stage event.
            // Sample the compositor pointer only while the stopwatch exists.
            this._pointerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
                const [x, y, mods] = global.get_pointer();
                const dragging = mods & (Clutter.ModifierType.BUTTON1_MASK |
                    Clutter.ModifierType.BUTTON2_MASK | Clutter.ModifierType.BUTTON3_MASK);
                if (!dragging)
                    this.island.pointerMoved(x, y);
                return GLib.SOURCE_CONTINUE;
            });
        }
        this._tick();
    }

    _restoreClip(panel) {
        if (this.clip)
            panel.set_clip(...this.clip);
        else
            panel.remove_clip();
    }

    _place() {
        const panel = Main.layoutManager.panelBox;
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;
        this.timeline?.stop();
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const w = Math.min(monitor.width, 158 * scale);
        const gap = 12 * scale;
        const countdown = this.session.duration > 0;
        this.island.place(monitor, scale, panel.height, !countdown);
        const frame = t => {
            if (countdown) {
                const inset = Math.round((panel.width - w) * 0.5 * t);
                panel.set_clip(inset, 0, panel.width - 2 * inset, panel.height);
                this.island.actor.translation_y = Math.round(gap * t);
                this.island.actor.opacity = Math.round(255 * Math.min(1, t * 2));
            }
            if (!countdown || t === 1)
                panel.translation_y = this.panelY - Math.ceil((panel.height + 1) * t);
            if (t === 1) {
                this._restoreClip(panel);
                Main.layoutManager._queueUpdateRegions?.();
            }
        };
        if (countdown)
            this.island.show();
        if (!this.app._shade.motionEnabled || panel.translation_y !== this.panelY) {
            frame(1);
            return;
        }
        frame(0);
        this.timeline = Clutter.Timeline.new_for_actor(panel, 360);
        this.timeline.connect('new-frame', (_t, ms) => frame(1 - (1 - ms / 360) ** 3));
        this.timeline.connect('completed', () => frame(1));
        this.timeline.start();
    }

    _togglePause() {
        if (!this.session)
            return;
        const at = now();
        if (this.session.duration && this.session.seconds(at) === 0) {
            this.stop();
            return;
        }
        if (this.session.paused) {
            const running = Shell.AppSystem.get_default().get_running().map(identity).filter(Boolean);
            this.session.resume(at, running);
            this.foreground();
        } else {
            this.session.pause(at);
            if (this.timer)
                GLib.source_remove(this.timer);
            this.timer = 0;
        }
        this.island.setPaused(this.session.paused);
        this._tick();
    }

    _tick() {
        const at = now();
        const seconds = this.session.seconds(at);
        if (this.session.duration && seconds === 0) {
            this.stop();
            return;
        }
        const text = clockText(seconds);
        this.app._shade.setTimer(text);
        this.island.time.text = text;
        if (this.session.paused)
            return;
        const delay = 1000 - Math.floor(this.session.elapsed(at)) % 1000;
        this.timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            this.timer = 0;
            this._tick();
            return GLib.SOURCE_REMOVE;
        });
    }

    stop(show = true) {
        if (!this.session)
            return;
        const report = this.session.finish(now());
        if (this._pointerId)
            GLib.source_remove(this._pointerId);
        this._pointerId = 0;
        this.signals.disconnectAll();
        this.foreground = null;
        this.session = null;
        if (this.timer)
            GLib.source_remove(this.timer);
        this.timer = 0;
        this.timeline?.stop();
        this.timeline = null;
        this.island.hide();
        const panel = Main.layoutManager.panelBox;
        this._restoreClip(panel);
        panel.translation_y = this.panelY;
        Main.layoutManager._queueUpdateRegions?.();
        this.app._shade.setTimer(null);
        this.app._settingsCard.setRunning(false);
        if (show && !Main.sessionMode.isLocked) {
            this.app.forceClose('report');
            this._open(reportDialog(report));
        }
    }

    destroy() {
        this.stop(false);
        this.dialog?.popModal();
        this.dialog?.destroy();
        this.island.destroy();
    }
}
