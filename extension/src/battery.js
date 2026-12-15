// Top-right battery card for the shade.
//
// Battery state comes from the UPower DisplayDevice and the current power mode
// from power-profiles-daemon. Clicking the card switches between power-saver
// and balanced. All system-bus access is asynchronous; a missing service only
// leaves placeholder text and never breaks the shell.

import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {makeBox, glassStyle} from './layout.js';
import {SignalSet} from './signals.js';

const UPOWER_NAME = 'org.freedesktop.UPower';
const UPOWER_DISPLAY_PATH = '/org/freedesktop/UPower/devices/DisplayDevice';
const UPOWER_DEVICE_IFACE = 'org.freedesktop.UPower.Device';

const POWER_PROFILES_NAME = 'org.freedesktop.UPower.PowerProfiles';
const POWER_PROFILES_PATH = '/org/freedesktop/UPower/PowerProfiles';
const POWER_PROFILES_IFACE = 'org.freedesktop.UPower.PowerProfiles';

const PROPERTIES_IFACE = 'org.freedesktop.DBus.Properties';
const DBUS_TIMEOUT_MS = 5000;
const REFRESH_INTERVAL_S = 30;

// UPower Device.State values that mean the battery is being charged.
const BATTERY_STATE_UNKNOWN = 0;
const BATTERY_STATE_CHARGING = 1;
const BATTERY_STATE_PENDING_CHARGE = 5;

const PROFILE_POWER_SAVER = 'power-saver';
const PROFILE_BALANCED = 'balanced';
const PROFILE_PERFORMANCE = 'performance';

// Extra classes for style.css (kept here so the module is self-contained).
const CARD_STYLE_CLASS = 'rin-battery-card';
const ICON_STYLE_CLASS = 'rin-battery-icon';
const PERCENT_STYLE_CLASS = 'rin-battery-percent';
const MODE_STYLE_CLASS = 'rin-battery-mode';

export class BatteryCard {
    constructor(app) {
        this._app = app;

        this._ready = false;
        this._destroyed = false;
        this._enabled = false;
        this._enableToken = 0;
        this._cancellable = null;
        this._signals = new SignalSet();
        this._logged = new Set();

        this._batteryProxy = null;
        this._powerProxy = null;
        this._timerId = 0;
        this._busy = false;
        this._glassOpacity = 1;
        this._embedded = false;

        this._percentage = null;
        this._batteryPresent = false;
        this._profile = null;

        this._actor = null;
        this._icon = null;
        this._percentLabel = null;
        this._modeLabel = null;

        try {
            this._buildActor();
            this._ready = true;
        } catch (e) {
            logError(e, 'Rin Shade: failed to build the battery card');
            try {
                this._actor = new St.Widget({visible: false});
            } catch (_e) {
                this._actor = null;
            }
        }

        this._updateAccessibleName();
        this.setGlassOpacity(this._glassOpacity);
    }

    get actor() {
        return this._actor;
    }

    bindSummary(box, icon, percent) {
        if (!this._ready)
            return;
        const sync = GObject.BindingFlags.SYNC_CREATE;
        this._actor.bind_property('visible', box, 'visible', sync);
        this._icon.bind_property('icon-name', icon, 'icon-name', sync);
        this._percentLabel.bind_property('text', percent, 'text', sync);
    }

    setGlassOpacity(value) {
        this._glassOpacity = Math.min(1, Math.max(0, Number(value)));
        this._applyGlassStyle();
    }

    setEmbedded(value) {
        this._embedded = !!value;
        if (this._actor)
            this._actor.x_expand = this._embedded;
        this._applyGlassStyle();
    }

