import Clutter from 'gi://Clutter';
import St from 'gi://St';
import {ModalDialog} from 'resource:///org/gnome/shell/ui/modalDialog.js';
import {clockText, readDuration} from './session.js';
import {makeBox} from './layout.js';

const center = Clutter.ActorAlign.CENTER;
function heading(text, style_class = 'rin-focus-title') {
    return new St.Label({text, style_class, x_align: center});
}

// Numeric fields accept six consecutive digits without invoking an IME.
function field(label, value, max, move) {
    const entry = new St.Label({
        text: value, style_class: 'rin-focus-field', accessible_name: label,
        can_focus: true, reactive: true,
    });
    let first = '';
    entry.connect('key-focus-in', () => {
        first = '';
        entry.add_style_pseudo_class('selected');
    });
    entry.connect('key-focus-out', () => entry.remove_style_pseudo_class('selected'));
    entry.connect('button-press-event', () => {
        first = '';
        entry.grab_key_focus();
        return Clutter.EVENT_STOP;
    });
    const adjust = delta => {
        first = '';
        const v = Math.min(max, Math.max(0, Number(entry.text) + delta));
        entry.text = String(v).padStart(2, '0');
    };
    let remainder = 0;
    entry.connect('scroll-event', (_a, event) => {
        switch (event.get_scroll_direction()) {
        case Clutter.ScrollDirection.UP: adjust(1); break;
        case Clutter.ScrollDirection.DOWN: adjust(-1); break;
        case Clutter.ScrollDirection.SMOOTH:
            remainder -= event.get_scroll_delta()[1];
            adjust(Math.trunc(remainder));
            remainder %= 1;
            break;
        }
        return Clutter.EVENT_STOP;
    });
    entry.connect('key-press-event', (_a, event) => {
        const key = event.get_key_symbol();
        const digit = key >= Clutter.KEY_KP_0 && key <= Clutter.KEY_KP_9
            ? key - Clutter.KEY_KP_0 : key - Clutter.KEY_0;
        if (digit >= 0 && digit <= 9) {
            entry.text = (first + digit).padStart(2, '0');
            if (first) {
                first = '';
                if (Number(entry.text) <= max)
                    move(1);
            } else {
                first = String(digit);
            }
        } else if (key === Clutter.KEY_BackSpace || key === Clutter.KEY_Delete) {
            entry.text = '00';
            first = '';
        } else if (key === Clutter.KEY_Left || key === Clutter.KEY_Right || key === Clutter.KEY_colon) {
            move(key === Clutter.KEY_Left ? -1 : 1);
        } else if (key === Clutter.KEY_Up || key === Clutter.KEY_Down) {
            adjust(key === Clutter.KEY_Up ? 1 : -1);
        } else {
            return Clutter.EVENT_PROPAGATE;
        }
        return Clutter.EVENT_STOP;
    });
    return entry;
}

export function durationDialog(start) {
    const dialog = new ModalDialog({styleClass: 'rin-focus-dialog'});
    const box = dialog.contentLayout;
    box.add_child(heading('开始专注'));
    const row = makeBox({spacing: 8, x_align: center});
    const fields = ['时', '分', '秒'].map((unit, i) => {
        if (i)
            row.add_child(heading(':', 'rin-focus-colon'));
        const column = makeBox({orientation: Clutter.Orientation.VERTICAL, spacing: 6});
        const entry = field(unit, i === 1 ? '25' : '00', i ? 59 : 99,
            delta => fields[i + delta]?.grab_key_focus());
        column.add_child(entry);
        column.add_child(heading(unit, 'rin-focus-caption'));
        row.add_child(column);
        return entry;
    });
    box.add_child(row);
    const hint = heading('', 'rin-focus-caption');
    box.add_child(hint);
    const submit = () => {
        const seconds = readDuration(fields.map(f => f.text));
        if (!seconds)
            return;
        dialog.close();
        start(seconds);
    };
    dialog.addButton({label: '取消', key: Clutter.KEY_Escape, action: () => dialog.close()});
    const ok = dialog.addButton({label: '开始', default: true, action: submit});
    const validate = () => {
        const valid = !!readDuration(fields.map(f => f.text));
        ok.reactive = ok.can_focus = valid;
        ok.opacity = valid ? 255 : 110;
        hint.text = valid ? '直接输入，或用滚轮、↑ ↓ 调整' : '请输入 00:00:01 至 99:59:59';
    };
    for (const entry of fields)
        entry.connect('notify::text', validate);
    validate();
    dialog.setInitialKeyFocus(fields[0]);
    return dialog;
}

export function reportDialog(report) {
    const dialog = new ModalDialog({styleClass: 'rin-focus-dialog'});
    const box = dialog.contentLayout;
    box.add_child(heading(report.completed ? '倒计时完成' : '本次专注'));
    box.add_child(heading(clockText(report.elapsed / 1000), 'rin-focus-total'));
    const scroll = new St.ScrollView({
        style_class: 'rin-focus-log', overlay_scrollbars: true,
        hscrollbar_policy: St.PolicyType.NEVER,
    });
    const rows = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style: 'spacing: 8px;'});
    const line = (name, value) => {
        const row = makeBox({spacing: 14});
        row.add_child(new St.Label({text: name, x_expand: true}));
        row.add_child(new St.Label({text: value, style_class: 'rin-log-value'}));
        rows.add_child(row);
    };
    rows.add_child(new St.Label({text: '前台停留', style_class: 'rin-log-title'}));
    for (const {name, ms} of report.totals)
        line(name, ms < 1000 ? '< 1 秒' : clockText(ms / 1000));
    if (!report.totals.length)
        line('无前台应用', '');
    rows.add_child(new St.Label({text: '应用记录', style_class: 'rin-log-title'}));
    for (const {at, opened, name} of report.events)
        line((opened ? '打开  ' : '关闭  ') + name, clockText(at / 1000));
    if (!report.events.length)
        line('没有打开或关闭应用', '');
    scroll.set_child(rows);
    box.add_child(scroll);
    dialog.addButton({label: '完成', default: true, action: () => dialog.close()});
    dialog.connect('key-press-event', (_a, event) => {
        if (event.get_key_symbol() !== Clutter.KEY_Escape)
            return Clutter.EVENT_PROPAGATE;
        dialog.close();
        return Clutter.EVENT_STOP;
    });
    return dialog;
}
