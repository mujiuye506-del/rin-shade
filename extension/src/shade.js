// The shade actor tree and progress-driven layout.

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {ensureActorVisibleInScrollView} from 'resource:///org/gnome/shell/misc/animationUtils.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Peek} from './peek.js';
import {CONFIG, CSS} from './config.js';
import {Wallpaper} from './wallpaper.js';
import {curtainHeight, edgeRadius, shadeLayout, reveal} from './motion.js';
import {makeBox} from './layout.js';

// Only the wallpaper and tint are composited. The cards and text stay
// native. A single distance field shapes the glass, rim and drop shadow.
function roundedEdge() {
    if (!Clutter.ShaderEffect.new_with_snippet)
        return null;
    const snippet = Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT,
        'uniform vec4 rinBounds;', `
        vec2 pos = cogl_tex_coord0_in.st * rinBounds.xy;
        float radius = rinBounds.w;
        float y = pos.y - rinBounds.z;
        if (y > -radius - 2.0) {
            float x = min(pos.x, rinBounds.x - pos.x);
            vec2 q = vec2(radius - x, y + radius);
            float d = length(max(q, vec2(0.0))) + min(max(q.x, q.y), 0.0) - radius;
            float coverage = 1.0 - smoothstep(-0.6, 0.6, d);
            float rim = smoothstep(-1.6, -0.5, d) * 0.38;
            float shadow = 0.36 * (1.0 - smoothstep(0.0, 28.0, max(0.0, d)));
            vec4 glass = mix(cogl_color_out, vec4(1.0), rim);
            cogl_color_out = mix(vec4(0.012, 0.024, 0.078, 1.0) * shadow, glass, coverage);
        }`);
    const effect = Clutter.ShaderEffect.new_with_snippet(snippet);
    effect.enabled = false;
    return effect;
}

function column() {
    const scroll = new St.ScrollView({
        overlay_scrollbars: true,
        hscrollbar_policy: St.PolicyType.NEVER,
        vscrollbar_policy: St.PolicyType.AUTOMATIC,
    });
    scroll.set_child(new St.BoxLayout({
        orientation: Clutter.Orientation.VERTICAL,
        style_class: 'rin-column',
    }));
    return scroll;
}

function place(actor, rect) {
    actor.set_position(rect.x, rect.y);
    actor.set_size(rect.width, rect.height);
}

