// One-time wallpaper decode + blur, uploaded as a St.ImageContent texture.

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

const TARGET_WIDTH = 800;
const TARGET_HEIGHT = 500;
const BLUR_RADIUS = 6;
const BLUR_PASSES = 2;

export class Wallpaper {
    constructor(actor, onLoaded = null) {
        this._actor = actor;
        this._pixbuf = null;
        this._onLoaded = onLoaded;
        this._destroyed = false;
        this._generation = 0;

        this._bgSettings = new Gio.Settings({
            schema_id: 'org.gnome.desktop.background',
        });
        this._screenSettings = new Gio.Settings({
            schema_id: 'org.gnome.desktop.screensaver',
        });

        this._settingsIds = [];
        this._settingsIds.push([this._screenSettings,
            this._screenSettings.connect('changed::picture-uri',
                () => this._scheduleReload())]);
        this._settingsIds.push([this._bgSettings,
            this._bgSettings.connect('changed::picture-uri',
                () => this._scheduleReload())]);
        this._settingsIds.push([this._bgSettings,
            this._bgSettings.connect('changed::picture-uri-dark',
                () => this._scheduleReload())]);

        this._reloadId = 0;
        this.load();
    }

    load() {
        if (this._destroyed || !this._actor)
            return;
        const generation = ++this._generation;
        try {
            const path = this._resolvePath();
            if (!path)
                return;
            const [format, srcWidth, srcHeight] =
                GdkPixbuf.Pixbuf.get_file_info(path);
            if (!format || !srcWidth || !srcHeight)
                return;

            const scale = Math.max(
                TARGET_WIDTH / srcWidth,
                TARGET_HEIGHT / srcHeight);
            const scaledWidth = Math.max(TARGET_WIDTH,
                Math.round(srcWidth * scale));
            const scaledHeight = Math.max(TARGET_HEIGHT,
                Math.round(srcHeight * scale));

            const scaled = GdkPixbuf.Pixbuf.new_from_file_at_scale(
                path, scaledWidth, scaledHeight, true);
            const x = Math.floor((scaledWidth - TARGET_WIDTH) / 2);
            const y = Math.floor((scaledHeight - TARGET_HEIGHT) / 2);
            const cropped = scaled.new_subpixbuf(
                x, y, TARGET_WIDTH, TARGET_HEIGHT);

            const rgba = extractRgba(cropped);
            boxBlur(rgba, TARGET_WIDTH, TARGET_HEIGHT,
                BLUR_RADIUS, BLUR_PASSES);

            if (generation !== this._generation || this._destroyed)
                return;

            try {
                this._pixbuf = GdkPixbuf.Pixbuf.new_from_bytes(
                    GLib.Bytes.new(rgba),
                    GdkPixbuf.Colorspace.RGB, true, 8,
                    TARGET_WIDTH, TARGET_HEIGHT, TARGET_WIDTH * 4);
                log(`Rin Shade: wallpaper loaded from ${path}`);
                this._onLoaded?.();
            } catch (e) {
                logError(e, 'Rin Shade: wallpaper pixbuf creation failed');
            }

            const coglContext = global.stage.context
                .get_backend()
                .get_cogl_context();
            const bytes = GLib.Bytes.new(rgba);
            const content = St.ImageContent.new_with_preferred_size(
                TARGET_WIDTH, TARGET_HEIGHT);
            content.set_bytes(
                coglContext,
                bytes,
                Cogl.PixelFormat.RGBA_8888,
                TARGET_WIDTH,
                TARGET_HEIGHT,
                TARGET_WIDTH * 4);

            this._actor.set_content(content);
            this._actor.set_content_gravity(Clutter.ContentGravity.RESIZE_FILL);
        } catch (e) {
            logError(e, 'Rin Shade: could not load wallpaper');
        }
    }

    getBlurredPixbuf() {
        return this._pixbuf;
    }

