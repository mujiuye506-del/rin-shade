import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const device = '/dev/input/by-path/platform-AMDI0010:00-event-mouse';
const name = 'ASCF120C:00 2808:0353 Touchpad';

// Only this device uses the optional fast path. Other touchpads keep HOLD.
export class TapReader {
    constructor(dir, phase) {
        this._path = dir.get_child('tap.py').get_path();
        this._phase = phase;
        this.ready = false;
        this._check();
        this._poll = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 5, () => {
            this._check();
            return GLib.SOURCE_CONTINUE;
        });
    }

    owns(event) {
        return this.ready && event.get_source_device()?.get_device_name() === name;
    }

    _check() {
        if (GLib.access(device, 4) !== 0) {
            this._stop();
            return;
        }
        if (this._proc)
            return;
        try {
            this._proc = Gio.Subprocess.new(['/usr/bin/python3', '-I', this._path],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
            const input = new Gio.DataInputStream({base_stream: this._proc.get_stdout_pipe()});
            this._read(input, this._proc);
        } catch (_e) {
            this._stop();
        }
    }

    _read(input, proc) {
        input.read_line_async(GLib.PRIORITY_DEFAULT, null, (stream, result) => {
            if (this._proc !== proc)
                return;
            try {
                const [line] = stream.read_line_finish_utf8(result);
                if (line === null) {
                    this._stop();
                    return;
                }
                if (line === 'ready')
                    this.ready = true;
                else if (this.ready)
                    this._phase(line);
                this._read(input, proc);
            } catch (_e) {
                this._stop();
            }
        });
    }

    _stop() {
        if (this.ready)
            this._phase('cancel');
        this.ready = false;
        this._proc?.force_exit();
        this._proc = null;
    }

    destroy() {
        GLib.source_remove(this._poll);
        this._stop();
    }
}
