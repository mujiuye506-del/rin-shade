// Notification cards built from GNOME Shell's in-process MessageTray.
// Notifications are grouped by application; one compact card per source with
// the newest message and a count badge.

import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';
import Clutter from 'gi://Clutter';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Util from 'resource:///org/gnome/shell/misc/util.js';

import {CONFIG, CSS} from './config.js';
import {SignalSet} from './signals.js';
import {makeBox} from './layout.js';

const CRITICAL_URGENCY = 2;
const RELATIVE_REFRESH_MS = 30000;

export class NotificationBoard {
    constructor(app) {
        this._app = app;
        this._enabled = false;
        this._signals = new SignalSet();
        this._rebuildId = 0;
        this._timeId = 0;
        this._cards = [];
        this._glassOpacity = 1;

        this.actor = makeBox({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'rin-notifications',
            x_align: Clutter.ActorAlign.CENTER,
            spacing: 8,
        });

        this._empty = new St.Label({
            text: '暂无通知',
            style_class: CSS.empty,
            x_align: Clutter.ActorAlign.CENTER,
        });
        this.actor.add_child(this._empty);
    }

    enable() {
        if (this._enabled)
            return;
        this._enabled = true;
        this._connectSignals();
        this._scheduleRebuild(0);
        this._timeId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, RELATIVE_REFRESH_MS, () => {
                if (!this._enabled)
                    return GLib.SOURCE_REMOVE;
                this._scheduleRebuild(0);
                return GLib.SOURCE_CONTINUE;
            });
    }

    disable() {
        this._enabled = false;
        if (this._rebuildId) {
            GLib.source_remove(this._rebuildId);
            this._rebuildId = 0;
        }
        if (this._timeId) {
            GLib.source_remove(this._timeId);
            this._timeId = 0;
        }
        this._signals.disconnectAll();
        this._clearCards();
    }

    setGlassOpacity(value) {
        this._glassOpacity = Math.min(1, Math.max(0, Number(value)));
        for (const card of this._cards) {
            if (card.notification)
                this._applyGlass(card.actor);
        }
    }

    _applyGlass(actor) {
        if (!actor)
            return;
        const v = this._glassOpacity;
        actor.set_style(
            'background-gradient-direction: vertical; ' +
            `background-gradient-start: rgba(255,255,255,${(0.10 * v).toFixed(3)}); ` +
            `background-gradient-end: rgba(255,255,255,${(0.035 * v).toFixed(3)});`);
    }

    destroy() {
        this.disable();
        this.actor?.destroy();
        this.actor = null;
    }

    _connectSignals() {
        this._signals.connect(Main.messageTray, 'source-added',
            () => this._scheduleRebuild());
        this._signals.connect(Main.messageTray, 'source-removed',
            () => this._scheduleRebuild());
        this._signals.connect(Main.messageTray, 'queue-changed',
            () => this._scheduleRebuild());

        for (const source of Main.messageTray.getSources()) {
            this._signals.connect(source, 'notification-added',
                () => this._scheduleRebuild());
            this._signals.connect(source, 'notification-removed',
                () => this._scheduleRebuild());
            this._signals.connect(source, 'destroy',
                () => this._scheduleRebuild());

            for (const notification of source.notifications) {
                this._signals.connect(notification, 'destroy',
                    () => this._scheduleRebuild());
                this._signals.connect(notification, 'activated',
                    () => this._scheduleRebuild());
                this._signals.connect(notification, 'action-added',
                    () => this._scheduleRebuild());
                this._signals.connect(notification, 'action-removed',
                    () => this._scheduleRebuild());
            }
        }
    }

    _scheduleRebuild(delay = 40) {
        if (!this._enabled)
            return;
        if (this._rebuildId) {
            GLib.source_remove(this._rebuildId);
            this._rebuildId = 0;
        }
        this._rebuildId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, delay, () => {
                this._rebuildId = 0;
                this._rebuild();
                return GLib.SOURCE_REMOVE;
            });
    }

    _rebuild() {
        if (!this._enabled)
            return;

        this._signals.disconnectAll();
        this._connectSignals();

        // Group by application name, not by Source object: GNOME creates a
        // separate Source for some applications (crash reporters do this),
        // and they should still appear as one stacked card.
        const byApp = new Map();
        for (const source of Main.messageTray.getSources()) {
            const notifications = [...source.notifications];
            if (notifications.length === 0)
                continue;
            const key = (source.title || '通知').trim() || '通知';
            let group = byApp.get(key);
            if (!group) {
                group = {source, notifications: []};
                byApp.set(key, group);
            }
            group.notifications.push(...notifications);
        }

        const groups = [...byApp.values()];
        for (const group of groups) {
            group.notifications.sort((a, b) =>
                compareDatetime(b.datetime, a.datetime));
            if (group.notifications[0]?.source)
                group.source = group.notifications[0].source;
        }
        groups.sort((a, b) => compareDatetime(
            b.notifications[0].datetime, a.notifications[0].datetime));

        const shown = groups.slice(0, CONFIG.MAX_NOTIFICATIONS);
        const overflow = groups.length - shown.length;

        this._clearCards();

        if (shown.length === 0) {
            this._empty.show();
            return;
        }
        this._empty.hide();

        for (const group of shown)
            this.actor.add_child(this._createCard(group));

        if (overflow > 0) {
            const label = new St.Label({
                text: `还有 ${overflow} 个应用的通知`,
                style_class: CSS.empty,
                x_align: Clutter.ActorAlign.CENTER,
            });
            this.actor.add_child(label);
            this._cards.push({actor: label});
        }
    }

    _clearCards() {
        for (const card of this._cards) {
            try {
                card.actor?.destroy();
            } catch (_e) {}
        }
        this._cards = [];
        try {
            this._empty.hide();
        } catch (_e) {}
    }

    _createCard({source, notifications}) {
        const notification = notifications[0];
        const count = notifications.length;

        const card = new St.Button({
            style_class: CSS.card,
            x_expand: true,
            can_focus: true,
        });
        if (notification.urgency === CRITICAL_URGENCY)
            card.add_style_class_name(CSS.cardCritical);
        this._applyGlass(card);

        const root = makeBox({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'rin-notification-inner',
            spacing: 3,
            x_expand: true,
        });
        card.set_child(root);

        const header = makeBox({
            orientation: Clutter.Orientation.HORIZONTAL,
            style_class: CSS.cardHeader,
            spacing: 7,
            x_expand: true,
        });
        root.add_child(header);

        let icon;
        try {
            icon = new St.Icon({
                gicon: source.icon ?? notification.gicon ?? null,
                icon_name: (source.icon || notification.gicon)
                    ? null : 'application-x-executable-symbolic',
                fallback_icon_name: 'application-x-executable-symbolic',
                icon_size: 22,
                style_class: CSS.cardIcon,
                y_align: Clutter.ActorAlign.CENTER,
            });
        } catch (_e) {
            icon = new St.Icon({
                icon_name: 'application-x-executable-symbolic',
                icon_size: 22,
                style_class: CSS.cardIcon,
            });
        }
        header.add_child(icon);

        const appLabel = new St.Label({
            text: source.title || '通知',
            style_class: CSS.cardApp,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        header.add_child(appLabel);

        if (count > 1) {
            header.add_child(new St.Label({
                text: `${count} 条`,
                style_class: CSS.cardCount,
                y_align: Clutter.ActorAlign.CENTER,
            }));
        }

        const timeLabel = new St.Label({
            text: formatRelativeTime(notification.datetime),
            style_class: CSS.cardTime,
            y_align: Clutter.ActorAlign.CENTER,
        });
        header.add_child(timeLabel);

        const title = new St.Label({
            style_class: CSS.cardTitle,
            x_expand: true,
        });
        title.clutter_text.set_markup(plainMarkup(
            truncate(notification.title || '', 120)));
        title.clutter_text.single_line_mode = true;
        title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        root.add_child(title);

        const bodyText = truncate(notification.body || '', 220);
        if (bodyText) {
            const body = new St.Label({
                style_class: CSS.cardBody,
                x_expand: true,
            });
            body.clutter_text.set_markup(plainMarkup(bodyText));
            body.clutter_text.line_wrap = false;
            body.clutter_text.single_line_mode = true;
            body.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            root.add_child(body);
        }

        // Actions are only shown for a single notification; stacked groups
        // stay compact and open their newest item when clicked.
        const actions = count === 1 && Array.isArray(notification.actions)
            ? notification.actions.slice(0, 2)
            : [];
        if (actions.length > 0) {
            const actionRow = makeBox({
                orientation: Clutter.Orientation.HORIZONTAL,
                style_class: CSS.cardActions,
                spacing: 6,
            });
            for (const action of actions) {
                const button = new St.Button({
                    style_class: CSS.cardAction,
                    can_focus: true,
                    label: action.label || '打开',
                });
                button.connect('clicked', () => {
                    if (!this._enabled)
                        return;
                    this._app.closeAndActivate(() => {
                        try {
                            action.activate();
                        } catch (e) {
                            logError(e, 'Rin Shade: action.activate failed');
                        }
                    });
                });
                actionRow.add_child(button);
            }
            root.add_child(actionRow);
        }

        card.connect('clicked', () => {
            if (!this._enabled)
                return;
            this._app.closeAndActivate(() => {
                try {
                    notification.activate();
                } catch (e) {
                    logError(e, 'Rin Shade: notification.activate failed');
                }
            });
        });

        this._cards.push({actor: card, notification, source});
        return card;
    }
}

function plainMarkup(text) {
    let value = String(text ?? '');
    value = value
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#0*39;/gi, "'")
        .replace(/&apos;/gi, "'")
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&');
    value = value.replace(/<[^>]{0,200}>/g, ' ');
    return Util.fixMarkup(value.replace(/\s+/g, ' ').trim(), false);
}

function truncate(text, max) {
    if (!text)
        return '';
    const flat = String(text).replace(/\s+/g, ' ').trim();
    return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function compareDatetime(a, b) {
    try {
        return a.compare(b);
    } catch (_e) {
        return 0;
    }
}

function formatRelativeTime(datetime) {
    try {
        const now = GLib.DateTime.new_now_local();
        const diff = now.difference(datetime);
        const seconds = Math.floor(Math.abs(diff) / GLib.TIME_SPAN_SECOND);
        if (seconds < 60)
            return '刚刚';
        const minutes = Math.floor(seconds / 60);
        if (minutes < 60)
            return `${minutes} 分钟前`;
        const hours = Math.floor(minutes / 60);
        if (hours < 24)
            return `${hours} 小时前`;
        return datetime.format('%m月%d日');
    } catch (_e) {
        return '';
    }
}
