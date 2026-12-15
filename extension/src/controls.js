// Lock-screen control panel: Wi-Fi, Bluetooth, volume and brightness.
//
// The panel is intentionally self-contained. System services are reached
// asynchronously over the system bus (NetworkManager, BlueZ, UPower); volume
// comes from the shell's shared Gvc mixer and brightness from the Meta
// backlight objects exposed by the monitor manager.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {getMixerControl} from 'resource:///org/gnome/shell/ui/status/volume.js';

import {CSS} from './config.js';
import {makeBox, glassStyle} from './layout.js';
import {SignalSet} from './signals.js';

const TRACK_HEIGHT = 22;
const FILL_HEIGHT = 8;
const KNOB_SIZE = 16;
const DBUS_TIMEOUT_MS = 5000;

const PROPERTIES_IFACE = 'org.freedesktop.DBus.Properties';

const NM_NAME = 'org.freedesktop.NetworkManager';
const NM_PATH = '/org/freedesktop/NetworkManager';
const NM_IFACE = 'org.freedesktop.NetworkManager';

const BLUEZ_NAME = 'org.bluez';
const BLUEZ_MANAGER_IFACE = 'org.freedesktop.DBus.ObjectManager';
const BLUEZ_ADAPTER_IFACE = 'org.bluez.Adapter1';

const UPOWER_NAME = 'org.freedesktop.UPower';
const UPOWER_DISPLAY_PATH = '/org/freedesktop/UPower/devices/DisplayDevice';
const UPOWER_DEVICE_IFACE = 'org.freedesktop.UPower.Device';

// UPower DeviceState values used below.
const UPOWER_STATE_UNKNOWN = 0;
const UPOWER_STATE_CHARGING = 1;
const UPOWER_STATE_DISCHARGING = 2;
const UPOWER_STATE_FULLY_CHARGED = 4;
const UPOWER_STATE_PENDING_CHARGE = 5;
const UPOWER_STATE_PENDING_DISCHARGE = 6;

