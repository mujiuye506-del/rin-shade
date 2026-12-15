// Notification cards built from GNOME Shell's in-process MessageTray.
// Notifications are grouped by application; one compact card per source with
// the newest message and a count badge.

import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';
import Clutter from 'gi://Clutter';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Urgency} from 'resource:///org/gnome/shell/ui/messageTray.js';
import * as Util from 'resource:///org/gnome/shell/misc/util.js';

import {CONFIG, CSS} from './config.js';
import {SignalSet} from './signals.js';
import {makeBox, glassStyle} from './layout.js';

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
        this._expanded = new Set();
        this._times = [];

        this.actor = makeBox({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'rin-notifications',
            x_expand: true,
            spacing: 14,
        });

        this._empty = makeBox({spacing: 10, style_class: 'rin-empty-row'});
        this._empty.add_child(new St.Icon({
            icon_name: 'preferences-system-notifications-symbolic',
            icon_size: 20, y_align: Clutter.ActorAlign.CENTER,
        }));
        this._empty.add_child(new St.Label({
            text: '暂无通知',
            style_class: CSS.empty,
            x_align: Clutter.ActorAlign.CENTER,
        }));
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
                for (const {timeLabel, notification} of this._times) {
                    if (timeLabel)
                        timeLabel.text = formatRelativeTime(notification.datetime);
                }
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
            if (card.group)
                this._applyGlass(card.actor);
        }
    }

    _applyGlass(actor) {
        if (!actor)
            return;
        actor.set_style(glassStyle(this._glassOpacity));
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
                for (const field of ['title', 'body', 'datetime', 'urgency', 'gicon']) {
                    this._signals.connect(notification, `notify::${field}`,
                        () => this._scheduleRebuild());
                }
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
        this.onSummary?.(shown[0] ?? null);
        for (const key of this._expanded) {
            if (!shown.some(g => g.source.title === key && g.notifications.length > 1))
                this._expanded.delete(key);
        }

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

    expandLatest() {
        const first = this._cards[0];
        first?.expand?.(true, false);
        this._app._shade.scrollToLatest();
    }

    collapseAll() {
        for (const card of this._cards)
            card.expand?.(false, false);
        this._expanded.clear();
    }

    _clearCards() {
        this._times = [];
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

    _createCard(group) {
        const {source, notifications} = group;
        const count = notifications.length;
        const card = makeBox({orientation: Clutter.Orientation.VERTICAL,
            style_class: CSS.card, x_expand: true});
        if (notifications.some(n => n.urgency === Urgency.CRITICAL))
            card.add_style_class_name(CSS.cardCritical);
        this._applyGlass(card);
        const header = makeBox({spacing: 10, x_expand: true});
        const gicon = notifications[0].gicon ?? source.icon;
        header.add_child(new St.Icon({
            ...(gicon ? {gicon} : {icon_name: 'preferences-system-notifications-symbolic'}),
            fallback_icon_name: 'preferences-system-notifications-symbolic',
            icon_size: 24, style_class: CSS.cardIcon, y_align: Clutter.ActorAlign.CENTER,
        }));
        const label = new St.Label({text: source.title || '通知', style_class: CSS.cardApp,
            x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        header.add_child(label);
        const record = {actor: card, group};
        this._cards.push(record);

        const top = new St.Button({child: header, can_focus: true,
            style_class: 'rin-notice-head', x_expand: true});
        card.add_child(top);
        card.add_child(this._message(notifications[0], count === 1));
        if (count === 1) {
            top.can_focus = false;
            top.connect('clicked', () => this._activate(notifications[0]));
            return card;
        }

        const badge = makeBox({style_class: CSS.cardCount, spacing: 6,
            y_align: Clutter.ActorAlign.CENTER});
        badge.add_child(new St.Label({text: `${count} 条`}));
        const arrow = new St.Icon({icon_size: 14, y_align: Clutter.ActorAlign.CENTER});
        badge.add_child(arrow);
        header.add_child(badge);

        const fold = makeBox({orientation: Clutter.Orientation.VERTICAL,
            x_expand: true, clip_to_allocation: true, visible: false});
        card.add_child(fold);
        const key = source.title;
        let open = false;
        let populated = false;
        record.expand = (value, animate) => {
            if (open === value && animate)
                return;
            open = value;
            if (open) {
                this._expanded.add(key);
                if (!populated) {
                    for (const item of notifications.slice(1))
                        fold.add_child(this._message(item, false, true));
                    populated = true;
                }
            } else {
                this._expanded.delete(key);
            }
            arrow.icon_name = open ? 'pan-up-symbolic' : 'pan-down-symbolic';
            top.accessible_name = `${open ? '收起' : '展开'}${key}的 ${count} 条通知`;
            fold.remove_all_transitions();
            const previous = fold.visible ? fold.height : 0;
            fold.set_height(-1);
            if (!animate || !this._app._shade.motionEnabled || !card.mapped) {
                fold.visible = open;
                fold.opacity = open ? 255 : 0;
                return;
            }
            fold.show();
            const natural = fold.get_preferred_height(Math.max(1, top.width))[1];
            fold.height = previous;
            fold.ease({
                height: open ? natural : 0, opacity: open ? 255 : 0,
                duration: open ? 230 : 170,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                onComplete: () => {
                    fold.visible = open;
                    fold.set_height(-1);
                },
            });
        };
        top.connect('clicked', () => record.expand(!open, true));
        record.expand(this._expanded.has(key), false);
        return card;
    }

    _activate(notification) {
        if (this._enabled)
            this._app.closeAndActivate(() => notification.activate());
    }

    _message(notification, showActions, divider = false) {
        const row = makeBox({orientation: Clutter.Orientation.VERTICAL, x_expand: true,
            style_class: divider ? 'rin-message-extra' : 'rin-message'});
        const button = new St.Button({can_focus: true, x_expand: true,
            style_class: 'rin-message-button'});
        const root = makeBox({orientation: Clutter.Orientation.VERTICAL, spacing: 2, x_expand: true});
        const header = makeBox({spacing: 8, x_expand: true});
        root.add_child(header);
        button.set_child(root);
        row.add_child(button);
        button.connect('clicked', () => this._activate(notification));
        const timeLabel = new St.Label({
            text: formatRelativeTime(notification.datetime),
            style_class: CSS.cardTime,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._times.push({timeLabel, notification});

        const title = new St.Label({
            style_class: CSS.cardTitle,
            x_expand: true,
        });
        title.clutter_text.set_markup(plainMarkup(
            truncate(notification.title || '', 120)));
        title.clutter_text.single_line_mode = true;
        title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        header.add_child(title);
        header.add_child(timeLabel);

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
        const actions = showActions && Array.isArray(notification.actions)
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
            row.add_child(actionRow);
        }

        return row;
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
