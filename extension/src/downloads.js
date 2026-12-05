// Compact liquid-glass downloads card for the shade's right column.
//
// Active downloads are read from Chromium-family History databases with a
// short-lived read-only sqlite3 subprocess, so a locked database or a broken
// query can never block the shell. When no database reports an active task,
// common download folders are scanned for browser temporary files.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {makeBox} from './layout.js';

const POLL_INTERVAL_MS = 3000;
const MAX_ROWS = 4;
const MAX_FALLBACK_ENTRIES = 2000;
const FALLBACK_SOURCE = '浏览器';

const DOWNLOAD_SQL =
    'SELECT id, target_path, current_path, received_bytes, total_bytes, ' +
    'state, site_url, tab_url, referrer FROM downloads ' +
    'WHERE state = 0 ORDER BY start_time DESC LIMIT 5;';

const TEMP_SUFFIXES = ['.crdownload', '.part', '.partial', '.download'];

const CLASS = {
    card: 'rin-download-card',
    header: 'rin-download-header',
    icon: 'rin-download-icon',
    title: 'rin-download-title',
    list: 'rin-download-list',
    row: 'rin-download-row',
    line: 'rin-download-line',
    source: 'rin-download-source',
    name: 'rin-download-name',
    percent: 'rin-download-percent',
    track: 'rin-download-track',
    fill: 'rin-download-fill',
    more: 'rin-download-more',
};

export class DownloadsCard {
    constructor(app) {
        this._app = app;
        this._ready = false;
        this._enabled = false;
        this._destroyed = false;
        this._timerId = 0;
        this._token = 0;
        this._pending = false;
        this._glassOpacity = 1;
        this._lastSignature = null;
        this._rows = [];
        this._sourceCache = new Map();
        this._spawnErrorLogged = false;
        this._actor = null;
        this._list = null;

        try {
            this._actor = this._buildActor();
            this._ready = true;
            this.setGlassOpacity(1);
        } catch (e) {
            logError(e, 'Rin Shade: failed to build the downloads card');
            this._actor = new St.Widget({visible: false});
            this._list = null;
        }
    }

    get actor() {
        return this._actor;
    }

    enable() {
        if (this._destroyed || this._enabled)
            return;
        this._enabled = true;

        if (!this._ready) {
            this._log('downloads: card is not constructed, skipping enable');
            return;
        }

        if (!this._timerId) {
            this._timerId = GLib.timeout_add(
                GLib.PRIORITY_DEFAULT, POLL_INTERVAL_MS, () => {
                    if (!this._enabled || this._destroyed) {
                        this._timerId = 0;
                        return GLib.SOURCE_REMOVE;
                    }
                    try {
                        this._poll();
                    } catch (e) {
                        logError(e, 'Rin Shade: downloads poll failed');
                    }
                    return GLib.SOURCE_CONTINUE;
                });
        }

        try {
            this._poll();
        } catch (e) {
            logError(e, 'Rin Shade: downloads initial poll failed');
        }
    }

    disable() {
        const wasEnabled = this._enabled;
        this._enabled = false;
        this._token++;
        this._pending = false;

        if (this._timerId) {
            try {
                GLib.source_remove(this._timerId);
            } catch (_e) {
                // already removed
            }
            this._timerId = 0;
        }

        this._sourceCache.clear();
        this._lastSignature = null;

        if (this._ready) {
            this._clearRows();
            this._hideCard();
        }

        if (wasEnabled)
            this._log('downloads: card disabled');
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this.disable();

        try {
            this._actor?.destroy();
        } catch (_e) {}
        this._actor = null;
        this._list = null;
        this._rows = [];
        this._ready = false;
    }

    setGlassOpacity(value) {
        const numeric = Number(value);
        if (!Number.isFinite(numeric))
            return;

        this._glassOpacity = clamp(numeric, 0, 1);
        if (!this._ready || !this._actor)
            return;

        try {
            this._actor.set_style(glassStyle(this._glassOpacity));
        } catch (_e) {}
    }