function enter(actor, amount, lift) {
    actor.opacity = Math.round(amount * 255);
    actor.translation_y = Math.round((amount - 1) * lift);
}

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
            clip_to_allocation: true,
        });

        this._dim = new St.Button({
            style_class: CSS.dim,
            can_focus: false,
            x_expand: true,
            y_expand: true,
        });
        this._dim.connect('clicked', () => {
            if (app.state === 'peek')
                app.dragEnd(0);
        });
        this.actor.add_child(this._dim);

        this._curtain = new St.Widget({
            reactive: true,
            clip_to_allocation: false,
        });
        this.actor.add_child(this._curtain);

        this._backdrop = new St.Widget({style_class: CSS.curtain, clip_to_allocation: true});
        this.actor.insert_child_below(this._backdrop, this._curtain);
        this._round = roundedEdge();
        if (this._round)
            this._backdrop.add_effect(this._round);
        this._wallpaperActor = new St.Widget({style_class: CSS.wallpaper});
        this._tint = new St.Widget({style_class: CSS.tint});
        this._backdrop.add_child(this._wallpaperActor);
        this._backdrop.add_child(this._tint);

        // Content is absolutely positioned so sections can be revealed by the
        // curtain clip without a layout pass during the drag.
        this._content = new St.Widget({
            name: 'rin-lock-content',
            style_class: CSS.content,
            clip_to_allocation: false,
        });
        this._curtain.add_child(this._content);

        this._left = column();
        this._right = column();
        this._content.add_child(this._left);
        this._content.add_child(this._right);
        this._settings = St.Settings.get();
        this._theme = St.ThemeContext.get_for_stage(global.stage);
        this._scaleId = this._theme.connect('notify::scale-factor', () => this._layout());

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
        this._timer = makeBox({visible: false, x_align: Clutter.ActorAlign.CENTER,
            style_class: 'rin-focus-clock'});
        this._digits = [0, 1, 2].map(() => {
            const label = new St.Label({y_align: Clutter.ActorAlign.CENTER});
            this._timer.add_child(label);
            return label;
        });
        this._clockBox.add_child(this._timer);
        const calendar = makeBox({spacing: 16, x_align: Clutter.ActorAlign.CENTER});
        const rule = () => new St.Widget({
            style_class: 'rin-clock-rule', y_align: Clutter.ActorAlign.CENTER,
        });
        calendar.add_child(rule());
        calendar.add_child(this._dateLabel);
        calendar.add_child(rule());
        this._clockBox.add_child(calendar);
        this._clockBox.set_pivot_point(0.5, 0.5);
        this._wallpaperActor.set_pivot_point(0.5, 0.5);
        this._content.add_child(this._clockBox);
        this.peek = new Peek(app);
        this._curtain.add_child(this.peek.actor);
        this._focusMode = false;
        this._clockBox.reactive = true;
        this._clockBox.connect('button-press-event', (_actor, event) => {
            if (event.get_button() !== 1)
                return Clutter.EVENT_PROPAGATE;
            this._toggleFocus();
            return Clutter.EVENT_STOP;
        });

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

        this._wallpaper = new Wallpaper(this._wallpaperActor, () => app.refreshGlass());

        this._keyId = this.actor.connect('key-press-event',
            this._onKeyPress.bind(this));

        this._monitorsId = Main.layoutManager.connect('monitors-changed',
            () => {
                this._monitor = Main.layoutManager.primaryMonitor;
                this._layout();
            });

        this._layout();
    }

    setTimer(text) {
        if (text) {
            text.split(':').forEach((value, i) => {
                this._digits[i].text = (i ? ':' : '') + value;
            });
        }
        if (this._timer.visible !== !!text) {
            this._timer.visible = !!text;
            this._layout();
        }
    }

    setComponents({controls, settings, media, downloads, notifications}) {
        this._left.child.add_child(notifications);
        for (const actor of [settings, controls, media, downloads])
            this._right.child.add_child(actor);
    }

    scrollToLatest() {
        this._left.vadjustment.value = 0;
        this._focusMode = false;
    }

    get motionEnabled() {
        return this._settings.enable_animations && !this._settings.reduced_motion;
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
        this._updateClock();
        this._left.vadjustment.value = 0;
        this._right.vadjustment.value = 0;
        this.actor.show();
        this.raise();
    }

    hide() {
        if (this._clockId) {
            GLib.source_remove(this._clockId);
            this._clockId = 0;
        }
        this.actor.hide();
        this._focusMode = false;
        this.beginDrag();
    }

    get monitor() {
        return this._monitor;
    }

    get progress() {
        return this._progress;
    }

    beginDrag() {
        this._snapStart = null;
        if (this.actor.visible)
            this.actor.grab_key_focus();
        for (const view of [this._left, this._right])
            view.remove_transition('opacity');
    }

    beginSnap(target) {
        // Suppress a flash of the compact row on a direct open/close.
        this.actor.grab_key_focus();
        this._snapStart = this._progress;
        this._snapTarget = target;
        this._snapPeek = this.peek.actor.visible ? this.peek.actor.opacity / 255 : 0;
    }

    _toggleFocus() {
        if (this._app.state !== 'open' || this._progress !== 1)
            return;
        this._focusMode = !this._focusMode;
        this.actor.grab_key_focus();
        for (const view of [this._left, this._right]) {
            view.remove_all_transitions();
            view.show();
            view.ease({
                opacity: this._focusMode ? 0 : 255,
                duration: this.motionEnabled ? 180 : 0,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => { view.visible = !this._focusMode; },
            });
        }
    }

    setProgress(progress) {
        if (this._destroyed)
            return;
        this._progress = clamp(progress, 0, 1);

        if (!this._monitor || !this._geometry)
            return;
        const p = this._progress;
        const {width, height} = this._monitor;
        const edgeY = curtainHeight(p, height, this._rowHeight);
        const exposed = edgeY / height;
        this._dim.opacity = Math.round(255 * p);
        this._curtain.set_clip(0, 0, width, edgeY);
        const edgeVisible = edgeY > 0 && edgeY < height;
        if (this._round) {
            this._round.enabled = edgeVisible;
            if (edgeVisible) {
                const radius = edgeRadius(exposed, height, this._theme.scale_factor);
                this._round.set_uniform_float('rinBounds', 4, [width, height, edgeY, radius]);
            }
        }
        this._backdrop.set_clip(0, 0, width, edgeY + (this._round && edgeVisible ? 28 : 0));
        this._edgeShadow.visible = this._edgeRim.visible = edgeVisible && !this._round;
        if (this._edgeRim.visible) {
            this._edgeShadow.translation_y = edgeY;
            this._edgeRim.translation_y = edgeY - 1;
        }

        // All layers derive from the same position, so a reversal retraces
        // the exact same frames without queuing independent animations.
        const {left, right, clock} = this._geometry;
        const motion = this.motionEnabled;
        const compact = p > 0 && p <= CONFIG.PEEK;
        let peek = motion ? reveal(p, 0.035, 0.19) * (1 - reveal(p, 0.30, 0.17))
            : Number(compact);
        if (this._snapStart != null && this._snapTarget !== CONFIG.PEEK) {
            const distance = Math.abs(this._snapTarget - this._snapStart);
            const fraction = Math.abs(p - this._snapStart) / Math.max(0.001, distance);
            peek = Math.min(peek, this._snapPeek * (1 - reveal(fraction, 0, 0.45)));
        }
        const full = motion ? reveal(p, 0.36, 0.22) : Number(!compact && p > 0);
        this.peek.actor.visible = peek > 0;
        enter(this.peek.actor, peek, 12);
        // Keep both columns allocated during a snap. An empty clip also
        // excludes the invisible full-size buttons from pointer picking.
        if (full > 0)
            this._content.remove_clip();
        else
            this._content.set_clip(0, 0, 0, 0);
        const show = y => motion ? full * reveal(exposed, y / height, 0.23) : full;
        enter(this._left, show(left.y), 32);
        enter(this._right, show(right.y + 0.025 * height), 40);
        this._left.visible = this._right.visible = !this._focusMode;
        const amount = motion ? full * reveal(exposed, clock.y / height, 0.31) : full;
        enter(this._clockBox, amount, 24);
        const zoom = 0.95 + amount * 0.05;
        this._clockBox.set_scale(zoom, zoom);
        const depth = motion ? 1 + 0.035 * (1 - p) ** 2 : 1;
        this._wallpaperActor.set_scale(depth, depth);
    }

    _onKeyPress(_actor, event) {
        const symbol = event.get_key_symbol();
        if (symbol === Clutter.KEY_Escape) {
            this._app.forceClose('escape');
        } else if (symbol === Clutter.KEY_space) {
            this._toggleFocus();
        } else if (symbol === Clutter.KEY_Tab || symbol === Clutter.KEY_ISO_Left_Tab) {
            if (this._app.state !== 'open' && this._app.state !== 'peek')
                return Clutter.EVENT_STOP;
            const back = symbol === Clutter.KEY_ISO_Left_Tab ||
                (event.get_state() & Clutter.ModifierType.SHIFT_MASK);
            const focus = global.stage.get_key_focus();
            const scope = this._app.state === 'peek' ? this.peek.actor : this._content;
            scope.navigate_focus(focus && scope.contains(focus) ? focus : null,
                back ? St.DirectionType.TAB_BACKWARD : St.DirectionType.TAB_FORWARD, true);
            const next = global.stage.get_key_focus();
            for (const view of [this._left, this._right]) {
                if (next && view.contains(next))
                    ensureActorVisibleInScrollView(view, next);
            }
        }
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
        this._backdrop.set_size(width, height);

        this._wallpaper.fit(this._monitor);
        this._tint.set_position(0, 0);
        this._tint.set_size(width, height);

        this._content.set_position(0, 0);
        this._content.set_size(width, height);

        this._edgeShadow.set_size(width, 28);
        this._edgeRim.set_size(width, 1);
        const scale = this._theme.scale_factor;
        this._rowHeight = this.peek.layout(width, height, scale);
        this._geometry = shadeLayout(width, height, scale, this._timer.visible);
        const {left, right, clock} = this._geometry;
        place(this._left, left);
        place(this._right, right);
        place(this._clockBox, clock);
        const font = clock.font / scale;
        this._digits.forEach((label, i) => {
            const size = Math.round(Math.max(44, font * 0.39) * [1, 0.76, 0.54][i]);
            label.set_style(`font-size: ${size}px;`);
        });
        this._timeLabel.set_style(`font-size: ${Math.round(font)}px;`);
        this._dateLabel.set_style(`font-size: ${Math.max(16, Math.round(font * 0.122))}px;`);
        this.setProgress(this._progress);
    }

    _updateClock() {
        if (this._destroyed)
            return;
        if (this._clockId)
            GLib.source_remove(this._clockId);
        this._clockId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            60000 - Date.now() % 60000, () => {
                this._clockId = 0;
                this._updateClock();
                return GLib.SOURCE_REMOVE;
            });
        const now = new Date();
        this._timeLabel.text = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
        this.peek.time = this._timeLabel.text;
        try {
            const fmt = new Intl.DateTimeFormat('zh-CN', {
                month: 'long',
                day: 'numeric',
                weekday: 'long',
            });
            this._dateLabel.text = fmt.format(now).replace('星期', '   星期');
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
        this._theme.disconnect(this._scaleId);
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
