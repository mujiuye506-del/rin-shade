import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {inIslandArea} from './motion.js';

const center = Clutter.ActorAlign.CENTER;

function action(label, style, callback) {
    const button = new St.Button({
        label, accessible_name: label, style_class: 'rin-island-action ' + style,
        visible: false, can_focus: true,
    });
    button.connect('clicked', callback);
    return button;
}

export class FocusIsland {
    constructor(app, pause, stop) {
        this.app = app;
        this.amount = 0;
        this.actor = new St.Widget({
            style_class: 'rin-island', reactive: true, track_hover: true, visible: false,
        });
        this.time = new St.Label({
            style_class: 'rin-island-time', x_align: center, y_align: center,
        });
        this.clock = new St.Button({
            child: this.time, accessible_name: '查看专注时间', can_focus: true,
        });
        this.clock.connect('clicked', () => {
            if (app.canOwnFourFinger())
                app.openFromDebug();
        });
        this.pause = action('暂停', 'rin-island-pause', pause);
        this.stop = action('结束', 'rin-island-stop', stop);
        this._leaveId = 0;
        for (const child of [this.pause, this.clock, this.stop])
            this.actor.add_child(child);
        this.actor.connect('notify::hover', () => this._syncHover());
    }

    show() {
        // Shell manages visibility of tracked actors on fullscreen changes.
        // Keep the hidden stopwatch out of the input region entirely.
        if (!this.actor.get_parent()) {
            this.actor.show();
            Main.layoutManager.addTopChrome(this.actor, {trackFullscreen: !this.elapsed});
        }
    }

    pointerMoved(x, y) {
        if (!this.monitor || !this.elapsed)
            return;
        const inside = inIslandArea(this.monitor, this.scale, this.height,
            this.revealed, x, y);
        if (inside) {
            if (this._leaveId)
                GLib.source_remove(this._leaveId);
            this._leaveId = 0;
            if (!this.revealed && this.app.canOwnFourFinger()) {
                this.revealed = true;
                this.show();
                this._expand(true);
            }
        } else if (this.revealed && !this._leaveId) {
            this._leaveId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
                this._leaveId = 0;
                this.revealed = false;
                this._expand(false);
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    dismissElapsed() {
        if (this.elapsed)
            this._detach();
    }

    _syncHover() {
        if (this.elapsed || !this.actor.visible)
            return;
        if (this._leaveId)
            GLib.source_remove(this._leaveId);
        this._leaveId = 0;
        if (this.actor.hover) {
            this._expand(true);
        } else {
            // Crossing from the clock into a button can send leave before enter.
            this._leaveId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 80, () => {
                this._leaveId = 0;
                this._expand(false);
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    place(monitor, scale, height, elapsed) {
        this.elapsed = elapsed;
        this.monitor = monitor;
        this.scale = scale;
        this.height = Math.max(44 * scale, height);
        this.width = Math.min(monitor.width, 158 * scale);
        this._layout(this.amount);
    }

    _layout(amount) {
        this.amount = amount;
        const {monitor, scale, height, width} = this;
        const side = Math.round(Math.min(68 * scale, (monitor.width - width) / 2) * amount);
        // Anchor the time at the monitor midpoint throughout the transition.
        this.actor.set_size(width + 2 * side, height);
        this.actor.set_position(monitor.x + Math.round((monitor.width - width) / 2) - side,
            monitor.y);
        if (this.elapsed) {
            this.actor.translation_y = Math.round((height + 12 * scale) * amount - height);
            this.actor.opacity = Math.round(255 * amount);
        }
        this.clock.set_position(side, 0);
        this.clock.set_size(width, height);
        const fade = Math.max(0, (amount - 0.55) / 0.45);
        for (const button of [this.pause, this.stop]) {
            button.visible = fade > 0;
            button.opacity = Math.round(255 * fade);
            button.reactive = amount >= 0.95;
            button.set_size(60 * scale, 32 * scale);
            button.set_position(button === this.pause ? 6 * scale : width + 2 * side - 66 * scale,
                Math.round((height - 32 * scale) / 2));
        }
    }

    _expand(open) {
        this.timeline?.stop();
        this.timeline = null;
        const start = this.amount;
        const end = Number(open);
        const finish = () => {
            this.timeline = null;
            this._layout(end);
            if (this.elapsed && !open)
                this._detach();
        };
        if (start === end || !this.app._shade.motionEnabled) {
            finish();
            return;
        }
        const duration = open ? 190 : 160;
        this.timeline = Clutter.Timeline.new_for_actor(this.actor, duration);
        this.timeline.connect('new-frame', (_t, ms) => {
            const t = Math.min(ms / duration, 1);
            this._layout(end + (start - end) * (1 - t) ** 3);
        });
        this.timeline.connect('completed', finish);
        this.timeline.start();
    }

    setPaused(paused) {
        this.pause.label = this.pause.accessible_name = paused ? '继续' : '暂停';
        if (paused)
            this.time.add_style_class_name('rin-island-paused');
        else
            this.time.remove_style_class_name('rin-island-paused');
    }

    _detach() {
        this.revealed = false;
        this.timeline?.stop();
        this.timeline = null;
        this.actor.hide();
        if (this.actor.get_parent())
            Main.layoutManager.removeChrome(this.actor);
        if (this._leaveId)
            GLib.source_remove(this._leaveId);
        this._leaveId = 0;
        this.amount = 0;
        if (this.elapsed && this.monitor)
            this._layout(0);
    }

    hide() {
        this._detach();
        this.setPaused(false);
    }

    destroy() {
        this.hide();
        this.actor.destroy();
    }
}