    // ---- actor construction ------------------------------------------

    _buildActor() {
        const card = makeBox({
            style_class: CLASS.card,
            orientation: Clutter.Orientation.VERTICAL,
            spacing: 7,
            visible: false,
            reactive: false,
            x_expand: true,
        });

        const header = makeBox({
            style_class: CLASS.header,
            orientation: Clutter.Orientation.HORIZONTAL,
            spacing: 7,
            x_expand: true,
        });

        const icon = new St.Icon({
            icon_name: 'folder-download-symbolic',
            icon_size: 16,
            style_class: CLASS.icon,
            y_align: Clutter.ActorAlign.CENTER,
        });
        header.add_child(icon);

        const title = new St.Label({
            text: '下载',
            style_class: CLASS.title,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        header.add_child(title);
        card.add_child(header);

        this._list = makeBox({
            style_class: CLASS.list,
            orientation: Clutter.Orientation.VERTICAL,
            spacing: 8,
            x_expand: true,
        });
        card.add_child(this._list);

        return card;
    }

    _buildRow(task) {
        const row = makeBox({
            style_class: CLASS.row,
            orientation: Clutter.Orientation.VERTICAL,
            spacing: 3,
            x_expand: true,
        });

        const line = makeBox({
            style_class: CLASS.line,
            orientation: Clutter.Orientation.HORIZONTAL,
            spacing: 8,
            x_expand: true,
        });

        const source = new St.Label({
            text: task.source,
            style_class: CLASS.source,
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.CENTER,
        });
        source.clutter_text.single_line_mode = true;
        source.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        line.add_child(source);

        const percent = new St.Label({
            text: task.percentText,
            style_class: CLASS.percent,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.CENTER,
        });
        line.add_child(percent);
        row.add_child(line);

        const name = new St.Label({
            text: task.name,
            style_class: CLASS.name,
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
        });
        name.clutter_text.single_line_mode = true;
        name.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        row.add_child(name);

        const track = new St.Widget({
            style_class: CLASS.track,
            x_expand: true,
            clip_to_allocation: true,
            reactive: false,
        });
        const fill = new St.Widget({
            style_class: CLASS.fill,
            visible: false,
            reactive: false,
        });
        track.add_child(fill);
        row.add_child(track);

        const entry = {
            row,
            track,
            fill,
            ratio: task.ratio,
            indeterminate: task.indeterminate,
        };
        const refresh = () => this._updateBar(entry);
        track.connect('notify::width', refresh);
        track.connect('notify::height', refresh);
        return entry;
    }

    _updateBar(entry) {
        if (!this._ready || !entry || !entry.track || !entry.fill)
            return;
        try {
            const width = entry.track.width;
            const height = entry.track.height;
            if (entry.indeterminate || width <= 0 || height <= 0) {
                entry.fill.hide();
                entry.fill.set_size(0, 0);
                return;
            }
            const fillWidth = clamp(Math.round(width * entry.ratio), 0, width);
            entry.fill.set_size(fillWidth, height);
            entry.fill.visible = fillWidth > 0;
        } catch (_e) {
            // The track was destroyed while a queued notification was pending.
        }
    }

    // ---- row rebuilds -------------------------------------------------

    _applyTasks(tasks) {
        if (!this._ready || !this._actor || !this._enabled || this._destroyed)
            return;

        const list = Array.isArray(tasks) ? tasks.filter(task => !!task) : [];
        const shown = list.slice(0, MAX_ROWS);
        const overflow = list.length - shown.length;

        const signature = JSON.stringify({
            rows: shown.map(task => [
                task.key,
                task.source,
                task.name,
                task.percentText,
                task.indeterminate ? 'i' : task.ratio.toFixed(4),
            ]),
            overflow,
        });

        if (signature === this._lastSignature) {
            if (list.length > 0)
                this._showCard();
            else
                this._hideCard();
            return;
        }
        this._lastSignature = signature;

        this._clearRows();

        if (list.length === 0) {
            this._hideCard();
            return;
        }

        for (const task of shown) {
            try {
                const entry = this._buildRow(task);
                this._list.add_child(entry.row);
                this._rows.push(entry);
            } catch (e) {
                logError(e, 'Rin Shade: failed to build a download row');
            }
        }

        if (overflow > 0) {
            try {
                const more = new St.Label({
                    text: `还有 ${overflow} 个下载`,
                    style_class: CLASS.more,
                    x_align: Clutter.ActorAlign.CENTER,
                });
                this._list.add_child(more);
                this._rows.push({
                    row: more,
                    track: null,
                    fill: null,
                    ratio: 0,
                    indeterminate: true,
                });
            } catch (e) {
                logError(e, 'Rin Shade: failed to build the downloads overflow label');
            }
        }

        if (this._rows.length === 0) {
            this._hideCard();
            return;
        }
        this._showCard();
    }

    _clearRows() {
        this._rows = [];
        if (!this._ready || !this._list)
            return;
        try {
            for (const child of this._list.get_children()) {
                try {
                    child.destroy();
                } catch (_e) {}
            }
        } catch (_e) {}
    }

    _showCard() {
        if (!this._ready || !this._actor)
            return;
        try {
            this._actor.show();
        } catch (_e) {}
    }

    _hideCard() {
        if (!this._ready || !this._actor)
            return;
        try {
            this._actor.hide();
        } catch (_e) {}
    }

    // ---- polling ------------------------------------------------------

    _poll() {
        if (!this._enabled || !this._ready || this._destroyed || this._pending)
            return;

        const token = this._token;
        const sources = this._getSources();

        if (sources.length === 0) {
            this._completePoll(token, sources);
            return;
        }

        this._pending = true;
        let completed = 0;

        for (const source of sources) {
            this._querySource(source, (ok, rows) => {
                if (!this._enabled || this._destroyed || token !== this._token)
                    return;

                completed++;
                if (ok) {
                    try {
                        this._storeSourceTasks(source, rows);
                    } catch (e) {
                        logError(e, 'Rin Shade: downloads row parse failed');
                    }
                }

                if (completed < sources.length)
                    return;

                this._pending = false;
                this._completePoll(token, sources);
            });
        }
    }

    _getSources() {
        const override = this._getOverridePath();
        if (override)
            return [{browser: 'Edge Demo', path: override, override: true}];

        const sources = [];
        for (const source of browserSources()) {
            try {
                if (Gio.File.new_for_path(source.path).query_exists(null))
                    sources.push(source);
            } catch (_e) {
                // A missing or unreadable path is simply not a source.
            }
        }
        return sources;
    }

    _getOverridePath() {
        try {
            const value = GLib.getenv('RIN_DOWNLOAD_DB');
            return typeof value === 'string' ? value.trim() : '';
        } catch (_e) {
            return '';
        }
    }

    _querySource(source, callback) {
        let proc = null;
        try {
            proc = Gio.Subprocess.new([
                'sqlite3',
                '-readonly',
                '-json',
                '-cmd', '.timeout 400',
                source.path,
                DOWNLOAD_SQL,
            ], Gio.SubprocessFlags.STDOUT_PIPE |
                Gio.SubprocessFlags.STDERR_SILENCE);
        } catch (e) {
            if (!this._spawnErrorLogged) {
                this._spawnErrorLogged = true;
                this._log(`downloads: sqlite3 unavailable: ${e.message ?? e}`);
            }
            callback(false, []);
            return;
        }

        try {
            proc.communicate_utf8_async(null, null, (process, result) => {
                let ok = false;
                let stdout = '';
                try {
                    const reply = process.communicate_utf8_finish(result);
                    ok = Array.isArray(reply) && !!reply[0];
                    stdout = Array.isArray(reply) && typeof reply[1] === 'string'
                        ? reply[1] : '';
                    if (ok)
                        ok = process.get_exit_status() === 0;
                } catch (_e) {
                    ok = false;
                }

                let rows = [];
                if (ok && stdout.trim() !== '') {
                    try {
                        const parsed = JSON.parse(stdout);
                        if (Array.isArray(parsed))
                            rows = parsed;
                        else
                            ok = false;
                    } catch (_e) {
                        ok = false;
                    }
                }

                callback(ok, rows);
            });
        } catch (e) {
            if (!this._spawnErrorLogged) {
                this._spawnErrorLogged = true;
                this._log(`downloads: sqlite3 spawn failed: ${e.message ?? e}`);
            }
            callback(false, []);
        }
    }

    _storeSourceTasks(source, rows) {
        const tasks = [];
        for (const row of Array.isArray(rows) ? rows : []) {
            try {
                const task = this._rowToTask(source, row);
                if (task)
                    tasks.push(task);
            } catch (_e) {
                // Ignore malformed rows from a partial or older schema.
            }
        }
        this._sourceCache.set(source.path, tasks);
    }

    _rowToTask(source, row) {
        if (!row || typeof row !== 'object')
            return null;

        const state = toNumber(row.state, 0);
        if (state !== 0)
            return null;

        const target = typeof row.target_path === 'string' ? row.target_path : '';
        const current = typeof row.current_path === 'string' ? row.current_path : '';
        const name = basename(target) || basename(current) || '未知文件';
        const received = Math.max(0, toNumber(row.received_bytes, 0));
        const total = Math.max(0, toNumber(row.total_bytes, 0));
        const host = hostFromUrl(row.site_url) ||
            hostFromUrl(row.tab_url) ||
            hostFromUrl(row.referrer);
        const indeterminate = total <= 0;
        const ratio = indeterminate ? 0 : clamp(received / total, 0, 1);
        const percentText = indeterminate
            ? '下载中'
            : `${Math.round(ratio * 100)}%`;
        const id = row.id ?? name;

        return {
            key: `${source.path}:${id}`,
            source: host ? `${source.browser} · ${host}` : source.browser,
            name,
            ratio,
            indeterminate,
            percentText,
        };
    }

    _collectCachedTasks(sources) {
        const active = new Set(sources.map(source => source.path));
        for (const path of [...this._sourceCache.keys()]) {
            if (!active.has(path))
                this._sourceCache.delete(path);
        }

        const tasks = [];
        for (const source of sources) {
            const cached = this._sourceCache.get(source.path);
            if (Array.isArray(cached))
                tasks.push(...cached);
        }
        return tasks;
    }

    _completePoll(token, sources) {
        if (!this._enabled || this._destroyed || token !== this._token)
            return;

        let tasks = [];
        try {
            tasks = this._collectCachedTasks(sources);
        } catch (_e) {
            tasks = [];
        }

        // The override exists for deterministic tests; never mix real files
        // into a run that was pointed at a fake database.
        if (tasks.length === 0 && !this._getOverridePath()) {
            try {
                tasks = this._scanFallback();
            } catch (_e) {
                tasks = [];
            }
        }

        try {
            this._applyTasks(tasks);
        } catch (e) {
            logError(e, 'Rin Shade: downloads update failed');
        }
    }

    // ---- fallback folder scan ----------------------------------------

    _scanFallback() {
        const tasks = [];
        const seen = new Set();
        const home = GLib.get_home_dir();
        this._scanDirectory(GLib.build_filenamev([home, '下載']), tasks, seen);
        this._scanDirectory(GLib.build_filenamev([home, 'Downloads']), tasks, seen);
        tasks.sort((a, b) => {
            if (a.name === b.name)
                return 0;
            return a.name < b.name ? -1 : 1;
        });
        return tasks;
    }

    _scanDirectory(dirPath, tasks, seen) {
        let enumerator = null;
        try {
            const dir = Gio.File.new_for_path(dirPath);
            if (!dir.query_exists(null))
                return;

            enumerator = dir.enumerate_children(
                'standard::name,standard::type,standard::size',
                Gio.FileQueryInfoFlags.NONE, null);

            let entries = 0;
            for (;;) {
                const info = enumerator.next_file(null);
                if (!info)
                    break;
                entries++;
                if (entries > MAX_FALLBACK_ENTRIES)
                    break;

                if (info.get_file_type() !== Gio.FileType.REGULAR)
                    continue;

                const fileName = info.get_name();
                if (!isTempDownloadName(fileName))
                    continue;

                const path = GLib.build_filenamev([dirPath, fileName]);
                if (seen.has(path))
                    continue;
                seen.add(path);

                const bytes = Math.max(0, toNumber(info.get_size(), 0));
                const sizeText = `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
                tasks.push({
                    key: `file:${path}`,
                    source: FALLBACK_SOURCE,
                    name: fileName,
                    ratio: 0,
                    indeterminate: true,
                    percentText: `下载中 · ${sizeText}`,
                });
            }
        } catch (_e) {
            // Missing, unreadable, or disappearing folders are not errors.
        } finally {
            if (enumerator) {
                try {
                    enumerator.close(null);
                } catch (_e) {}
            }
        }
    }

    _log(message) {
        try {
            this._app?._log?.(message);
        } catch (_e) {
            // Logging must never take down the card.
        }
    }
}

function browserSources() {
    const home = GLib.get_home_dir();
    return [
        {
            browser: 'Edge',
            path: GLib.build_filenamev(
                [home, '.config', 'microsoft-edge', 'Default', 'History']),
        },
        {
            browser: 'Edge',
            path: GLib.build_filenamev(
                [home, '.config', 'microsoft-edge', 'Profile 1', 'History']),
        },
        {
            browser: 'Chrome',
            path: GLib.build_filenamev(
                [home, '.config', 'google-chrome', 'Default', 'History']),
        },
        {
            browser: 'Chromium',
            path: GLib.build_filenamev(
                [home, '.config', 'chromium', 'Default', 'History']),
        },
    ];
}

function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
}

function toNumber(value, fallback = 0) {
    if (typeof value === 'bigint') {
        const number = Number(value);
        return Number.isFinite(number) ? number : fallback;
    }
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
}

function basename(path) {
    const text = String(path ?? '').replace(/\\/g, '/');
    const trimmed = text.replace(/\/+$/, '');
    if (!trimmed)
        return '';
    const slash = trimmed.lastIndexOf('/');
    return (slash >= 0 ? trimmed.slice(slash + 1) : trimmed).trim();
}

function hostFromUrl(value) {
    if (typeof value !== 'string')
        return '';
    const text = value.trim();
    if (!text)
        return '';

    try {
        const uri = GLib.Uri.parse(text, GLib.UriFlags.NONE);
        const host = uri.get_host();
        if (host)
            return String(host).toLowerCase();
    } catch (_e) {
        // Fall through to the small parser below.
    }

    const match = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)/i.exec(text);
    if (!match)
        return '';
    let authority = match[1];
    const at = authority.lastIndexOf('@');
    if (at >= 0)
        authority = authority.slice(at + 1);
    authority = authority.replace(/:\d+$/, '');
    return authority ? authority.toLowerCase() : '';
}

function isTempDownloadName(name) {
    if (typeof name !== 'string' || name.length === 0)
        return false;
    const lower = name.toLowerCase();
    for (const suffix of TEMP_SUFFIXES) {
        if (lower.length > suffix.length && lower.endsWith(suffix))
            return true;
    }
    return false;
}

function glassStyle(opacity) {
    const start = formatAlpha(0.07 * opacity);
    const end = formatAlpha(0.025 * opacity);
    return 'background-gradient-direction: vertical; ' +
        `background-gradient-start: rgba(255,255,255,${start}); ` +
        `background-gradient-end: rgba(255,255,255,${end});`;
}

function formatAlpha(value) {
    const fixed = (Math.round(value * 100000) / 100000).toFixed(5);
    return fixed.replace(/0+$/, '').replace(/\.$/, '');
}
