import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';
import {makeBox, glassStyle} from './layout.js';
import {SignalSet} from './signals.js';

const helper = '/usr/local/libexec/rin-shade-vpn';
const vertical = Clutter.Orientation.VERTICAL;
const center = Clutter.ActorAlign.CENTER;

function button(label, action, icon = null) {
    const b = new St.Button({style_class: 'rin-setting', can_focus: true,
        x_expand: true, accessible_name: label});
    if (icon) {
        const row = makeBox({spacing: 6, x_align: center});
        row.add_child(new St.Icon({icon_name: icon, icon_size: 16, y_align: center}));
        row.add_child(new St.Label({text: label, y_align: center}));
        b.child = row;
    } else {
        b.label = label;
    }
    b.connect('clicked', action);
    return b;
}

function active(b, on) {
    if (on)
        b.add_style_pseudo_class('checked');
    else
        b.remove_style_pseudo_class('checked');
}

export class SettingsCard {
    constructor(app) {
        this.signals = new SignalSet();
        this.actor = makeBox({style_class: 'rin-controls rin-settings',
            orientation: vertical, spacing: 10, x_expand: true});
        const head = makeBox({spacing: 8});
        head.add_child(new St.Label({text: '设置', style_class: 'rin-settings-title',
            x_expand: true, y_align: center}));
        this.watch = button('正计时', () => app.focus.tap(false));
        this.alarm = button('倒计时', () => app.focus.tap(true));
        head.add_child(this.watch);
        head.add_child(this.alarm);
        this.actor.add_child(head);
        const row = makeBox({spacing: 6});
        this.actor.add_child(row);
        const compact = logicalWidth() < 1100;
        const toggle = (label, icon, schema, key, enabled, write) => {
            const source = Gio.SettingsSchemaSource.get_default().lookup(schema, true);
            if (!source?.has_key(key))
                return;
            const settings = new Gio.Settings({settings_schema: source});
            const b = button(label, () => write(settings, key, !enabled(settings, key)),
                compact ? null : icon);
            const refresh = () => {
                const checked = enabled(settings, key);
                active(b, checked);
                b.accessible_name = label + (checked ? '，已开启' : '，已关闭');
                b.reactive = b.can_focus = settings.is_writable(key);
                b.opacity = b.reactive ? 255 : 120;
            };
            this.signals.connect(settings, 'changed::' + key, refresh);
            this.signals.connect(settings, 'writable-changed::' + key, refresh);
            refresh();
            row.add_child(b);
        };
        toggle('免打扰', 'notifications-disabled-symbolic',
            'org.gnome.desktop.notifications', 'show-banners',
            (s, k) => !s.get_boolean(k), (s, k, on) => s.set_boolean(k, !on));
        toggle('夜光', 'night-light-symbolic',
            'org.gnome.settings-daemon.plugins.color', 'night-light-enabled',
            (s, k) => s.get_boolean(k), (s, k, on) => s.set_boolean(k, on));
        toggle('深色', 'display-brightness-symbolic',
            'org.gnome.desktop.interface', 'color-scheme',
            (s, k) => s.get_string(k) === 'prefer-dark',
            (s, k, on) => s.set_string(k, on ? 'prefer-dark' : 'prefer-light'));

        this.lines = makeBox({orientation: vertical, spacing: 5, visible: false});
        const vpn = makeBox({spacing: 6});
        this.select = button('VPN  ·  线路', () => {
            this.lines.visible = !this.lines.visible;
            if (this.lines.visible)
                this.refresh();
        });
        this.power = button('开启', () => {
            if (this.current)
                this._run('off', this.current);
            else if (this.preferred)
                this._run('on', this.preferred);
            else
                this.lines.show();
        });
        vpn.add_child(this.select);
        vpn.add_child(this.power);
        this.note = new St.Label({style_class: 'rin-vpn-note', visible: false});
        this.note.clutter_text.line_wrap = true;
        this.actor.add_child(vpn);
        this.actor.add_child(this.lines);
        this.actor.add_child(this.note);
        this._display([], null);
    }

    setGlassOpacity(value) {
        this.actor.set_style(glassStyle(value));
    }

    setRunning(on) {
        this.watch.label = this.watch.accessible_name = on ? '结束专注' : '正计时';
        active(this.watch, on);
        this.alarm.visible = !on;
    }

    refresh() {
        this._run(GLib.file_test(helper, GLib.FileTest.IS_EXECUTABLE) ? 'list' : 'status');
    }

    _display(names, current, message = '') {
        this.current = current;
        this.preferred = current || (names.includes(this.preferred) ? this.preferred : names[0]);
        this.select.label = 'VPN  ·  ' + (this.preferred || '线路') + '  ▾';
        this.select.reactive = this.select.can_focus = !!names.length;
        this.select.accessible_name = this.select.label;
        this.power.label = this.power.accessible_name = current ? '关闭' : '开启';
        this.power.reactive = this.power.can_focus = !!this.preferred && !this.busy;
        this.power.opacity = this.power.reactive ? 255 : 110;
        active(this.power, !!current);
        this.lines.destroy_all_children();
        for (const name of names) {
            const line = button(name, () => {
                this.lines.hide();
                if (name !== current)
                    this._run('on', name);
            });
            active(line, name === current);
            this.lines.add_child(line);
        }
        this.note.text = message;
        this.note.visible = !!message;
    }

    async _run(action, ...args) {
        if (this.busy || this.destroyed)
            return;
        this.busy = true;
        this.power.reactive = false;
        if (args.length) {
            this.note.text = '正在更新 VPN…';
            this.note.show();
        }
        try {
            const argv = action === 'status'
                ? ['/usr/bin/ip', '-j', 'link', 'show', 'type', 'wireguard']
                : ['/usr/bin/sudo', '-n', '--', helper, action, ...args];
            const proc = Gio.Subprocess.new(argv,
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
            const output = await new Promise((resolve, reject) => {
                proc.communicate_utf8_async(null, null, (p, result) => {
                    try {
                        resolve(p.communicate_utf8_finish(result)[1]);
                    } catch (e) {
                        reject(e);
                    }
                });
            });
            if (this.destroyed)
                return;
            if (!proc.get_successful())
                throw new Error('helper unavailable');
            if (action === 'status') {
                this.busy = false;
                const names = JSON.parse(output).map(link => link.ifname);
                this._display([], null, '仅查看 · 运行 tools/install-vpn.sh 授权');
                this.select.label = names.length ? 'VPN  ·  ' + names.join(', ') : 'VPN  ·  未连接';
                this.select.accessible_name = this.select.label;
                this.power.label = this.power.accessible_name = '未授权';
                return;
            }
            const {names, current, error} = JSON.parse(output);
            this.busy = false;
            this._display(names, current, error || (!names.length ? '没有可用的 WireGuard 配置' : ''));
        } catch (_e) {
            this.busy = false;
            if (!this.destroyed)
                this._display([], null, 'VPN 不可用，请检查授权和配置');
        }
    }

    destroy() {
        this.destroyed = true;
        this.signals.disconnectAll();
    }
}

function logicalWidth() {
    return global.stage.width / St.ThemeContext.get_for_stage(global.stage).scale_factor;
}
