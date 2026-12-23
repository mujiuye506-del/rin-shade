import {CONFIG} from './config.js';

// Pure geometry and timing, in stage pixels and milliseconds.
export function shadeLayout(width, height, scale = 1, timer = false) {
    const margin = Math.round(Math.min(width * 0.04, 104 * scale));
    const gap = Math.round(Math.min(width * 0.022, 64 * scale));
    const compact = width / scale < 1180;
    const stacked = width / scale < 760;
    const column = stacked ? width - margin * 2
        : Math.floor((width - margin * 2 - gap) / 2);
    const side = compact ? column : Math.round(width * 0.31);
    const left = Math.min(580 * scale, side);
    const right = Math.min(500 * scale, side);
    const clockWidth = compact ? width - 2 * margin
        : width - 2 * (margin + Math.max(left, right) + gap);
    const font = Math.floor(Math.min(264 * scale, clockWidth / 3.0,
        height * (compact ? 0.155 : 0.19)));
    const clockHeight = Math.round(font * 1.65 + (timer ? Math.max(62 * scale, font * 0.54) : 0));
    const top = Math.round(compact ? clockHeight + height * 0.07 : height * 0.1125);
    const available = height - top - Math.round(height * 0.04);
    const split = stacked ? Math.floor((available - gap) / 2) : available;
    return {
        clock: {x: Math.round((width - clockWidth) / 2),
            y: Math.round(compact ? height * 0.025 : height * 0.4375 - clockHeight / 2),
            width: clockWidth, height: clockHeight, font},
        left: {x: margin, y: top, width: left, height: split},
        right: {x: width - margin - right, y: stacked ? top + split + gap : top,
            width: right, height: split},
    };
}

// Only the top edge reveals the stopwatch. Once visible the area includes
// both buttons and the gap between the screen edge and the floating capsule.
export function inIslandArea(monitor, scale, height, visible, x, y) {
    const dx = Math.abs(x - monitor.x - monitor.width / 2);
    const dy = y - monitor.y;
    const half = Math.min(monitor.width / 2, (visible ? 147 : 110) * scale);
    return dx <= half && dy >= 0 && dy < (visible ? height + 12 * scale : 16 * scale);
}

// Monotone cubic Hermite curve. Match a forward flick, cap its tangent to
// avoid overshoot, and arrive at rest. A stationary release starts gently.
export function settle(t, tangent) {
    return t * t * (3 - 2 * t) + tangent * t * (1 - t) ** 2;
}

export function reveal(progress, start, span) {
    return settle(Math.min(1, Math.max(0, (progress - start) / span)), 0);
}

// In Adwaita Sans the digits occupy about 3/4 of the em. Leave a
// quarter of their ink height above and below, plus room for the controls.
export function peekLayout(width, height, scale = 1) {
    const narrow = width < 680 * scale;
    const font = Math.floor(Math.min(narrow ? 36 : 86,
        width * 0.064 / scale, height * CONFIG.PEEK * 0.38 / scale));
    const h = Math.round(scale * (narrow ? 148 : Math.max(88, font * 1.13)));
    return {font, narrow, height: h};
}

// Keep the gesture's 28% stop, but only reveal one row at that stop.
// Blend from the short pull to the longer travel with matching slopes.
export function curtainHeight(progress, height, rowHeight) {
    const travel = rowHeight / CONFIG.PEEK;
    const t = Math.max(0, progress - CONFIG.PEEK);
    const blend = 0.14;
    const ramp = t < blend ? t * t / (2 * blend) : t - blend / 2;
    return Math.round(travel * progress + (height - travel) *
        ramp / (1 - CONFIG.PEEK - blend / 2));
}

// The corners flatten over the final fifth of the pull.
export function edgeRadius(progress, height, scale = 1) {
    return Math.min(Math.round(height * progress),
        CONFIG.EDGE_RADIUS * scale * reveal(1 - progress, 0, 0.2));
}

export function snapTiming(delta, velocity, min, max) {
    const speed = Math.max(0, Math.sign(delta) * velocity);
    const duration = Math.round(Math.max(min, Math.min(max,
        max * (0.48 + 0.52 * Math.abs(delta)) / (1 + Math.min(0.65, 90 * speed)))));
    const tangent = Math.min(3, speed * duration / Math.max(0.001, Math.abs(delta)));
    return {duration, tangent};
}

// A deliberate pause is required to introduce a third stop into the
// familiar two-way gesture. A flick can cross it in either direction.
export function releaseTarget(base, progress, velocity, pause, cancelled) {
    const fromPeek = Math.abs(base - CONFIG.PEEK) < 0.001;
    if (cancelled)
        return fromPeek ? CONFIG.PEEK : Number(progress > 0.5);
    if (Math.abs(velocity) > 0.002 && Math.abs(progress - base) > 0.12)
        return Number(velocity > 0);
    if (progress >= 0.20 && progress <= 0.42 && pause >= CONFIG.PEEK_HOLD_MS)
        return CONFIG.PEEK;
    if (fromPeek)
        return progress < 0.18 ? 0 : progress > 0.42 ? 1 : CONFIG.PEEK;
    if (base < 0.5)
        return Number(progress > CONFIG.GESTURE_MIN_THRESHOLD ||
            velocity > CONFIG.GESTURE_VELOCITY_THRESHOLD);
    return Number(progress >= CONFIG.GESTURE_CLOSE_THRESHOLD &&
        velocity >= -CONFIG.GESTURE_VELOCITY_THRESHOLD);
}
