// Small helper to track signal connections and disconnect them in one place.

export class SignalSet {
    constructor() {
        this._entries = [];
    }

    connect(obj, signal, callback) {
        if (!obj)
            return 0;
        try {
            const id = obj.connect(signal, callback);
            this._entries.push([obj, id]);
            return id;
        } catch (e) {
            logError(e, `Rin Shade: failed to connect ${signal}`);
            return 0;
        }
    }

    connectObject(obj, signal, callback) {
        return this.connect(obj, signal, callback);
    }

    disconnectAll() {
        for (const [obj, id] of this._entries) {
            try {
                obj.disconnect(id);
            } catch (_e) {
                // object already destroyed
            }
        }
        this._entries = [];
    }
}
