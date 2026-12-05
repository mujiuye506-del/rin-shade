// Four-finger touchpad gesture ownership.
//
// GNOME Shell's built-in SwipeTracker accepts every touchpad swipe with three
// or more fingers.  We cannot stop it from consuming four-finger swipes with a
// public setting, so we wrap Clutter.Event#get_touchpad_gesture_finger_count
// and report a too-low count for exactly four fingers while the shade is
// closed.  The native three-finger overview gesture is left untouched.
//
// Our own stage handler reads the real count through the saved original method
// and implements the finger-following shade gesture.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';

import {CONFIG} from './config.js';

const DIRECTION_LOCK = 16; // unaccelerated touchpad units
const VELOCITY_WINDOW_MS = 150;

export class GestureController {
    constructor(app) {
        this._app = app;
        this._active = false;
        this._orig = null;
        this._patched = null;
        this._stageId = 0;
        this._shadeId = 0;
        this._gesture = null;
        this._lastEventKey = '';
        this._lastEventAt = 0;
    }

    enable() {
        this._active = true;

        this._orig = Clutter.Event.prototype.get_touchpad_gesture_finger_count;
        const controller = this;
        const patched = function () {
            const real = controller._orig.call(this);
            try {
                const masked = controller._maskFingerCount(real);
                if (controller._active && controller._app?._log) {
                    try {
                        if (this.get_gesture_phase() ===
                            Clutter.TouchpadGesturePhase.BEGIN) {
                            controller._app._log(
                                `mask BEGIN real=${real} masked=${masked} ` +
                                `modal=${controller._app.modalActive} ` +
                                `canOwn=${controller._app.canOwnFourFinger()}`);
                        }
                    } catch (_e) {}
                }
                return masked;
            } catch (e) {
                logError(e, 'Rin Shade: finger-count mask failed');
                return real;
            }
        };
        this._patched = patched;
        Clutter.Event.prototype.get_touchpad_gesture_finger_count = patched;

        this._stageId = global.stage.connect('event::touchpad',
            (actor, event) => this._onTouchpadEvent(event, false));

        // Once the shade pushes a modal grab, touchpad events are delivered
        // to the grab actor instead of the stage.  Listen there as well; the
        // two handlers are mutually exclusive (see _onTouchpadEvent).
        const shadeActor = this._app._shade?.actor;
        this._shadeId = shadeActor
            ? shadeActor.connect('event::touchpad',
                (actor, event) => this._onTouchpadEvent(event, true))
            : 0;
    }

    disable() {
        this._active = false;
        this._gesture = null;
        if (this._stageId) {
            try {
                global.stage.disconnect(this._stageId);
            } catch (_e) {}
            this._stageId = 0;
        }
        if (this._shadeId) {
            try {
                this._app?._shade?.actor?.disconnect(this._shadeId);
            } catch (_e) {}
            this._shadeId = 0;
        }
        // Only restore if nobody wrapped us again in the meantime.
        if (this._patched &&
            Clutter.Event.prototype.get_touchpad_gesture_finger_count === this._patched) {
            Clutter.Event.prototype.get_touchpad_gesture_finger_count = this._orig;
        }
        this._orig = null;
        this._patched = null;
    }

    _maskFingerCount(realCount) {
        if (!this._active || !this._app)
            return realCount;

        // While the shade is up, no built-in multi-finger gesture may fire
        // above it (especially three-finger overview).
        if (this._app.shadeVisible || this._app.modalActive)
            return realCount >= 3 ? 2 : realCount;

        // Closed: reserve exactly four fingers.  Three-finger overview and
        // five-finger swipes keep their native behaviour.
        if (realCount === CONFIG.FINGER_COUNT && this._app.canOwnFourFinger())
            return 2;

        return realCount;
    }

    _ownsGesture() {
        return this._app.modalActive || this._app.canOwnFourFinger();
    }