    _applyGlassStyle() {
        if (!this._actor)
            return;
        try {
            if (this._embedded) {
                // Sitting inside the controls panel: no second glass card.
                this._actor.set_style(
                    'background-color: transparent; ' +
                    'background-gradient-start: rgba(255,255,255,0); ' +
                    'background-gradient-end: rgba(255,255,255,0); ' +
                    'border: none; border-radius: 0; padding: 0;');
                return;
            }
            this._actor.set_style(glassStyle(this._glassOpacity));
        } catch (_e) {
            // actor torn down between the null check and set_style
        }
    }

    // ---- lifecycle -----------------------------------------------------

    enable() {
        if (this._enabled)
            return;

        if (!this._ready || !this._actor) {
            this._log('card is not constructed, skipping enable');
            return;
        }

        this._enabled = true;
        const token = ++this._enableToken;
        this._cancellable = new Gio.Cancellable();
        this._busy = false;

        this._initBattery(token);
        this._initProfiles(token);
        this._startTimer();

        this._log('enabled');
    }

    disable() {
        this._enabled = false;
        this._enableToken++;
        this._busy = false;

        this._stopTimer();

        const cancellable = this._cancellable;
        this._cancellable = null;
        if (cancellable) {
            try {
                cancellable.cancel();
            } catch (_e) {
                // already cancelled
            }
        }

        this._signals.disconnectAll();

        this._batteryProxy = null;
        this._powerProxy = null;

        this._resetDisplay();

        if (this._actor) {
            try {
                this._actor.visible = false;
            } catch (_e) {
                // stale actor during teardown
            }
        }
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;

        this.disable();
        this._ready = false;

        const actor = this._actor;
        this._actor = null;
        this._icon = null;
        this._percentLabel = null;
        this._modeLabel = null;

        if (actor) {
            try {
                actor.destroy();
            } catch (_e) {
                // already destroyed
            }
        }

        this._log('card destroyed');
    }

    // ---- actor construction -------------------------------------------

