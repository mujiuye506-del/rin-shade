// Rin Shade - stable extension loader.
//
// The real implementation lives in src/ (or build/rN/ during development) and
// is loaded with a dynamic import.  Keeping this file free of static imports of
// the implementation lets `gnome-extensions disable/enable` pick up a fresh
// revision directory without restarting the shell.

import Gio from 'gi://Gio';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const STYLESHEET = 'style.css';

function readCurrentRevision(baseDir) {
    try {
        const file = baseDir.get_child('build').get_child('CURRENT');
        const [, contents] = file.load_contents(null);
        if (contents instanceof Uint8Array) {
            const text = new TextDecoder().decode(contents).trim();
            if (/^r[0-9A-Za-z._-]+$/.test(text))
                return `build/${text}`;
        }
    } catch (_e) {
        // no CURRENT file: use src/
    }
    return 'src';
}

export default class RinShadeExtension extends Extension {
    constructor(metadata) {
        super(metadata);
        this._app = null;
        this._stylesheet = null;
        this._enableToken = 0;
    }

    async enable() {
        const token = ++this._enableToken;
        const baseDir = this.dir instanceof Gio.File
            ? this.dir
            : Gio.File.new_for_path(String(this.dir));
        const revision = readCurrentRevision(baseDir);
        const implDir = baseDir.get_child(revision);
        const appFile = implDir.get_child('app.js');
        const styleFile = implDir.get_child(STYLESHEET);

        const theme = St.ThemeContext.get_for_stage(global.stage).get_theme();
        try {
            theme.load_stylesheet(styleFile);
            this._stylesheet = styleFile;
        } catch (e) {
            logError(e, 'Rin Shade: failed to load stylesheet');
        }

        let mod;
        try {
            mod = await import(appFile.get_uri());
        } catch (e) {
            this._unloadStylesheet();
            throw e;
        }

        if (token !== this._enableToken) {
            this._unloadStylesheet();
            return;
        }

        if (!mod?.RinShadeApp)
            throw new Error('Rin Shade: app.js did not export RinShadeApp');

        this._app = new mod.RinShadeApp(this, implDir);
        try {
            await this._app.enable();
        } catch (e) {
            try {
                this._app.disable();
            } catch (_ignored) {
                // ignore cleanup failures after a failed enable
            }
            this._app = null;
            this._unloadStylesheet();
            throw e;
        }
    }

    disable() {
        this._enableToken++;
        if (this._app) {
            try {
                this._app.disable();
            } catch (e) {
                logError(e, 'Rin Shade: error while disabling');
            }
            this._app = null;
        }
        this._unloadStylesheet();
    }

    _unloadStylesheet() {
        if (!this._stylesheet)
            return;
        try {
            const theme = St.ThemeContext.get_for_stage(global.stage).get_theme();
            theme.unload_stylesheet(this._stylesheet);
        } catch (e) {
            logError(e, 'Rin Shade: failed to unload stylesheet');
        }
        this._stylesheet = null;
    }
}
