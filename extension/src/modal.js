// Modal grab + notification banner suppression for the shade.

import Shell from 'gi://Shell';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

export class ModalSession {
    constructor(actor) {
        this._actor = actor;
        this._grab = null;
        this._prevBannerBlocked = null;
    }

    get active() {
        return this._grab !== null;
    }

    push() {
        if (this._grab)
            return true;
        if (!this._actor)
            return false;

        try {
            this._prevBannerBlocked = Main.messageTray._bannerBlocked;
            Main.messageTray.bannerBlocked = true;
            this._grab = Main.pushModal(this._actor, {
                actionMode: Shell.ActionMode.SYSTEM_MODAL,
            });
            return this._grab !== null;
        } catch (e) {
            logError(e, 'Rin Shade: pushModal failed');
            this._grab = null;
            this._restoreBanner();
            return false;
        }
    }

    pop() {
        if (!this._grab) {
            this._restoreBanner();
            return;
        }
        const grab = this._grab;
        this._grab = null;
        try {
            Main.popModal(grab);
        } catch (e) {
            // The actor may have been destroyed; pushModal's destroy handler
            // already popped the grab.  popModal resets action mode in that case.
            log('Rin Shade: popModal skipped: ' + e.message);
        }
        this._restoreBanner();
    }

    destroy() {
        this.pop();
        this._actor = null;
    }

    _restoreBanner() {
        if (this._prevBannerBlocked === null)
            return;
        try {
            Main.messageTray.bannerBlocked = this._prevBannerBlocked;
        } catch (_e) {
            // message tray may be gone during shutdown
        }
        this._prevBannerBlocked = null;
    }
}
