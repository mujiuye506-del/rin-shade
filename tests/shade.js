// Run with GJS and Mutter's GI_TYPELIB_PATH. No live session or input device needed.
import {GestureController} from '../extension/src/gesture.js';
import {CONFIG} from '../extension/src/config.js';
import {curtainHeight, edgeRadius, peekLayout, releaseTarget,
    shadeLayout, reveal, settle, snapTiming} from '../extension/src/motion.js';

function assert(condition, message) {
    if (!condition)
        throw new Error(message);
}

function disjoint(a, b) {
    return a.x + a.width <= b.x || b.x + b.width <= a.x ||
        a.y + a.height <= b.y || b.y + b.height <= a.y;
}

for (const [width, height, scale] of [[320, 640, 1], [720, 1280, 1],
    [768, 1024, 1], [1024, 768, 1], [1180, 720, 1], [1366, 768, 1],
    [1920, 1080, 1], [2560, 1600, 1], [2560, 1600, 2], [3840, 2160, 2]]) {
    const row = peekLayout(width, height, scale);
    assert(curtainHeight(CONFIG.PEEK, height, row.height) === row.height, 'wrong row height');
    assert(curtainHeight(1, height, row.height) === height, 'bottom gap');
    let last = 0;
    for (let i = 0; i <= 200; i++) {
        const edge = curtainHeight(i / 200, height, row.height);
        const radius = edgeRadius(edge / height, height, scale);
        assert(edge >= last && edge <= height, 'edge overshoot');
        assert(radius >= 0 && radius <= Math.min(edge, 36 * scale), 'corner overflow');
        last = edge;
    }
    const {clock, left, right} = shadeLayout(width, height, scale);
    for (const r of [clock, left, right]) {
        assert(r.x >= 0 && r.y >= 0 && r.width > 0 && r.height > 0 &&
            r.x + r.width <= width && r.y + r.height <= height, 'out of bounds');
    }
    assert(disjoint(clock, left) && disjoint(clock, right) &&
        disjoint(left, right), 'overlapping columns');
    assert(Math.abs(clock.x + clock.width / 2 - width / 2) <= 0.5, 'off center');
    assert(reveal(1, right.y / height + 0.025, 0.23) === 1, 'incomplete reveal');
}

assert(edgeRadius(0.5, 1600) === 36 && edgeRadius(1, 1600) === 0, 'corner motion');
assert(peekLayout(2560, 1600).height === 97 && peekLayout(2560, 1600).font === 86,
    'compact clock proportions');
assert(shadeLayout(2560, 1600).clock.font === 264, 'expanded clock size');
for (const delta of [-1, -0.43, -0.01, 0, 0.01, 0.43, 1]) {
    for (const speed of [-0.05, -0.003, 0, 0.003, 0.05]) {
        const {duration, tangent} = snapTiming(delta, speed, CONFIG.SNAP_MIN_MS, CONFIG.SNAP_MAX_MS);
        assert(duration >= CONFIG.SNAP_MIN_MS && duration <= CONFIG.SNAP_MAX_MS, 'duration out of range');
        let previous = 0;
        for (let i = 0; i <= 100; i++) {
            const value = settle(i / 100, tangent);
            assert(value >= previous && value <= 1, 'snap overshoots or reverses');
            previous = value;
        }
        assert(previous === 1 && settle(0, tangent) === 0, 'incorrect endpoint');
    }
}
assert(snapTiming(0.6, 0.005, CONFIG.SNAP_MIN_MS, CONFIG.SNAP_MAX_MS).duration <
    snapTiming(0.6, 0, CONFIG.SNAP_MIN_MS, CONFIG.SNAP_MAX_MS).duration, 'flick ignored');

const app = {
    progress: 0,
    modalActive: false,
    canOwnFourFinger: () => true,
    dragStart() { this.modalActive = true; return true; },
    dragTo(p) { this.progress = p; },
    dragEnd(target, v) { this.target = target; this.velocity = v; },
};
const gesture = new GestureController(app);
gesture._active = true;
const move = (dy, time, dx = 0) => gesture._update({
    get_gesture_motion_delta_unaccelerated: () => [dx, dy],
}, time);
assert(gesture._maskFingerCount(3) === 3 && gesture._maskFingerCount(4) === 2,
    'native gesture conflict');
gesture._begin();
move(3, 0, 25);
assert(!app.modalActive, 'horizontal swipe grabbed');
gesture._begin();
move(20, 10);
move(30, 20);
gesture._end(200, false);
assert(app.target === 0 && app.velocity === 0, 'stale velocity after pause');
gesture._begin();
move(500, 210);
move(-30, 220);
assert(app.progress === 0.9, 'reversal stuck at limit');
gesture.cancel();
move(30, 240);
assert(app.progress === 0.9, 'cancelled drag resumed');
gesture._begin();
app.progress = 0.6;
move(-30, 250);
assert(app.progress === 0.5, 'interruption jumped to stale progress');
gesture._end(265, false);
assert(app.target === 0, 'upward drag did not close');
const peek = CONFIG.PEEK;
assert(snapTiming(-1, 0, CONFIG.SNAP_MIN_MS, CONFIG.SNAP_MAX_MS).duration === 580,
    'full close duration');
for (const [base, progress, velocity, pause, cancelled, target] of [
    [0, 0.16, 0, 240, false, 0],
    [0, 0.28, 0, 40, false, 1],
    [0, 0.28, 0, 150, false, peek],
    [1, 0.32, 0, 150, false, peek],
    [1, 0.28, -0.003, 0, false, 0],
    [peek, 0.30, 0, 0, false, peek],
    [peek, 0.43, 0, 0, false, 1],
    [peek, 0.17, 0, 0, false, 0],
    [peek, 0.55, 0, 0, true, peek],
    [0, 0.28, 0, 400, true, 0],
]) {
    assert(releaseTarget(base, progress, velocity, pause, cancelled) === target,
        'incorrect gesture target at ' + progress);
}
app.progress = 0;
app.modalActive = false;
gesture._begin();
move(40, 400);
move(44, 425);
move(0, 512);
move(1, 570);
gesture._end(580, false);
assert(app.target === peek && app.velocity === 0, 'jitter cancelled hold');
print('PASS: layout, reveal, timing, gesture ownership, reversal, cancellation and peek');
