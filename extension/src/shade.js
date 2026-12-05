// The shade actor tree and progress-driven layout.

import Clutter from 'gi://Clutter';
import Gdk from 'gi://Gdk';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {CSS} from './config.js';
import {Wallpaper} from './wallpaper.js';
import {makeBox} from './layout.js';

const CLOCK_WIDTH = 900;
const CLOCK_HEIGHT = 300;
const LEFT_X = 100;
const LEFT_WIDTH = 620;
const RIGHT_WIDTH = 520;

export class Shade {
    constructor(app) {
        this._app = app;
        this._progress = 0;
        this._destroyed = false;
        this._monitor = Main.layoutManager.primaryMonitor;

        this.actor = new St.Widget({
            name: 'rin-shade',
            style_class: CSS.shade,
            reactive: true,
            can_focus: true,
            visible: false,
            clip_to_allocation: false,
        });

        this._dim = new St.Widget({
            style_class: CSS.dim,
            reactive: false,
            x_expand: true,
            y_expand: true,
        });
        this.actor.add_child(this._dim);

        this._curtain = new St.Widget({
            style_class: CSS.curtain,
            reactive: false,
            clip_to_allocation: false,
        });
        this.actor.add_child(this._curtain);

        this._wallpaperActor = new St.Widget({style_class: CSS.wallpaper});
        this._tint = new St.Widget({style_class: CSS.tint});
        this._curtain.add_child(this._wallpaperActor);
        this._curtain.add_child(this._tint);

        // Content is absolutely positioned so sections can be revealed by the
        // curtain clip without a layout pass during the drag.
        this._content = new St.Widget({
            name: 'rin-lock-content',
            style_class: CSS.content,
            clip_to_allocation: false,
        });
        this._curtain.add_child(this._content);

        this._batteryActor = null;
        this._controlsActor = null;
        this._mediaActor = null;
        this._downloadsActor = null;
        this._notificationsActor = null;
        this._glassSliderActor = null;
        this._componentVisibleIds = [];

        this._timeLabel = new St.Label({
            text: '00:00',
            style_class: CSS.clockTime,
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._dateLabel = new St.Label({
            text: '',
            style_class: CSS.clockDate,
            x_align: Clutter.ActorAlign.CENTER,
        });

        this._clockBox = makeBox({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: CSS.clockBox,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            spacing: 2,
        });
        this._clockBox.add_child(this._timeLabel);
        this._clockBox.add_child(this._dateLabel);
        this._content.add_child(this._clockBox);

        this._edgeShadow = new St.Widget({
            style_class: CSS.edgeShadow,
            reactive: false,
        });
        this._edgeRim = new St.Widget({
            style_class: CSS.edgeRim,
            reactive: false,
        });
        this.actor.add_child(this._edgeShadow);
        this.actor.add_child(this._edgeRim);

        this._edgeRadius = 0;
        this._lastStripPaint = 0;
        this._edgeStripBroken = false;
        this._edgeStrip = new St.DrawingArea({visible: false});
        this._edgeStrip.connect('repaint', () => this._paintEdgeStrip());
        this.actor.add_child(this._edgeStrip);

        this._wallpaper = new Wallpaper(this._wallpaperActor, () => {
            try {
                this._edgeStrip?.queue_repaint();
            } catch (_e) {}
        });

        this._keyId = this.actor.connect('key-press-event',
            this._onKeyPress.bind(this));

        this._monitorsId = Main.layoutManager.connect('monitors-changed',
            () => {
                this._monitor = Main.layoutManager.primaryMonitor;
                this._layout();
            });

        this._layout();
        this._updateClock();
        this._clockId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT, 30, () => {
                if (this._destroyed)
                    return GLib.SOURCE_REMOVE;
                this._updateClock();
                return GLib.SOURCE_CONTINUE;
            });
    }

    setComponents({
        battery = null,
        controls = null,
        media = null,
        downloads = null,
        notifications = null,
        glassSlider = null,
    }) {
        this._batteryActor = battery;
        this._controlsActor = controls;
        this._mediaActor = media;
        this._downloadsActor = downloads;
        this._notificationsActor = notifications;
        this._glassSliderActor = glassSlider;

        for (const actor of [battery, controls, media, downloads,
            notifications, glassSlider]) {
            if (actor && actor.get_parent() !== this._content)
                this._content.add_child(actor);
        }

        for (const id of this._componentVisibleIds) {
            try {
                id[0].disconnect(id[1]);
            } catch (_e) {}
        }
        this._componentVisibleIds = [];
        for (const actor of [controls, media, downloads]) {
            if (!actor)
                continue;
            const id = actor.connect('notify::visible',
                () => this._layoutSections());
            this._componentVisibleIds.push([actor, id]);
        }

        this._layout();
    }

    addToChrome() {
        Main.layoutManager.addTopChrome(this.actor);
        this.actor.hide();
    }

    raise() {
        try {
            Main.uiGroup.set_child_above_sibling(this.actor, null);
        } catch (_e) {
            // not fatal
        }
    }

    show() {
        this.actor.show();
        this.raise();
    }

    hide() {
        this.actor.hide();
    }

    get monitor() {
        return this._monitor;
    }

    get progress() {
        return this._progress;
    }

    setProgress(progress) {
        if (this._destroyed)
            return;
        this._progress = clamp(progress, 0, 1);

        if (this._progress <= 0.001) {
            this._dim.opacity = 0;
            this._curtain.remove_clip();
            this._edgeShadow.hide();
            this._edgeRim.hide();
            this.actor.hide();
            return;
        }

        if (!this.actor.visible) {
            this.actor.show();
            this.raise();
        }
        const {width, height} = this._monitor;
        const edgeY = Math.max(1, Math.round(height * this._progress));

        this._dim.opacity = Math.round(0.35 * this._progress * 255);
        this._curtain.show();

        const stripHeight = 48;
        const pixbuf = this._wallpaper?.getBlurredPixbuf?.();
        const canRound = pixbuf && !this._edgeStripBroken &&
            edgeY > stripHeight + 6 && this._progress < 0.995;

        if (canRound) {
            const radius = Math.min(44,
                Math.max(0, (height - edgeY) * 0.6));
            this._edgeRadius = radius;
            this._curtain.set_clip(0, 0, width,
                Math.max(1, edgeY - stripHeight));
            this._edgeStrip.set_position(0, edgeY - stripHeight);
            this._edgeStrip.show();
            const now = GLib.get_monotonic_time() / 1000;
            if (now - this._lastStripPaint > 33) {
                this._lastStripPaint = now;
                this._edgeStrip.queue_repaint();
            }
            this._edgeRim.hide();
        } else {
            this._edgeRadius = 0;
            this._curtain.set_clip(0, 0, width, edgeY);
            this._edgeStrip.hide();
            if (this._progress >= 0.995) {
                this._edgeRim.hide();
                this._edgeShadow.hide();
            } else {
                this._edgeRim.show();
                this._edgeRim.set_position(0, Math.max(0, edgeY - 1));
            }
        }

        if (this._progress > 0.005) {
            this._edgeShadow.show();
            this._edgeShadow.set_position(0, edgeY);
        } else {
            this._edgeShadow.hide();
        }

        // Keep per-frame work minimal during the pull: the curtain clip
        // already reveals sections in order.  Only the clock fades in.
        const clockReveal = smoothstep(0.04, 0.5, this._progress);
        this._clockBox.opacity = Math.round(255 * clockReveal);
    }

    _paintEdgeStrip() {
        if (this._destroyed || !this._edgeStrip || this._edgeStripBroken)
            return;
        const area = this._edgeStrip;
        const width = area.width;
        const height = area.height;
        const radius = Math.min(this._edgeRadius, height, width / 2);
        if (width <= 0 || height <= 0 || radius <= 0)
            return;

        try {
            const cr = area.get_context();
            cr.save();

            // Rounded-bottom sheet path: the strip replaces the last 48px of
            // the curtain, so only the two bottom corners need rounding.
            cr.newSubPath();
            cr.moveTo(0, 0);
            cr.lineTo(width, 0);
            cr.lineTo(width, height - radius);
            cr.arc(width - radius, height - radius, radius, 0, Math.PI / 2);
            cr.lineTo(radius, height);
            cr.arc(radius, height - radius, radius, Math.PI / 2, Math.PI);
            cr.lineTo(0, 0);
            cr.closePath();
            cr.clip();

            const pixbuf = this._wallpaper?.getBlurredPixbuf?.();
            const stripTop = Math.max(0, area.y);
            if (pixbuf) {
                const pw = pixbuf.get_width();
                const ph = pixbuf.get_height();
                const screenHeight = this._monitor.height;
                cr.save();
                cr.scale(width / pw, screenHeight / ph);
                cr.translate(0, -stripTop * ph / screenHeight);
                Gdk.cairo_set_source_pixbuf(cr, pixbuf, 0, 0);
                cr.paint();
                cr.restore();
            } else {
                cr.setSourceRGBA(0.055, 0.07, 0.10, 1);
                cr.paint();
            }

            // Match the vertical tint gradient at this strip's screen position.
            const screenHeight = this._monitor.height;
            const tintAlpha = Math.max(0, Math.min(1,
                0.46 - 0.24 * ((stripTop + height / 2) / screenHeight)));
            cr.setSourceRGBA(0, 0, 0, tintAlpha);
            cr.paint();

            // A short rim along the rounded bottom edge.
            cr.setSourceRGBA(1, 1, 1, 0.26);
            cr.rectangle(0, height - 1, width, 1);
            cr.fill();

            cr.restore();
        } catch (e) {
            this._edgeStripBroken = true;
            try {
                this._edgeStrip.hide();
            } catch (_e) {}
            logError(e, 'Rin Shade: rounded edge paint failed');
        }
    }

    _onKeyPress(_actor, event) {
        const symbol = event.get_key_symbol();
        if (symbol === Clutter.KEY_Escape)
            this._app.forceClose('escape');
        // Swallow every key while the shade is modal.
        return Clutter.EVENT_STOP;
    }

    _layout() {
        if (this._destroyed || !this._monitor)
            return;
        const {x, y, width, height} = this._monitor;
        this.actor.set_position(x, y);
        this.actor.set_size(width, height);

        this._dim.set_position(0, 0);
        this._dim.set_size(width, height);

        this._curtain.set_position(0, 0);
        this._curtain.set_size(width, height);

        this._wallpaperActor.set_position(0, 0);
        this._wallpaperActor.set_size(width, height);
        this._tint.set_position(0, 0);
        this._tint.set_size(width, height);

        this._content.set_position(0, 0);
        this._content.set_size(width, height);

        this._layoutSections();

        this.setProgress(this._progress);
    }

    _layoutSections() {
        if (this._destroyed || !this._monitor)
            return;
        const {width, height} = this._monitor;

        // Clock: screen centre.
        this._clockBox.set_position(
            Math.round((width - CLOCK_WIDTH) / 2),
            Math.round(height / 2 - 140));
        this._clockBox.set_size(CLOCK_WIDTH, CLOCK_HEIGHT);

        // Battery card: top-right, aligned with the right column edge.
        if (this._batteryActor) {
            this._batteryActor.set_position(width - 100 - 240, 64);
            this._batteryActor.set_size(240, 64);
        }

        // Notifications: left column.
        if (this._notificationsActor) {
            this._notificationsActor.set_position(LEFT_X, 280);
            this._notificationsActor.set_size(
                Math.min(LEFT_WIDTH, width - 2 * LEFT_X),
                Math.max(120, height - 340));
        }

        // Controls, media and downloads: right column.
        const rightX = width - 100 - RIGHT_WIDTH;
        let rightY = 300;

        if (this._controlsActor) {
            const visible = this._controlsActor.visible;
            this._controlsActor.set_position(rightX, rightY);
            this._controlsActor.set_size(RIGHT_WIDTH, 180);
            if (visible)
                rightY += 192;
        }
        if (this._mediaActor) {
            const visible = this._mediaActor.visible;
            this._mediaActor.set_position(rightX, rightY);
            this._mediaActor.set_size(RIGHT_WIDTH, 100);
            if (visible)
                rightY += 112;
        }
        if (this._downloadsActor) {
            const visible = this._downloadsActor.visible;
            let downloadHeight = 140;
            try {
                const preferred = this._downloadsActor.get_preferred_height(
                    RIGHT_WIDTH);
                const natural = Array.isArray(preferred)
                    ? preferred[1] : preferred;
                if (Number.isFinite(natural) && natural > 0)
                    downloadHeight = clamp(Math.ceil(natural), 100, 240);
            } catch (_e) {}
            this._downloadsActor.set_position(rightX, rightY);
            this._downloadsActor.set_size(RIGHT_WIDTH, downloadHeight);
            if (visible)
                rightY += downloadHeight + 12;
        }

        // Glass-opacity slider: bottom-right.
        if (this._glassSliderActor) {
            this._glassSliderActor.set_position(width - 100 - 320, height - 96);
            this._glassSliderActor.set_size(320, 40);
        }
    }

    _updateClock() {
        if (this._destroyed)
            return;
        const now = new Date();
        this._timeLabel.text = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
        try {
            const fmt = new Intl.DateTimeFormat('zh-CN', {
                month: 'long',
                day: 'numeric',
                weekday: 'long',
            });
            this._dateLabel.text = fmt.format(now);
        } catch (_e) {
            this._dateLabel.text = `${now.getMonth() + 1}月${now.getDate()}日`;
        }
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        if (this._clockId) {
            GLib.source_remove(this._clockId);
            this._clockId = 0;
        }
        if (this._monitorsId) {
            try {
                Main.layoutManager.disconnect(this._monitorsId);
            } catch (_e) {}
            this._monitorsId = 0;
        }
        if (this._keyId) {
            try {
                this.actor.disconnect(this._keyId);
            } catch (_e) {}
            this._keyId = 0;
        }
        for (const id of this._componentVisibleIds) {
            try {
                id[0].disconnect(id[1]);
            } catch (_e) {}
        }
        this._componentVisibleIds = [];
        try {
            this._wallpaper?.destroy();
        } catch (_e) {}
        this._wallpaper = null;
        try {
            Main.layoutManager.removeChrome(this.actor);
        } catch (_e) {}
        try {
            this.actor.destroy();
        } catch (_e) {}
        this.actor = null;
    }
}

function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
}

function smoothstep(edge0, edge1, x) {
    const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
    return t * t * (3 - 2 * t);
}