    _resolvePath() {
        const uris = [
            this._screenSettings.get_string('picture-uri'),
            this._bgSettings.get_string('picture-uri-dark'),
            this._bgSettings.get_string('picture-uri'),
        ];

        for (const uri of uris) {
            if (!uri)
                continue;
            try {
                const file = Gio.File.new_for_uri(uri);
                const path = file.get_path();
                if (path)
                    return path;
            } catch (_e) {
                // try the next candidate
            }
        }
        return null;
    }

    _scheduleReload() {
        if (this._destroyed)
            return;
        if (this._reloadId) {
            GLib.source_remove(this._reloadId);
            this._reloadId = 0;
        }
        this._reloadId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, 300, () => {
                this._reloadId = 0;
                this.load();
                return GLib.SOURCE_REMOVE;
            });
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        if (this._reloadId) {
            GLib.source_remove(this._reloadId);
            this._reloadId = 0;
        }
        for (const [settings, id] of this._settingsIds) {
            try {
                settings.disconnect(id);
            } catch (_e) {}
        }
        this._settingsIds = [];
        if (this._actor) {
            try {
                this._actor.set_content(null);
            } catch (_e) {}
        }
        this._actor = null;
        this._pixbuf = null;
        this._onLoaded = null;
    }
}

function extractRgba(pixbuf) {
    const width = pixbuf.get_width();
    const height = pixbuf.get_height();
    const rowstride = pixbuf.get_rowstride();
    const channels = pixbuf.get_n_channels();
    const hasAlpha = pixbuf.get_has_alpha();
    const pixels = pixbuf.get_pixels();
    const out = new Uint8Array(width * height * 4);

    for (let y = 0; y < height; y++) {
        const srcRow = y * rowstride;
        const dstRow = y * width * 4;
        for (let x = 0; x < width; x++) {
            const src = srcRow + x * channels;
            const dst = dstRow + x * 4;
            out[dst] = pixels[src];
            out[dst + 1] = pixels[src + 1];
            out[dst + 2] = pixels[src + 2];
            out[dst + 3] = hasAlpha && channels >= 4 ? pixels[src + 3] : 255;
        }
    }
    return out;
}

function boxBlur(data, width, height, radius, passes) {
    const tmp = new Uint8Array(data.length);
    const window = radius * 2 + 1;
    for (let pass = 0; pass < passes; pass++) {
        blurHorizontal(data, tmp, width, height, radius, window);
        blurVertical(tmp, data, width, height, radius, window);
    }
    // The wallpaper is opaque; drop any alpha noise.
    for (let i = 3; i < data.length; i += 4)
        data[i] = 255;
}

function blurHorizontal(src, dst, width, height, radius, window) {
    for (let y = 0; y < height; y++) {
        const row = y * width * 4;
        for (let c = 0; c < 4; c++) {
            let sum = 0;
            for (let k = -radius; k <= radius; k++) {
                const x = Math.min(width - 1, Math.max(0, k));
                sum += src[row + x * 4 + c];
            }
            for (let x = 0; x < width; x++) {
                dst[row + x * 4 + c] = Math.round(sum / window);
                const addX = Math.min(width - 1, x + radius + 1);
                const subX = Math.max(0, x - radius);
                sum += src[row + addX * 4 + c];
                sum -= src[row + subX * 4 + c];
            }
        }
    }
}

function blurVertical(src, dst, width, height, radius, window) {
    for (let x = 0; x < width; x++) {
        const col = x * 4;
        for (let c = 0; c < 4; c++) {
            let sum = 0;
            for (let k = -radius; k <= radius; k++) {
                const y = Math.min(height - 1, Math.max(0, k));
                sum += src[(y * width) * 4 + col + c];
            }
            for (let y = 0; y < height; y++) {
                dst[(y * width) * 4 + col + c] = Math.round(sum / window);
                const addY = Math.min(height - 1, y + radius + 1);
                const subY = Math.max(0, y - radius);
                sum += src[(addY * width) * 4 + col + c];
                sum -= src[(subY * width) * 4 + col + c];
            }
        }
    }
}