export class ControlsPanel {
    constructor(app) {
        this._app = app;

        // Lifecycle.
        this._enabled = false;
        this._enableToken = 0;
        this._cancellable = null;
        this._logged = new Set();

        // Signal groups; all are torn down together in disable().
        this._signals = new SignalSet();
        this._backlightSignals = new SignalSet();
        this._sinkSignals = new SignalSet();
        this._adapterSignals = new SignalSet();

        // Volume.
        this._mixer = null;
        this._volumeSink = null;

        // Brightness.
        this._backlights = [];

        // NetworkManager.
        this._wifiProxy = null;
        this._wifiToggleOk = true;
        this._wifiBusy = false;

        // BlueZ.
        this._btProxy = null;
        this._btAdapterPath = null;
        this._btToggleOk = true;
        this._btBusy = false;
        this._btInitInFlight = false;
        this._btRefreshPending = false;
        this._bluezSubId = 0;

        // UPower.
        this._batteryProxy = null;

        // Actors are created unconditionally so the getters always work. The
        // individual controls are null if their construction failed.
        this._toggleRow = null;
        this._wifiButton = null;
        this._wifiToggleIcon = null;
        this._btButton = null;
        this._btToggleIcon = null;
        this._volumeRow = null;
        this._volumeSlider = null;
        this._brightnessRow = null;
        this._brightnessSlider = null;
        this._wifiStatusItem = null;
        this._wifiStatusIcon = null;
        this._batteryItem = null;
        this._batteryIcon = null;
        this._batteryLabel = null;

        this._actor = makeBox({
            style_class: CSS.controls,
            orientation: Clutter.Orientation.VERTICAL,
            spacing: 12,
            reactive: true,
            x_expand: true,
            y_expand: false,
            y_align: Clutter.ActorAlign.START,
            visible: false,
        });

        this._statusActor = makeBox({
            style_class: CSS.statusRow,
            orientation: Clutter.Orientation.HORIZONTAL,
            spacing: 12,
            reactive: false,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        // Pushes the items to the right edge of the externally sized status row.
        this._statusActor.add_child(new St.Widget({x_expand: true, reactive: false}));

        try {
            this._buildToggles();
        } catch (e) {
            logError(e, 'Rin Shade controls: failed to build toggles');
        }
        try {
            this._buildVolume();
        } catch (e) {
            logError(e, 'Rin Shade controls: failed to build volume slider');
        }
        try {
            this._buildBrightness();
        } catch (e) {
            logError(e, 'Rin Shade controls: failed to build brightness slider');
        }
        try {
            this._buildStatus();
        } catch (e) {
            logError(e, 'Rin Shade controls: failed to build status row');
        }

        this._updateControlsVisibility();
        this._updateStatusVisibility();
    }

    get actor() {
        return this._actor;
    }

    get statusActor() {
        return this._statusActor;
    }

    attachBattery(actor) {
        if (!actor || !this._actor)
            return;
        if (actor.get_parent() === this._actor)
            return;
        try {
            actor.x_expand = true;
            this._actor.insert_child_at_index(actor, 0);
        } catch (e) {
            logError(e, 'Rin Shade controls: failed to attach battery row');
        }
    }

    setGlassOpacity(value) {
        this._glassOpacity = Math.min(1, Math.max(0, Number(value)));
        if (!this._actor)
            return;
        this._actor.set_style(glassStyle(this._glassOpacity));
    }

    // ---- lifecycle -----------------------------------------------------

    enable() {
        if (this._enabled)
            return;

        this._enabled = true;
        const token = ++this._enableToken;
        this._cancellable = new Gio.Cancellable();

        this._wifiToggleOk = true;
        this._wifiBusy = false;
        this._btToggleOk = true;
        this._btBusy = false;
        this._btInitInFlight = false;
        this._btRefreshPending = false;

        this._resetUiForEnable();

        this._setupVolume();
        this._setupBrightness();

        this._initWifi(token).catch(e => this._onAsyncError('Wi-Fi', token, e));
        this._setupBluetooth(token);
        this._initBattery(token).catch(e => this._onAsyncError('Battery', token, e));

        this._updateControlsVisibility();
        this._updateStatusVisibility();
        this._log('enabled');
    }

    disable() {
        this._enabled = false;
        this._enableToken++;

        const cancellable = this._cancellable;
        this._cancellable = null;
        if (cancellable) {
            try {
                cancellable.cancel();
            } catch (_e) {
                // already cancelled
            }
        }

        this._volumeSlider?.cancelDrag();
        this._brightnessSlider?.cancelDrag();

        this._signals.disconnectAll();
        this._backlightSignals.disconnectAll();
        this._sinkSignals.disconnectAll();
        this._adapterSignals.disconnectAll();

        if (this._bluezSubId) {
            try {
                Gio.DBus.system.signal_unsubscribe(this._bluezSubId);
            } catch (_e) {
                // connection already gone
            }
            this._bluezSubId = 0;
        }

        this._mixer = null;
        this._volumeSink = null;
        this._backlights = [];
        this._wifiProxy = null;
        this._wifiBusy = false;
        this._btProxy = null;
        this._btAdapterPath = null;
        this._btBusy = false;
        this._btInitInFlight = false;
        this._btRefreshPending = false;
        this._batteryProxy = null;

        this.actor?.hide();
        this._statusActor?.hide();
        this._log('disabled');
    }

    _resetUiForEnable() {
        this._volumeRow?.hide();
        this._brightnessRow?.hide();
        this._wifiButton?.hide();
        this._btButton?.hide();
        this._toggleRow?.hide();
        this._wifiStatusItem?.hide();
        this._batteryItem?.hide();

        if (this._wifiButton) {
            this._wifiButton.reactive = true;
            this._setToggleActive(this._wifiButton, false);
        }
        if (this._btButton) {
            this._btButton.reactive = true;
            this._setToggleActive(this._btButton, false);
        }
    }

    // ---- UI construction ----------------------------------------------

    _buildToggles() {
        this._toggleRow = makeBox({
            orientation: Clutter.Orientation.HORIZONTAL,
            spacing: 12,
            x_expand: true,
            y_align: Clutter.ActorAlign.START,
            visible: false,
        });

        this._toggleRow.layout_manager.homogeneous = true;
        const wifi = this._makeToggle('network-wireless-symbolic', 'Wi-Fi');
        this._wifiButton = wifi.button;
        this._wifiToggleIcon = wifi.icon;
        this._wifiButton.connect('clicked', () => this._toggleWifi());
        this._toggleRow.add_child(this._wifiButton);

        const bt = this._makeToggle('bluetooth-disabled-symbolic', '蓝牙');
        this._btButton = bt.button;
        this._btToggleIcon = bt.icon;
        this._btButton.connect('clicked', () => this._toggleBluetooth());
        this._toggleRow.add_child(this._btButton);

        this.actor.add_child(this._toggleRow);
    }

    _makeToggle(iconName, labelText) {
        const icon = new St.Icon({
            icon_name: iconName,
            icon_size: 21,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const label = new St.Label({
            text: labelText,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const box = makeBox({
            spacing: 10,
            x_align: Clutter.ActorAlign.CENTER,
        });
        box.add_child(icon);
        box.add_child(label);

        const button = new St.Button({
            style_class: CSS.toggle,
            child: box,
            reactive: true,
            x_expand: true,
            can_focus: true,
        });
        button.accessible_name = labelText;
        return {button, icon};
    }

    _buildVolume() {
        this._volumeSlider = new SliderRow({
            iconName: 'audio-volume-high-symbolic',
            accessibleName: '音量',
            onUserChange: value => this._onVolumeChanged(value),
        });
        this._volumeRow = this._volumeSlider.actor;
        this._volumeRow.visible = false;
        this.actor.add_child(this._volumeRow);
    }

    _buildBrightness() {
        this._brightnessSlider = new SliderRow({
            iconName: 'display-brightness-symbolic',
            accessibleName: '亮度',
            onUserChange: value => this._onBrightnessChanged(value),
        });
        this._brightnessRow = this._brightnessSlider.actor;
        this._brightnessRow.visible = false;
        this.actor.add_child(this._brightnessRow);
    }

    _buildStatus() {
        this._wifiStatusItem = makeBox({
            style_class: CSS.statusItem,
            orientation: Clutter.Orientation.HORIZONTAL,
            spacing: 4,
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._wifiStatusIcon = new St.Icon({
            icon_name: 'network-wireless-offline-symbolic',
            icon_size: 16,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._wifiStatusItem.add_child(this._wifiStatusIcon);
        this._statusActor.add_child(this._wifiStatusItem);

        this._batteryItem = makeBox({
            style_class: CSS.statusItem,
            orientation: Clutter.Orientation.HORIZONTAL,
            spacing: 4,
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._batteryIcon = new St.Icon({
            icon_name: 'battery-good-symbolic',
            icon_size: 16,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._batteryLabel = new St.Label({
            text: '',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._batteryItem.add_child(this._batteryIcon);
        this._batteryItem.add_child(this._batteryLabel);
        this._statusActor.add_child(this._batteryItem);
    }

    _setToggleActive(button, active) {
        if (!button)
            return;
        try {
            if (active)
                button.add_style_class_name(CSS.toggleActive);
            else
                button.remove_style_class_name(CSS.toggleActive);
        } catch (_e) {
            // stale actor during teardown
        }
    }

    _updateControlsVisibility() {
        const togglesVisible =
            (this._wifiButton?.visible ?? false) ||
            (this._btButton?.visible ?? false);

        if (this._toggleRow)
            this._toggleRow.visible = togglesVisible;

        if (!this.actor)
            return;

        if (!this._enabled) {
            this.actor.visible = false;
            return;
        }

        this.actor.visible = togglesVisible ||
            (this._volumeRow?.visible ?? false) ||
            (this._brightnessRow?.visible ?? false);
    }

    _updateStatusVisibility() {
        if (!this._statusActor)
            return;

        const anyVisible =
            (this._wifiStatusItem?.visible ?? false) ||
            (this._batteryItem?.visible ?? false);

        this._statusActor.visible = this._enabled && anyVisible;
    }

    // ---- async system-bus helpers -------------------------------------

    _isCurrent(token) {
        return this._enabled && token === this._enableToken;
    }

    _onAsyncError(kind, token, error) {
        if (!this._isCurrent(token))
            return;
        this._logOnce(`${kind}-async`, `${kind} setup failed: ${this._errorText(error)}`);
    }

    _newProxy(name, objectPath, interfaceName, token) {
        const cancellable = this._cancellable;
        return new Promise((resolve, reject) => {
            if (!this._isCurrent(token) || !cancellable) {
                reject(new Error('cancelled'));
                return;
            }

            Gio.DBusProxy.new_for_bus(
                Gio.BusType.SYSTEM,
                Gio.DBusProxyFlags.NONE,
                null,
                name,
                objectPath,
                interfaceName,
                cancellable,
                (source, result) => {
                    try {
                        resolve(Gio.DBusProxy.new_for_bus_finish(result));
                    } catch (e) {
                        reject(e);
                    }
                });
        });
    }

    _callSystem(name, objectPath, interfaceName, methodName, parameters, token) {
        const cancellable = this._cancellable;
        return new Promise((resolve, reject) => {
            if (!this._isCurrent(token) || !cancellable) {
                reject(new Error('cancelled'));
                return;
            }

            Gio.DBus.system.call(
                name,
                objectPath,
                interfaceName,
                methodName,
                parameters,
                null,
                Gio.DBusCallFlags.NONE,
                DBUS_TIMEOUT_MS,
                cancellable,
                (connection, result) => {
                    try {
                        resolve(connection.call_finish(result));
                    } catch (e) {
                        reject(e);
                    }
                });
        });
    }

    _cachedBool(proxy, property) {
        try {
            const value = proxy?.get_cached_property(property);
            return value ? value.get_boolean() : null;
        } catch (_e) {
            return null;
        }
    }

    _cachedUint32(proxy, property) {
        try {
            const value = proxy?.get_cached_property(property);
            return value ? value.get_uint32() : null;
        } catch (_e) {
            return null;
        }
    }

    _cachedDouble(proxy, property) {
        try {
            const value = proxy?.get_cached_property(property);
            return value ? value.get_double() : null;
        } catch (_e) {
            return null;
        }
    }

    _cachedInt64(proxy, property) {
        try {
            const value = proxy?.get_cached_property(property);
            return value ? Number(value.get_int64()) : null;
        } catch (_e) {
            return null;
        }
    }

    // ---- volume --------------------------------------------------------

    _setupVolume() {
        try {
            this._mixer = getMixerControl();
            this._signals.connect(this._mixer, 'state-changed',
                () => this._syncVolume());
            this._signals.connect(this._mixer, 'default-sink-changed',
                () => this._syncVolume());
            this._syncVolume();
        } catch (e) {
            this._mixer = null;
            this._volumeRow?.hide();
            this._updateControlsVisibility();
            this._logOnce('volume-init', `Volume control unavailable: ${this._errorText(e)}`);
        }
    }

    _syncVolume() {
        if (!this._enabled || !this._mixer)
            return;

        let sink = null;
        try {
            sink = this._mixer.get_default_sink();
        } catch (e) {
            this._volumeRow?.hide();
            this._updateControlsVisibility();
            this._logOnce('volume-sink', `Default sink unavailable: ${this._errorText(e)}`);
            return;
        }

        if (sink !== this._volumeSink)
            this._bindVolumeSink(sink);

        if (!sink) {
            this._volumeRow?.hide();
            this._updateControlsVisibility();
            return;
        }

        this._updateVolumeUI();
    }

    _bindVolumeSink(sink) {
        this._sinkSignals.disconnectAll();
        this._volumeSink = sink;

        if (!sink)
            return;

        this._sinkSignals.connect(sink, 'notify::volume',
            () => this._updateVolumeUI());
        this._sinkSignals.connect(sink, 'notify::is-muted',
            () => this._updateVolumeUI());
    }

    _updateVolumeUI() {
        if (!this._enabled)
            return;

        const mixer = this._mixer;
        const sink = this._volumeSink;
        if (!mixer || !sink) {
            this._volumeRow?.hide();
            this._updateControlsVisibility();
            return;
        }

        try {
            const max = mixer.get_vol_max_norm();
            if (!(max > 0))
                throw new Error('invalid volume range');

            const muted = sink.is_muted;
            const value = muted ? 0 : clamp(sink.volume / max, 0, 1);

            this._volumeSlider?.setValue(value);
            this._volumeSlider?.setLabel(muted
                ? '静音'
                : `${Math.round(value * 100)}%`);
            this._volumeRow?.show();
        } catch (e) {
            this._volumeRow?.hide();
            this._logOnce('volume-update', `Volume update failed: ${this._errorText(e)}`);
        }

        this._updateControlsVisibility();
    }

    _onVolumeChanged(value) {
        if (!this._enabled || !this._mixer || !this._volumeSink)
            return;

        try {
            const max = this._mixer.get_vol_max_norm();
            if (!(max > 0))
                return;

            const volume = Math.max(0, Math.round(clamp(value, 0, 1) * max));
            const changed = this._volumeSink.set_volume(volume);
            this._volumeSink.change_is_muted(false);
            if (changed)
                this._volumeSink.push_volume();
        } catch (e) {
            this._logOnce('volume-set', `Volume change failed: ${this._errorText(e)}`);
        }
    }

    // ---- brightness ----------------------------------------------------

    _setupBrightness() {
        try {
            const manager = this._monitorManager();
            if (!manager)
                throw new Error('monitor manager unavailable');

            this._signals.connect(manager, 'monitors-changed',
                () => this._refreshBrightness());
            this._refreshBrightness();
        } catch (e) {
            this._brightnessRow?.hide();
            this._updateControlsVisibility();
            this._logOnce('brightness-init', `Brightness control unavailable: ${this._errorText(e)}`);
        }
    }

    _monitorManager() {
        try {
            return global.backend?.get_monitor_manager?.() ?? null;
        } catch (_e) {
            return null;
        }
    }

    _refreshBrightness() {
        if (!this._enabled)
            return;

        this._backlightSignals.disconnectAll();
        this._backlights = [];

        const manager = this._monitorManager();
        if (manager) {
            try {
                for (const logicalMonitor of manager.get_logical_monitors()) {
                    for (const monitor of logicalMonitor.get_monitors()) {
                        try {
                            if (!monitor.is_active())
                                continue;
                            const backlight = monitor.get_backlight();
                            if (backlight)
                                this._backlights.push(backlight);
                        } catch (_e) {
                            // monitor disappeared during enumeration
                        }
                    }
                }
            } catch (e) {
                this._logOnce('brightness-monitors', `Brightness enumeration failed: ${this._errorText(e)}`);
            }
        }

        for (const backlight of this._backlights) {
            this._backlightSignals.connect(backlight, 'notify::brightness',
                () => this._updateBrightnessUI());
        }

        this._updateBrightnessUI();
    }

    _updateBrightnessUI() {
        if (!this._enabled)
            return;

        if (this._backlights.length === 0) {
            this._brightnessRow?.hide();
            this._updateControlsVisibility();
            return;
        }

        try {
            const backlight = this._backlights[0];
            const [min, max] = this._backlightRange(backlight);
            const raw = readProperty(backlight, 'brightness', 'brightness');
            const value = clamp(((raw ?? min) - min) / (max - min), 0, 1);

            this._brightnessSlider?.setValue(value);
            this._brightnessSlider?.setLabel(`${Math.round(value * 100)}%`);
            this._brightnessRow?.show();
        } catch (e) {
            this._brightnessRow?.hide();
            this._logOnce('brightness-update', `Brightness read failed: ${this._errorText(e)}`);
        }

        this._updateControlsVisibility();
    }

    _onBrightnessChanged(value) {
        if (!this._enabled)
            return;

        const next = clamp(value, 0, 1);
        for (const backlight of this._backlights) {
            try {
                const [min, max] = this._backlightRange(backlight);
                backlight.brightness = min + (max - min) * next;
            } catch (e) {
                this._logOnce('brightness-set', `Brightness change failed: ${this._errorText(e)}`);
            }
        }

        // Re-read from the backlight instead of trusting the requested value.
        this._updateBrightnessUI();
    }

    _backlightRange(backlight) {
        const min = readProperty(backlight, 'brightnessMin', 'brightness_min') ?? 0;
        const max = readProperty(backlight, 'brightnessMax', 'brightness_max') ?? 1;
        if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min)
            return [0, 1];
        return [min, max];
    }

    // ---- Wi-Fi ---------------------------------------------------------

    async _initWifi(token) {
        try {
            const proxy = await this._newProxy(NM_NAME, NM_PATH, NM_IFACE, token);
            if (!this._isCurrent(token))
                return;

            this._wifiProxy = proxy;
            this._signals.connect(proxy, 'g-properties-changed',
                () => this._syncWifi());
            this._syncWifi();
        } catch (e) {
            if (!this._isCurrent(token))
                return;

            this._wifiButton?.hide();
            this._wifiStatusItem?.hide();
            this._updateControlsVisibility();
            this._updateStatusVisibility();
            this._logOnce('wifi-init', `Wi-Fi control unavailable: ${this._errorText(e)}`);
        }
    }

    _syncWifi() {
        if (!this._enabled || !this._wifiProxy)
            return;

        const enabled = this._cachedBool(this._wifiProxy, 'WirelessEnabled');
        if (enabled === null) {
            this._wifiButton?.hide();
            this._wifiStatusItem?.hide();
            this._updateControlsVisibility();
            this._updateStatusVisibility();
            this._logOnce('wifi-properties', 'NetworkManager is missing WirelessEnabled');
            return;
        }

        const connectivity = this._cachedUint32(this._wifiProxy, 'Connectivity') ?? 1;
        const connected = enabled && connectivity === 4;
        const iconName = this._wifiIconName(enabled, connected);
        const accessibleName = this._wifiAccessibleName(enabled, connected);

        if (this._wifiButton && this._wifiToggleOk) {
            this._wifiButton.visible = true;
            this._wifiButton.accessible_name = accessibleName;
            if (this._wifiToggleIcon)
                this._wifiToggleIcon.icon_name = iconName;
            this._setToggleActive(this._wifiButton, enabled);
        }

        if (this._wifiStatusItem && this._wifiStatusIcon) {
            this._wifiStatusItem.visible = true;
            this._wifiStatusIcon.icon_name = iconName;
            this._wifiStatusIcon.accessible_name = accessibleName;
        }

        this._updateControlsVisibility();
        this._updateStatusVisibility();
    }

    _toggleWifi() {
        if (!this._enabled || !this._wifiProxy || !this._wifiToggleOk || this._wifiBusy)
            return;

        const enabled = this._cachedBool(this._wifiProxy, 'WirelessEnabled');
        if (enabled === null)
            return;

        const token = this._enableToken;
        this._wifiBusy = true;
        this._wifiButton.reactive = false;

        const parameters = new GLib.Variant('(ssv)', [
            NM_IFACE,
            'WirelessEnabled',
            new GLib.Variant('b', !enabled),
        ]);

        this._callSystem(NM_NAME, NM_PATH, PROPERTIES_IFACE, 'Set',
            parameters, token)
            .then(() => {
                if (!this._isCurrent(token))
                    return;
                this._wifiBusy = false;
                this._wifiButton.reactive = true;
                this._syncWifi();
            })
            .catch(e => {
                if (!this._isCurrent(token))
                    return;
                this._wifiBusy = false;
                this._wifiButton.reactive = true;
                this._wifiToggleOk = false;
                this._wifiButton.hide();
                this._updateControlsVisibility();
                this._logOnce('wifi-set', `Wi-Fi toggle failed: ${this._errorText(e)}`);
            });
    }

    _wifiIconName(enabled, connected) {
        if (!enabled)
            return 'network-wireless-offline-symbolic';
        return connected
            ? 'network-wireless-signal-excellent-symbolic'
            : 'network-wireless-symbolic';
    }

    _wifiAccessibleName(enabled, connected) {
        if (!enabled)
            return 'Wi-Fi：已关闭';
        return connected ? 'Wi-Fi：已连接' : 'Wi-Fi：已开启';
    }

    // ---- Bluetooth -----------------------------------------------------

    _setupBluetooth(token) {
        try {
            this._bluezSubId = Gio.DBus.system.signal_subscribe(
                BLUEZ_NAME,
                BLUEZ_MANAGER_IFACE,
                null,
                '/',
                null,
                Gio.DBusSignalFlags.NONE,
                this._onBluezSignal.bind(this));
        } catch (e) {
            this._logOnce('bluetooth-monitor', `Bluetooth monitoring unavailable: ${this._errorText(e)}`);
        }

        this._initBluetooth(token).catch(e => this._onAsyncError('Bluetooth', token, e));
    }

    _onBluezSignal(connection, senderName, objectPath, interfaceName, signalName, parameters) {
        if (!this._enabled)
            return;

        try {
            if (signalName === 'InterfacesAdded') {
                const [, interfaces] = parameters.deepUnpack();
                if (interfaces && interfaces[BLUEZ_ADAPTER_IFACE]) {
                    const token = this._enableToken;
                    this._initBluetooth(token)
                        .catch(e => this._onAsyncError('Bluetooth', token, e));
                }
            } else if (signalName === 'InterfacesRemoved') {
                const [removedPath, interfaces] = parameters.deepUnpack();
                const adapterGone =
                    removedPath === this._btAdapterPath ||
                    (interfaces && interfaces.includes(BLUEZ_ADAPTER_IFACE));
                if (!adapterGone)
                    return;

                this._dropAdapterProxy();
                this._btButton?.hide();
                this._updateControlsVisibility();

                const token = this._enableToken;
                this._initBluetooth(token)
                    .catch(e => this._onAsyncError('Bluetooth', token, e));
            }
        } catch (e) {
            this._logOnce('bluetooth-signal', `Bluetooth signal handling failed: ${this._errorText(e)}`);
        }
    }

    async _initBluetooth(token) {
        if (this._btInitInFlight) {
            this._btRefreshPending = true;
            return;
        }

        this._btInitInFlight = true;
        try {
            const reply = await this._callSystem(
                BLUEZ_NAME,
                '/',
                BLUEZ_MANAGER_IFACE,
                'GetManagedObjects',
                null,
                token);
            if (!this._isCurrent(token))
                return;

            const [objects] = reply.deepUnpack();
            let adapterPath = null;
            for (const path of Object.keys(objects ?? {})) {
                if (objects[path] && objects[path][BLUEZ_ADAPTER_IFACE]) {
                    adapterPath = path;
                    break;
                }
            }

            if (!adapterPath) {
                this._dropAdapterProxy();
                this._btButton?.hide();
                this._updateControlsVisibility();
                this._logOnce('bluetooth-adapter', 'No Bluetooth adapter found');
                return;
            }

            if (adapterPath === this._btAdapterPath && this._btProxy) {
                this._syncBluetooth();
                return;
            }

            this._dropAdapterProxy();
            const proxy = await this._newProxy(
                BLUEZ_NAME, adapterPath, BLUEZ_ADAPTER_IFACE, token);
            if (!this._isCurrent(token))
                return;

            this._btAdapterPath = adapterPath;
            this._btProxy = proxy;
            this._adapterSignals.connect(proxy, 'g-properties-changed',
                () => this._syncBluetooth());
            this._syncBluetooth();
        } catch (e) {
            if (!this._isCurrent(token))
                return;

            this._dropAdapterProxy();
            this._btButton?.hide();
            this._updateControlsVisibility();
            this._logOnce('bluetooth-init', `Bluetooth control unavailable: ${this._errorText(e)}`);
        } finally {
            this._btInitInFlight = false;

            if (this._btRefreshPending && this._enabled) {
                this._btRefreshPending = false;
                const tokenNow = this._enableToken;
                this._initBluetooth(tokenNow)
                    .catch(e => this._onAsyncError('Bluetooth', tokenNow, e));
            }
        }
    }

    _dropAdapterProxy() {
        this._adapterSignals.disconnectAll();
        this._btProxy = null;
        this._btAdapterPath = null;
    }

    _syncBluetooth() {
        if (!this._enabled || !this._btProxy)
            return;

        const powered = this._cachedBool(this._btProxy, 'Powered');
        if (powered === null) {
            this._btButton?.hide();
            this._updateControlsVisibility();
            this._logOnce('bluetooth-properties', 'BlueZ adapter is missing Powered');
            return;
        }

        if (this._btButton && this._btToggleOk) {
            this._btButton.visible = true;
            this._btButton.accessible_name = `蓝牙：${powered ? '已开启' : '已关闭'}`;
            if (this._btToggleIcon) {
                this._btToggleIcon.icon_name = powered
                    ? 'bluetooth-active-symbolic'
                    : 'bluetooth-disabled-symbolic';
            }
            this._setToggleActive(this._btButton, powered);
        }

        this._updateControlsVisibility();
    }

    _toggleBluetooth() {
        if (!this._enabled || !this._btProxy || !this._btAdapterPath ||
            !this._btToggleOk || this._btBusy)
            return;

        const powered = this._cachedBool(this._btProxy, 'Powered');
        if (powered === null)
            return;

        const token = this._enableToken;
        const adapterPath = this._btAdapterPath;
        this._btBusy = true;
        this._btButton.reactive = false;

        const parameters = new GLib.Variant('(ssv)', [
            BLUEZ_ADAPTER_IFACE,
            'Powered',
            new GLib.Variant('b', !powered),
        ]);

        this._callSystem(BLUEZ_NAME, adapterPath, PROPERTIES_IFACE, 'Set',
            parameters, token)
            .then(() => {
                if (!this._isCurrent(token))
                    return;
                this._btBusy = false;
                this._btButton.reactive = true;
                this._syncBluetooth();
            })
            .catch(e => {
                if (!this._isCurrent(token))
                    return;
                this._btBusy = false;
                this._btButton.reactive = true;
                this._btToggleOk = false;
                this._btButton.hide();
                this._updateControlsVisibility();
                this._logOnce('bluetooth-set', `Bluetooth toggle failed: ${this._errorText(e)}`);
            });
    }

    // ---- battery / status row -----------------------------------------

    async _initBattery(token) {
        try {
            const proxy = await this._newProxy(
                UPOWER_NAME, UPOWER_DISPLAY_PATH, UPOWER_DEVICE_IFACE, token);
            if (!this._isCurrent(token))
                return;

            this._batteryProxy = proxy;
            this._signals.connect(proxy, 'g-properties-changed',
                () => this._syncBattery());
            this._syncBattery();
        } catch (e) {
            if (!this._isCurrent(token))
                return;

            this._batteryItem?.hide();
            this._updateStatusVisibility();
            this._logOnce('battery-init', `Battery status unavailable: ${this._errorText(e)}`);
        }
    }

    _syncBattery() {
        if (!this._enabled || !this._batteryProxy)
            return;

        const present = this._cachedBool(this._batteryProxy, 'IsPresent');
        const percentageValue = this._cachedDouble(this._batteryProxy, 'Percentage');

        if (present === false || percentageValue === null) {
            this._batteryItem?.hide();
            this._updateStatusVisibility();
            if (present !== false)
                this._logOnce('battery-properties', 'UPower DisplayDevice has no Percentage');
            return;
        }

        if (!this._batteryItem || !this._batteryIcon || !this._batteryLabel)
            return;

        try {
            const percentage = clamp(Math.round(percentageValue), 0, 100);
            const state = this._cachedUint32(this._batteryProxy, 'State') ??
                UPOWER_STATE_UNKNOWN;
            const timeToEmpty = this._cachedInt64(this._batteryProxy, 'TimeToEmpty') ?? 0;

            this._batteryLabel.text = `${percentage}%`;
            this._batteryIcon.icon_name = this._batteryIconName(percentage, state);
            this._batteryLabel.accessible_name =
                this._batteryAccessibleName(percentage, state, timeToEmpty);
            this._batteryItem.visible = true;
        } catch (e) {
            this._batteryItem.hide();
            this._logOnce('battery-update', `Battery update failed: ${this._errorText(e)}`);
        }

        this._updateStatusVisibility();
    }

    _batteryIconName(percentage, state) {
        const step = clamp(Math.round(percentage / 10) * 10, 0, 100);

        if (state === UPOWER_STATE_CHARGING ||
            state === UPOWER_STATE_PENDING_CHARGE)
            return `battery-level-${step}-charging-symbolic`;

        if (percentage >= 80)
            return 'battery-full-symbolic';
        if (percentage >= 30)
            return 'battery-good-symbolic';
        if (percentage >= 10)
            return 'battery-low-symbolic';
        return 'battery-caution-symbolic';
    }

    _batteryAccessibleName(percentage, state, timeToEmpty) {
        let text = `电池 ${percentage}%`;

        if (state === UPOWER_STATE_CHARGING ||
            state === UPOWER_STATE_PENDING_CHARGE) {
            text += '，充电中';
        } else if (state === UPOWER_STATE_FULLY_CHARGED) {
            text += '，已充满';
        } else if ((state === UPOWER_STATE_DISCHARGING ||
                    state === UPOWER_STATE_PENDING_DISCHARGE) &&
                   timeToEmpty > 0) {
            text += `，剩余 ${formatDuration(timeToEmpty)}`;
        }

        return text;
    }

    // ---- misc ----------------------------------------------------------

    _errorText(error) {
        if (!error)
            return 'unknown error';
        return error.message ?? String(error);
    }

    _log(message) {
        try {
            this._app?._log?.(`controls: ${message}`);
        } catch (_e) {
            // logging must never break the panel
        }
    }

    _logOnce(key, message) {
        if (this._logged.has(key))
            return;
        this._logged.add(key);
        this._log(message);
    }
}

// A small draggable slider built from St actors. It intentionally does not
// import the shell slider widget; only primitive shell APIs are used.
export class SliderRow {
    constructor({iconName, accessibleName, onUserChange}) {
        this._onUserChange = onUserChange;
        this._value = 0;
        this._dragging = false;
        this._grab = null;

        this._icon = new St.Icon({
            icon_name: iconName,
            icon_size: 20,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._valueLabel = new St.Label({
            text: '0%',
            style_class: CSS.sliderLabel,
            width: 48,
            y_align: Clutter.ActorAlign.CENTER,
        });
        try {
            this._valueLabel.clutter_text.set_x_align(Clutter.ActorAlign.END);
        } catch (_e) {
            // default alignment is harmless
        }

        this.actor = makeBox({
            style_class: CSS.sliderRow,
            orientation: Clutter.Orientation.HORIZONTAL,
            spacing: 12,
            x_expand: true,
            reactive: false,
        });
        this.actor.add_child(this._icon);

        this._track = new St.Widget({
            style_class: CSS.sliderTrack,
            reactive: true,
            can_focus: true,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            height: TRACK_HEIGHT,
        });
        this._track.accessible_name = accessibleName;
        this._track.connect('key-press-event', (_actor, event) => {
            const key = event.get_key_symbol();
            if (key !== Clutter.KEY_Left && key !== Clutter.KEY_Right)
                return Clutter.EVENT_PROPAGATE;
            const step = key === Clutter.KEY_Right ? 0.05 : -0.05;
            this._commitValue(clamp(this._value + step, 0, 1));
            return Clutter.EVENT_STOP;
        });

        this._rail = new St.Widget({style_class: 'rin-slider-rail'});
        this._track.add_child(this._rail);
        this._fill = new St.Widget({
            style_class: CSS.sliderFill,
            reactive: false,
        });
        this._knob = new St.Widget({
            style_class: CSS.sliderKnob,
            reactive: false,
        });
        this._track.add_child(this._fill);
        this._track.add_child(this._knob);

        this.actor.add_child(this._track);
        this.actor.add_child(this._valueLabel);

        this._track.connect('notify::allocation', () => this._syncGeometry());

        this._gesture = new Clutter.PanGesture();
        try {
            this._gesture.set_begin_threshold(0);
        } catch (_e) {
            // default threshold is acceptable
        }
        this._gesture.connect('recognize', () => this._onPanBegin());
        this._gesture.connect('pan-update', () => this._onPanUpdate());
        this._gesture.connect('end', () => this._onPanEnd());
        this._track.add_action(this._gesture);

        this.setValue(0);
    }

    get value() {
        return this._value;
    }

    setValue(value) {
        this._value = clamp(value, 0, 1);
        this._syncGeometry();
        this._valueLabel.text = `${Math.round(this._value * 100)}%`;
    }

    setLabel(text) {
        this._valueLabel.text = text;
    }

    cancelDrag() {
        this._dragging = false;
        if (this._grab) {
            try {
                this._grab.dismiss();
            } catch (_e) {
                // grab already gone
            }
            this._grab = null;
        }
    }

    _syncGeometry() {
        try {
            if (!this._track.get_stage())
                return;
        } catch (_e) {
            return;
        }
        const width = this._track.width;
        const height = this._track.height || TRACK_HEIGHT;
        const fillHeight = Math.min(FILL_HEIGHT, height);

        const y = Math.round((height - fillHeight) / 2);
        this._rail.set_position(0, y);
        this._rail.set_size(width, fillHeight);
        this._fill.set_position(0, y);
        const knobX = Math.round(Math.max(0, width - KNOB_SIZE) * this._value);
        this._fill.set_size(knobX + KNOB_SIZE / 2, fillHeight);
        const knobY = Math.round((height - KNOB_SIZE) / 2);
        this._knob.set_size(KNOB_SIZE, KNOB_SIZE);
        this._knob.set_position(knobX, knobY);
    }

    _onPanBegin() {
        this._dragging = true;

        try {
            this._grab = global.stage.grab(this._track);
        } catch (_e) {
            this._grab = null;
        }

        const point = this._getCentroid();
        if (point)
            this._setFromX(point.x);

        return Clutter.EVENT_STOP;
    }

    _onPanUpdate() {
        if (!this._dragging)
            return;

        const point = this._getCentroid();
        if (point)
            this._setFromX(point.x);
    }

    _onPanEnd() {
        this._dragging = false;
        if (this._grab) {
            try {
                this._grab.dismiss();
            } catch (_e) {
                // grab already gone
            }
            this._grab = null;
        }
    }

    _getCentroid() {
        try {
            return this._gesture.get_centroid();
        } catch (_e) {
            return null;
        }
    }

    _setFromX(x) {
        const width = this._track.width;
        if (width <= 0)
            return;

        const padding = Math.min(KNOB_SIZE / 2, width / 2);
        const usable = Math.max(1, width - padding * 2);
        this._commitValue(clamp((x - padding) / usable, 0, 1));
    }

    _commitValue(value) {
        if (Math.abs(value - this._value) < 0.0001)
            return;
        this.setValue(value);

        try {
            this._onUserChange?.(this._value);
        } catch (e) {
            logError(e, 'Rin Shade controls: slider callback failed');
        }
    }
}

function readProperty(object, camelName, snakeName) {
    try {
        const value = object[camelName];
        if (value !== undefined && value !== null)
            return value;
    } catch (_e) {
        // try the GObject property spelling below
    }

    try {
        const value = object[snakeName];
        if (value !== undefined && value !== null)
            return value;
    } catch (_e) {
        // property unavailable
    }

    return undefined;
}

function formatDuration(seconds) {
    const totalMinutes = Math.max(1, Math.round(seconds / 60));
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;

    if (hours > 0) {
        return minutes > 0
            ? `${hours} 小时 ${minutes} 分钟`
            : `${hours} 小时`;
    }
    return `${minutes} 分钟`;
}

function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
}
