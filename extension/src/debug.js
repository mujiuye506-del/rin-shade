// Development-only D-Bus interface.  Same-user only; useful for previewing the
// shade and for recovering with `Close` if a future bug traps input.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {CONFIG} from './config.js';

const INTERFACE_XML = `
<node>
  <interface name="org.rin.Shade">
    <method name="Open"/>
    <method name="Close"/>
    <method name="SetProgress">
      <arg type="d" direction="in"/>
    </method>
    <method name="SetGlassOpacity">
      <arg type="d" direction="in"/>
    </method>
    <method name="GetState">
      <arg type="s" direction="out"/>
    </method>
    <method name="Screenshot">
      <arg type="s" direction="in"/>
      <arg type="s" direction="out"/>
    </method>
  </interface>
</node>`;

export class DebugDBus {
    constructor(app) {
        this._app = app;
        this._exported = null;
        this._ownerId = 0;
    }

    export() {
        try {
            this._exported = Gio.DBusExportedObject.wrapJSObject(INTERFACE_XML, this);
            this._exported.export(Gio.DBus.session, CONFIG.DBUS_PATH);
            this._ownerId = Gio.bus_own_name(
                Gio.BusType.SESSION,
                CONFIG.DBUS_NAME,
                Gio.BusNameOwnerFlags.NONE,
                null, null, null);
        } catch (e) {
            logError(e, 'Rin Shade: failed to export debug D-Bus');
            this._exported = null;
            this._ownerId = 0;
        }
    }

    destroy() {
        if (this._ownerId) {
            try {
                Gio.bus_unown_name(this._ownerId);
            } catch (_e) {}
            this._ownerId = 0;
        }
        if (!this._exported)
            return;
        try {
            this._exported.unexport();
        } catch (_e) {}
        this._exported = null;
    }

    Open() {
        this._app.openFromDebug();
    }

    Close() {
        this._app.forceClose('dbus-close');
    }

    SetProgress(progress) {
        this._app.setProgressFromDebug(progress);
    }

    SetGlassOpacity(value) {
        this._app.setGlassOpacity(value);
    }

    GetState() {
        return this._app.getDebugState();
    }

    ScreenshotAsync(params, invocation) {
        const [path] = params;
        this._app.captureScreenshot(path)
            .then(result => {
                invocation.return_value(new GLib.Variant('(s)', [result]));
            })
            .catch(e => {
                invocation.return_value(new GLib.Variant('(s)', [`ERROR: ${e}`]));
            });
    }
}
