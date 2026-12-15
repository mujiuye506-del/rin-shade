// Compact stop of the same modal shade. All data comes from the existing
// components, with no additional polling, service connections or saved data.
import Clutter from 'gi://Clutter';
import St from 'gi://St';
import {peekLayout} from './motion.js';
import {makeBox} from './layout.js';

const center = Clutter.ActorAlign.CENTER;

export class Peek {
    constructor(app) {
        this.actor = new St.Widget({visible: false});
        this._icon = new St.Icon({icon_size: 30, style_class: 'rin-notification-icon',
            y_align: center, fallback_icon_name: 'preferences-system-notifications-symbolic'});
        this._source = new St.Label({style_class: 'rin-notification-app'});
        this._title = new St.Label({style_class: 'rin-notification-title'});
        const text = makeBox({orientation: Clutter.Orientation.VERTICAL,
            spacing: 3, x_expand: true, y_align: center});
        text.add_child(this._source);
        text.add_child(this._title);
        const row = makeBox({spacing: 14, x_expand: true});
        row.add_child(this._icon);
        row.add_child(text);
        this._summary = new St.Button({child: row, can_focus: true, style_class: 'rin-summary'});
        this._clock = new St.Label({style_class: 'rin-mini-clock'});
        this._clockFrame = new St.Bin({child: this._clock});
        this._clock.x_align = center;
        this._clock.y_align = center;
        this._right = makeBox({spacing: 18});
        this._right.add_child(new St.Widget({x_expand: true}));
        for (const actor of [this._summary, this._clockFrame, this._right])
            this.actor.add_child(actor);
        this._summary.connect('clicked', () => {
            if (app.state !== 'peek')
                return;
            this._notifications.expandLatest();
            app.dragEnd(1);
        });
    }

    connectSources(battery, media, notifications) {
        this._notifications = notifications;
        notifications.onSummary = (group) => this._updateSummary(group);
        this._updateSummary(null);
        this._power = makeBox({spacing: 8, y_align: center});
        const icon = new St.Icon({icon_size: 24, style_class: 'rin-battery-icon', y_align: center});
        const percent = new St.Label({style_class: 'rin-battery-percent', y_align: center});
        this._power.add_child(icon);
        this._power.add_child(percent);
        this._right.add_child(this._power);
        this._power.visible = false;
        battery.bindSummary(this._power, icon, percent);

        const play = new St.Button({style_class: 'rin-media-button rin-media-play rin-mini-play',
            child: new St.Icon({icon_size: 20}), y_align: center, can_focus: true, visible: false});
        this._right.add_child(play);
        media.bindSummary(play);
    }

    _updateSummary(group) {
        const latest = group?.notifications[0];
        const count = group?.notifications.length ?? 0;
        const name = group?.source.title || '通知';
        const gicon = latest?.gicon ?? group?.source.icon;
        if (gicon)
            this._icon.gicon = gicon;
        else
            this._icon.icon_name = 'preferences-system-notifications-symbolic';
        this._source.text = count > 1 ? `${name} · ${count} 条` : name;
        this._title.text = latest ? String(latest.title || name).replace(/\s+/g, ' ').slice(0, 120)
            : '暂无通知';
        this._summary.accessible_name = `展开 · ${this._source.text} · ${this._title.text}`;
    }

    set time(value) {
        this._clock.text = value;
    }

    layout(width, height, scale) {
        const {height: h, narrow, font} = peekLayout(width, height, scale);
        this.actor.set_size(width, h);
        const margin = Math.round(width * 0.045);
        this._clock.set_style(`font-size: ${font}px;`);
        const clockWidth = Math.ceil(font * 3.3 * scale);
        const clockHeight = Math.ceil(font * 1.5 * scale);
        const y = narrow ? Math.round(h * 0.68) : Math.round(h / 2);
        const side = narrow ? width - 2 * margin : (width - clockWidth) / 2 - 2 * margin;
        this._clockFrame.set_size(clockWidth, clockHeight);
        this._clockFrame.set_position(Math.round((width - clockWidth) / 2),
            Math.round(((narrow ? h * 0.36 : h) - clockHeight) / 2));
        const tiny = width < 450 * scale;
        this._icon.visible = !tiny;
        const rightWidth = Math.min(side, (tiny ? 122 : 190) * scale);
        const leftWidth = narrow ? side - rightWidth : Math.min(side, 560 * scale);
        this._summary.set_size(Math.round(leftWidth), 76 * scale);
        this._summary.set_position(margin, y - 38 * scale);
        this._right.set_size(rightWidth, 60 * scale);
        this._right.set_position(width - margin - rightWidth, y - 30 * scale);
        return h;
    }
}
