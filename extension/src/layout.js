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