    _onTouchpadEvent(event, fromShade) {
        if (!this._active)
            return Clutter.EVENT_PROPAGATE;
        if (event.type() !== Clutter.EventType.TOUCHPAD_SWIPE)
            return Clutter.EVENT_PROPAGATE;

        const phase = event.get_gesture_phase();
        const time = event.get_time();

        let dx = 0;
        let dy = 0;
        try {
            [dx, dy] = event.get_gesture_motion_delta_unaccelerated();
        } catch (_e) {}

        // The same Clutter event can arrive through the stage and through the
        // modal grab actor.  Deduplicate identical deliveries before doing any
        // state work; the event time and delta are stable in both handlers.
        const key = `${time}:${phase}:${dx}:${dy}`;
        const now = GLib.get_monotonic_time() / 1000;
        if (key === this._lastEventKey && now - this._lastEventAt < 8)
            return Clutter.EVENT_PROPAGATE;
        this._lastEventKey = key;
        this._lastEventAt = now;

        const fingers = this._orig.call(event);
        const owns = this._app.modalActive || this._app.canOwnFourFinger();

        if (phase === Clutter.TouchpadGesturePhase.BEGIN) {
            if (this._app._log) {
                this._app._log(
                    `event BEGIN fromShade=${fromShade} real=${fingers} ` +
                    `modal=${this._app.modalActive} canOwn=${this._app.canOwnFourFinger()}`);
            }
            if (!owns)
                return Clutter.EVENT_PROPAGATE;
            if (this._gesture) {
                // A new gesture began before the previous END arrived; adopt
                // the current visual progress and restart cleanly.
                this._begin(time);
                return Clutter.EVENT_STOP;
            }
            if (fingers !== CONFIG.FINGER_COUNT)
                return Clutter.EVENT_PROPAGATE;
            this._begin(time);
            return Clutter.EVENT_STOP;
        }

        if (!this._gesture)
            return Clutter.EVENT_PROPAGATE;

        // Continue an already owned gesture from either handler.  In
        // particular, END/CANCEL must be processed even if the event no
        // longer reports four fingers.
        if (phase === Clutter.TouchpadGesturePhase.UPDATE) {
            this._update(event, time);
        } else if (phase === Clutter.TouchpadGesturePhase.END ||
                   phase === Clutter.TouchpadGesturePhase.CANCEL) {
            this._end(time,
                phase === Clutter.TouchpadGesturePhase.CANCEL);
        }
        return Clutter.EVENT_STOP;
    }

    _begin(time) {
        const base = this._app.progress;
        this._gesture = {
            started: false,
            ignored: false,
            locked: false,
            base,
            accX: 0,
            accY: 0,
            progress: base,
            samples: [],
            lastTime: time,
        };
        if (this._app._log) {
            this._app._log(`four-finger BEGIN base=${base.toFixed(3)} modal=${this._app.modalActive}`);
        }
    }

    _update(event, time) {
        const gesture = this._gesture;
        if (!gesture || gesture.ignored)
            return;

        const [dx, dy] = event.get_gesture_motion_delta_unaccelerated();
        gesture.accX += dx;
        gesture.accY += dy;

        if (!gesture.locked) {
            const distance = Math.sqrt(
                gesture.accX * gesture.accX + gesture.accY * gesture.accY);
            if (distance < DIRECTION_LOCK)
                return;
            gesture.locked = true;

            if (Math.abs(gesture.accX) > Math.abs(gesture.accY)) {
                // A four-finger horizontal swipe is deliberately left unused:
                // three fingers still switch workspaces natively.
                gesture.ignored = true;
                if (this._app._log)
                    this._app._log('four-finger gesture ignored: horizontal');
                return;
            }

            const movingDown = gesture.accY > 0;

            // When the shade is closed, only a downward pull opens it.
            // Once any part of the shade is visible, both directions adjust.
            if (!this._app.modalActive && !movingDown) {
                gesture.ignored = true;
                if (this._app._log)
                    this._app._log('four-finger gesture ignored: upward while closed');
                return;
            }

            if (!this._app.dragStart()) {
                gesture.ignored = true;
                return;
            }
            gesture.started = true;
            if (this._app._log) {
                this._app._log(
                    `four-finger gesture locked (down=${movingDown}, dy=${dy.toFixed(2)})`);
            }
        }

        if (!gesture.started)
            return;

        // dy is the physical finger movement (positive downward on libinput).
        // Follow it directly so the shade tracks the hand.
        const progress = clamp(
            gesture.base + gesture.accY / CONFIG.GESTURE_OPEN_TRAVEL,
            0,
            1);
        gesture.progress = progress;
        gesture.samples.push({time, acc: gesture.accY});
        while (gesture.samples.length > 2 &&
               time - gesture.samples[0].time > VELOCITY_WINDOW_MS) {
            gesture.samples.shift();
        }

        this._app.dragTo(progress);
    }

    _end(time, cancelled) {
        const gesture = this._gesture;
        this._gesture = null;
        if (!gesture || !gesture.started || gesture.ignored)
            return;

        let velocity = 0; // progress per millisecond
        if (gesture.samples.length >= 2) {
            const first = gesture.samples[0];
            const last = gesture.samples[gesture.samples.length - 1];
            const dt = Math.max(1, last.time - first.time);
            velocity = ((last.acc - first.acc) / dt) /
                CONFIG.GESTURE_OPEN_TRAVEL;
        }

        const progress = this._app.progress;
        let open;
        if (cancelled) {
            open = progress > 0.5;
        } else if (gesture.base < 0.5) {
            open = progress > CONFIG.GESTURE_MIN_THRESHOLD ||
                velocity > CONFIG.GESTURE_VELOCITY_THRESHOLD;
        } else {
            open = !(progress < CONFIG.GESTURE_CLOSE_THRESHOLD ||
                velocity < -CONFIG.GESTURE_VELOCITY_THRESHOLD);
        }

        if (this._app._log) {
            this._app._log(
                `four-finger END progress=${progress.toFixed(3)} ` +
                `velocity=${velocity.toFixed(4)} open=${open} cancelled=${cancelled}`);
        }
        this._app.dragEnd(open);
    }
}

function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
}
