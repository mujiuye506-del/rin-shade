// GNOME 50 dropped St.BoxLayout's convenience spacing property; use a plain
// St.Widget with a Clutter.BoxLayout manager instead.

import Clutter from 'gi://Clutter';
import St from 'gi://St';

export function makeBox(params = {}) {
    const {
        orientation = Clutter.Orientation.HORIZONTAL,
        spacing = 0,
        ...props
    } = params;

    return new St.Widget({
        ...props,
        layout_manager: new Clutter.BoxLayout({orientation, spacing}),
    });
}

// Keep the user's opacity preference uniform across all surfaces.
let glassAdjustment = 0;

export function adaptGlass(rgba) {
    // Sample once per wallpaper, never during a gesture.
    let total = 0;
    let count = 0;
    for (let i = 0; i < rgba.length; i += 4 * 101) {
        total += rgba[i] * 0.21 + rgba[i + 1] * 0.72 + rgba[i + 2] * 0.07;
        count++;
    }
    glassAdjustment = Math.max(-0.07, Math.min(0.17, (total / count / 255 - 0.36) * 0.4));
}

export function glassStyle(opacity, tint = null) {
    const top = ((0.64 + glassAdjustment) * opacity).toFixed(3);
    const bottom = ((0.58 + glassAdjustment) * opacity).toFixed(3);
    const topColor = tint ? tint.map((c, i) =>
        Math.round([21, 25, 38][i] + c * 0.31)).join(',') : '37,43,68';
    return 'background-gradient-direction: vertical; ' +
        `background-gradient-start: rgba(${topColor},${top}); ` +
        `background-gradient-end: rgba(14,19,40,${bottom});`;
}