    _buildActor() {
        this._icon = new St.Icon({
            icon_name: 'battery-good-symbolic',
            icon_size: 24,
            style_class: ICON_STYLE_CLASS,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._percentLabel = new St.Label({
            text: '—',
            style_class: PERCENT_STYLE_CLASS,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._modeLabel = new St.Label({
            text: '未知',
            style_class: MODE_STYLE_CLASS,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.CENTER,
        });

        const content = makeBox({
            orientation: Clutter.Orientation.HORIZONTAL,
            spacing: 10,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        content.add_child(this._icon);
        content.add_child(this._percentLabel);
        // Push the mode label to the right edge of the card.
        content.add_child(new St.Widget({x_expand: true, reactive: false}));
        content.add_child(this._modeLabel);

        this._actor = new St.Button({
            style_class: CARD_STYLE_CLASS,
            child: content,
            reactive: true,
            can_focus: true,
            track_hover: true,
            visible: false,
        });
        this._actor.accessible_name = '电池';
        this._actor.connect('clicked', () => this._onClicked());
    }

    _onClicked() {
        try {
            this._togglePowerProfile();
        } catch (e) {
            this._logOnce('click',
                `power mode click failed: ${this._errorText(e)}`);
        }
    }

    // ---- system-bus setup ---------------------------------------------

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
            this._logOnce('battery-init',
                `battery service unavailable: ${this._errorText(e)}`);
        }
    }

    async _initProfiles(token) {
        try {
            const proxy = await this._newProxy(
                POWER_PROFILES_NAME, POWER_PROFILES_PATH,
                POWER_PROFILES_IFACE, token);
            if (!this._isCurrent(token))
                return;

            this._powerProxy = proxy;
            this._signals.connect(proxy, 'g-properties-changed',
                () => this._syncProfile());
            this._syncProfile();
        } catch (e) {
            if (!this._isCurrent(token))
                return;
            this._logOnce('profile-init',
                `power profile service unavailable: ${this._errorText(e)}`);
        }
    }

    _newProxy(name, objectPath, interfaceName, token) {
        const cancellable = this._cancellable;
        return new Promise((resolve, reject) => {
            if (!this._isCurrent(token) || !cancellable) {
                reject(new Error('cancelled'));
                return;
            }

            try {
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
            } catch (e) {
                reject(e);
            }
        });
    }

    _callSystem(name, objectPath, interfaceName, methodName, parameters, token) {
        const cancellable = this._cancellable;
        return new Promise((resolve, reject) => {
            if (!this._isCurrent(token) || !cancellable) {
                reject(new Error('cancelled'));
                return;
            }

            try {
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
            } catch (e) {
                reject(e);
            }
        });
    }

    // ---- battery -------------------------------------------------------

    _syncBattery() {
        if (!this._enabled || !this._batteryProxy)
            return;

        const present = this._cachedBool(this._batteryProxy, 'IsPresent');
        if (present === false) {
            this._batteryPresent = false;
            this._percentage = null;
            this._updateVisibility();
            return;
        }

        const percentageValue =
            this._cachedDouble(this._batteryProxy, 'Percentage');
        if (percentageValue === null)
            return;

        const state = this._cachedUint32(this._batteryProxy, 'State') ??
            BATTERY_STATE_UNKNOWN;
        this._applyBattery(percentageValue, state);
    }

    async _pollBattery(token) {
        const parameters = new GLib.Variant('(s)', [UPOWER_DEVICE_IFACE]);
        const reply = await this._callSystem(
            UPOWER_NAME, UPOWER_DISPLAY_PATH, PROPERTIES_IFACE, 'GetAll',
            parameters, token);
        if (!this._isCurrent(token))
            return;

        const [properties] = reply.deepUnpack();
        if (!properties || typeof properties !== 'object')
            return;

        const presentValue = unwrapVariant(properties.IsPresent);
        const present = typeof presentValue === 'boolean'
            ? presentValue
            : true;
        if (!present) {
            this._batteryPresent = false;
            this._percentage = null;
            this._updateVisibility();
            return;
        }

        const percentageValue = unwrapVariant(properties.Percentage);
        if (typeof percentageValue !== 'number' ||
            !Number.isFinite(percentageValue))
            return;

        const stateValue = unwrapVariant(properties.State);
        const state = typeof stateValue === 'number'
            ? stateValue
            : BATTERY_STATE_UNKNOWN;
        this._applyBattery(percentageValue, state);
    }

    _applyBattery(percentageValue, state) {
        if (!this._ready)
            return;

        const percentage = clamp(Math.round(percentageValue), 0, 100);
        this._percentage = percentage;
        this._batteryPresent = true;

        if (this._percentLabel) {
            try {
                this._percentLabel.text = `${percentage}%`;
            } catch (_e) {
                // stale label during teardown
            }
        }

        if (this._icon) {
            try {
                this._icon.icon_name = this._batteryIconName(percentage, state);
            } catch (_e) {
                // a missing icon is not fatal
            }
        }

        this._updateAccessibleName();
        this._updateVisibility();
    }

    _batteryIconName(percentage, state) {
        let iconName;
        if (percentage >= 80)
            iconName = 'battery-full-symbolic';
        else if (percentage >= 30)
            iconName = 'battery-good-symbolic';
        else if (percentage >= 10)
            iconName = 'battery-low-symbolic';
        else
            iconName = 'battery-caution-symbolic';

        const charging = state === BATTERY_STATE_CHARGING ||
            state === BATTERY_STATE_PENDING_CHARGE;
        return charging
            ? iconName.replace('-symbolic', '-charging-symbolic')
            : iconName;
    }

    // ---- power profiles ------------------------------------------------

    _syncProfile() {
        if (!this._enabled || !this._powerProxy)
            return;

        const active = this._cachedString(this._powerProxy, 'ActiveProfile');
        if (active === null)
            return;
        this._applyProfile(active);
    }

    async _pollProfile(token) {
        const active = await this._readActiveProfile(token);
        if (!this._isCurrent(token) || active === null)
            return;
        this._applyProfile(active);
    }

    async _readActiveProfile(token) {
        const parameters = new GLib.Variant('(ss)', [
            POWER_PROFILES_IFACE,
            'ActiveProfile',
        ]);
        const reply = await this._callSystem(
            POWER_PROFILES_NAME, POWER_PROFILES_PATH, PROPERTIES_IFACE, 'Get',
            parameters, token);

        const [value] = reply.deepUnpack();
        const active = unwrapVariant(value);
        return typeof active === 'string' ? active : null;
    }

    _applyProfile(active) {
        if (!this._ready)
            return;

        this._profile = active;
        if (this._modeLabel) {
            try {
                this._modeLabel.text = profileLabel(active);
            } catch (_e) {
                // stale label during teardown
            }
        }

        this._updateAccessibleName();
        this._updateVisibility();
    }

    _togglePowerProfile() {
        if (!this._enabled || !this._ready || this._busy)
            return;
        if (!this._powerProxy)
            return;

        const active = this._cachedString(this._powerProxy, 'ActiveProfile');
        const next = active === PROFILE_POWER_SAVER
            ? PROFILE_BALANCED
            : PROFILE_POWER_SAVER;

        const token = this._enableToken;
        this._busy = true;

        this._setPowerProfile(next, token)
            .catch(e => {
                if (!this._isCurrent(token))
                    return;
                // Keep showing whatever the service actually reports.
                this._syncProfile();
                this._logOnce('profile-set',
                    `power mode switch failed: ${this._errorText(e)}`);
            })
            .finally(() => {
                if (this._isCurrent(token))
                    this._busy = false;
            });
    }

    async _setPowerProfile(profile, token) {
        const parameters = new GLib.Variant('(ssv)', [
            POWER_PROFILES_IFACE,
            'ActiveProfile',
            new GLib.Variant('s', profile),
        ]);

        await this._callSystem(
            POWER_PROFILES_NAME, POWER_PROFILES_PATH, PROPERTIES_IFACE, 'Set',
            parameters, token);

        if (!this._isCurrent(token))
            return;

        // Do not trust the requested value: re-read the real property.
        try {
            const actual = await this._readActiveProfile(token);
            if (!this._isCurrent(token))
                return;
            if (actual !== null)
                this._applyProfile(actual);
            else
                this._syncProfile();
        } catch (e) {
            if (!this._isCurrent(token))
                return;
            this._syncProfile();
            this._logOnce('profile-verify',
                `power mode verification failed: ${this._errorText(e)}`);
        }
    }

    // ---- fallback refresh ----------------------------------------------

    _startTimer() {
        this._stopTimer();
        this._timerId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT, REFRESH_INTERVAL_S, () => {
                if (!this._enabled) {
                    this._timerId = 0;
                    return GLib.SOURCE_REMOVE;
                }
                try {
                    this._refreshFromService();
                } catch (e) {
                    this._logOnce('refresh',
                        `periodic refresh failed: ${this._errorText(e)}`);
                }
                return GLib.SOURCE_CONTINUE;
            });
    }

    _stopTimer() {
        if (this._timerId) {
            try {
                GLib.source_remove(this._timerId);
            } catch (_e) {
                // already removed
            }
            this._timerId = 0;
        }
    }

    _refreshFromService() {
        if (!this._enabled)
            return;

        const token = this._enableToken;

        if (this._batteryProxy) {
            this._pollBattery(token).catch(e => {
                if (!this._isCurrent(token))
                    return;
                this._logOnce('battery-poll',
                    `battery refresh failed: ${this._errorText(e)}`);
            });
        }

        if (this._powerProxy) {
            this._pollProfile(token).catch(e => {
                if (!this._isCurrent(token))
                    return;
                this._logOnce('profile-poll',
                    `power mode refresh failed: ${this._errorText(e)}`);
            });
        }
    }

    // ---- display helpers -----------------------------------------------

    _resetDisplay() {
        this._percentage = null;
        this._batteryPresent = false;
        this._profile = null;

        if (this._percentLabel) {
            try {
                this._percentLabel.text = '—';
            } catch (_e) {
                // stale label during teardown
            }
        }
        if (this._modeLabel) {
            try {
                this._modeLabel.text = '未知';
            } catch (_e) {
                // stale label during teardown
            }
        }
        if (this._icon) {
            try {
                this._icon.icon_name = 'battery-good-symbolic';
            } catch (_e) {
                // stale icon during teardown
            }
        }

        this._updateAccessibleName();
        this._updateVisibility();
    }

    _updateVisibility() {
        if (!this._actor)
            return;
        try {
            this._actor.visible = this._enabled && this._ready &&
                this._batteryPresent && this._percentage !== null;
        } catch (_e) {
            // stale actor during teardown
        }
    }

    _updateAccessibleName() {
        if (!this._actor)
            return;

        const battery = this._percentage === null
            ? '电池状态未知'
            : `电池 ${this._percentage}%`;
        const mode = this._profile === null
            ? '电源模式未知'
            : `电源模式：${profileLabel(this._profile)}`;

        try {
            this._actor.accessible_name =
                `${battery}，${mode}，点击切换省电与正常模式`;
        } catch (_e) {
            // a destroyed actor ignores the property
        }
    }

    // ---- cached proxy values -------------------------------------------

    // GJS 1.90 returns GLib.Variant.get_string() as [value, length] because of
    // the gsize out-parameter, so read cached properties through unpack().
    _cachedBool(proxy, property) {
        try {
            const value = proxy?.get_cached_property(property);
            if (!value)
                return null;
            const unpacked = value.unpack();
            return typeof unpacked === 'boolean' ? unpacked : null;
        } catch (_e) {
            return null;
        }
    }

    _cachedDouble(proxy, property) {
        try {
            const value = proxy?.get_cached_property(property);
            if (!value)
                return null;
            const unpacked = value.unpack();
            return typeof unpacked === 'number' ? unpacked : null;
        } catch (_e) {
            return null;
        }
    }

    _cachedUint32(proxy, property) {
        try {
            const value = proxy?.get_cached_property(property);
            if (!value)
                return null;
            const unpacked = value.unpack();
            return typeof unpacked === 'number' ? unpacked : null;
        } catch (_e) {
            return null;
        }
    }

    _cachedString(proxy, property) {
        try {
            const value = proxy?.get_cached_property(property);
            if (!value)
                return null;
            const unpacked = value.unpack();
            return typeof unpacked === 'string' ? unpacked : null;
        } catch (_e) {
            return null;
        }
    }

    // ---- misc ----------------------------------------------------------

    _isCurrent(token) {
        return this._enabled && token === this._enableToken;
    }

    _errorText(error) {
        if (!error)
            return 'unknown error';
        return error.message ?? String(error);
    }

    _log(message) {
        try {
            this._app?._log?.(`battery: ${message}`);
        } catch (_e) {
            // logging must never break the card
        }
    }

    _logOnce(key, message) {
        if (this._logged.has(key))
            return;
        this._logged.add(key);
        this._log(message);
    }
}

function profileLabel(profile) {
    switch (profile) {
    case PROFILE_POWER_SAVER:
        return '省电';
    case PROFILE_BALANCED:
        return '正常';
    case PROFILE_PERFORMANCE:
        return '性能';
    default:
        return '未知';
    }
}

// deepUnpack() leaves a{sv}/v members as GLib.Variant objects in this GJS;
// accept either a variant or an already-unpacked value.
function unwrapVariant(value) {
    if (value && typeof value.unpack === 'function') {
        try {
            return value.unpack();
        } catch (_e) {
            return undefined;
        }
    }
    return value;
}

function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
}
