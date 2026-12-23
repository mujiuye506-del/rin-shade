import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import {Session, clockText, readDuration} from '../extension/src/session.js';
import {GestureController} from '../extension/src/gesture.js';
import {inIslandArea, shadeLayout} from '../extension/src/motion.js';

function check(value, message) {
    if (!value)
        throw new Error(message);
}

check(readDuration(['99', '59', '59']) === 359999, 'max duration');
check(readDuration(['0', '1', '2']) === 62, 'manual input');
for (const invalid of ['00:00:00', '1:-1:1', '0::2', '0:0:60', '0:60:0', '100:0:0', '0:1:1x'])
    check(!readDuration(invalid.split(':')), invalid);
check(clockText(3661) === '01:01:01' && clockText(0) === '00:00:00', 'timer format');

for (const scale of [1, 2]) {
    const monitor = {x: 400, y: 120, width: 1920 * scale};
    const hit = (open, x, y) => inIslandArea(monitor, scale, 44 * scale,
        open, monitor.x + monitor.width / 2 + x * scale, monitor.y + y * scale);
    check(hit(false, 0, 0) && hit(false, -109, 15), 'top edge');
    check(!hit(false, 0, 16) && !hit(false, 111, 0) && !hit(false, 0, -1), 'outside trigger');
    check(hit(true, 0, 9) && hit(true, -110, 34) && hit(true, 110, 34), 'gap and controls');
    check(!hit(true, 0, 56) && !hit(true, 148, 32), 'leave');
}
const stopwatch = new Session(500, 0, []);
stopwatch.pause(600);
check(stopwatch.seconds(6000) === 0, 'pause before first second');
stopwatch.resume(6000, []);
check(stopwatch.seconds(6900) === 1, 'stopwatch resumes without a jump');
stopwatch.pause(7600);
check(stopwatch.finish(12500).elapsed === 1700, 'stopwatch excludes breaks');

const a = ['a', 'Editor'];
const b = ['b', 'Files'];
const log = new Session(2000, 0, [a]);
log.changeFocus(2000, a);
log.changeApp(3000, a, true);
log.changeApp(3000, b, true);
log.changeFocus(4000, b);
log.changeApp(5000, ['b'], false);
log.changeFocus(7000, a);
const report = log.finish(8000);
check(report.elapsed === 6000 && report.totals[0].ms === 3000 &&
    report.totals[1].ms === 1000, 'focus totals and gaps');
check(report.events.length === 2 && report.events.every(e => e.name === 'Files') &&
    report.events[0].opened && !report.events[1].opened, 'open and close');
const countdown = new Session(100, 3, []);
countdown.changeFocus(100, a);
check(countdown.seconds(1099) === 3 && countdown.seconds(3100) === 0, 'countdown edge');
const done = countdown.finish(4600);
check(done.completed && done.elapsed === 3000 && done.totals[0].ms === 3000, 'delayed tick');
const paused = new Session(100, 5, [a]);
paused.changeFocus(100, a);
paused.pause(1600);
paused.changeFocus(2100, b);
paused.changeApp(3000, b, true);
paused.pause(3100);
check(paused.seconds(12100) === 4 && paused.events.length === 0, 'clock and log frozen');
paused.resume(12100, [a, b]);
paused.resume(13100, []);
paused.changeFocus(12100, b);
paused.changeApp(13100, b, false);
check(paused.events.length === 1 && paused.events[0].at === 2500 &&
    paused.events[0].name === 'Files', 'app snapshot on resume');
check(paused.seconds(15599) === 1 && paused.seconds(15600) === 0, 'deadline after pause');
const resumed = paused.finish(15620);
check(resumed.completed && resumed.totals[0].ms === 1500 &&
    resumed.totals[1].ms === 1000, 'break excluded from app totals');
const early = new Session(0, 15, []);
early.pause(560);
early.resume(1000, []);
early.pause(2500);
const stopped = early.finish(90000);
check(!stopped.completed && stopped.elapsed === 2060, 'stop during second break');

for (const [w, h, scale] of [[320, 640, 1], [1024, 768, 1], [2560, 1600, 2], [2560, 1600, 1]]) {
    const {clock, right} = shadeLayout(w, h, scale, true);
    check(clock.y + clock.height <= right.y || clock.x + clock.width <= right.x,
        'focus clock overlaps settings');
}

const taps = [];
const gesture = new GestureController({
    canOwnFourFinger: () => true, focus: {tap: double => taps.push(double)},
});
gesture._active = true;
gesture._orig = function () { return this.count; };
const {BEGIN, END, CANCEL} = Clutter.TouchpadGesturePhase;
function hold(count, phase = END, ms = 80) {
    for (const p of [BEGIN, phase])
        gesture._onTouchpadEvent({
            count, type: () => Clutter.EventType.TOUCHPAD_HOLD,
            get_gesture_phase: () => p, get_time: () => p === BEGIN ? 0 : ms,
        });
}
function wait() {
    const loop = new GLib.MainLoop(null, false);
    GLib.timeout_add_once(0, 420, () => loop.quit());
    loop.run();
}
hold(3);
hold(4, CANCEL);
hold(4, END, 900);
hold(4);
hold(4);
wait();
check(taps.length === 1 && taps[0], 'double fired a single or cancellation failed');
hold(4);
wait();
check(taps.length === 2 && !taps[1], 'single tap');
gesture._reader = {ready: true, owns: () => true, destroy() {}};
gesture._onRawTap('begin');
hold(4);
gesture._onRawTap('end');
wait();
check(taps.length === 3 && !taps[2], 'duplicate native and fast tap');
for (let i = 0; i < 2; i++) {
    gesture._onRawTap('begin');
    gesture._onRawTap('end');
}
wait();
check(taps.length === 4 && taps[3], 'fast double tap');
gesture._onRawTap('begin');
gesture._onRawTap('cancel');
gesture._onRawTap('begin');
gesture._onRawTap('end');
gesture.disable();
wait();
check(taps.length === 4, 'late tap after disable');
print('PASS: focus timer, ledger, geometry, taps and teardown');
