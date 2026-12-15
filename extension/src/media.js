// MPRIS media card for the lock-screen shade.
//
// The card is a horizontal strip: album art, track text with a thin
// progress bar, and a controls row. It owns its MPRIS source and its
// refresh timer, and it never lets a vanishing player break the shell.

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GdkPixbuf from 'gi://GdkPixbuf';
import GObject from 'gi://GObject';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {MprisSource} from 'resource:///org/gnome/shell/ui/mpris.js';

import {CONFIG, CSS} from './config.js';
import {makeBox, glassStyle} from './layout.js';

const ART_SIZE = 72;
const ART_ICON_SIZE = 30;
const ART_MAX_BYTES = 16 * 1024 * 1024;
const POLL_TIMEOUT_MS = 800;
const DEFAULT_REFRESH_MS = 1000;
const MPRIS_PATH = '/org/mpris/MediaPlayer2';
const MPRIS_PLAYER_IFACE = 'org.mpris.MediaPlayer2.Player';
const PROPERTIES_IFACE = 'org.freedesktop.DBus.Properties';
const PLAYING = 'Playing';

// Extra class for the album-art frame; the parent stylesheet provides the
// fixed 72x72 size, rounded corners and the fallback background.
const ART_STYLE_CLASS = 'rin-media-art';

// Pango.EllipsizeMode.END. Kept numeric so this module only needs the
// gi namespaces that the shell already exposes to extensions.
const ELLIPSIZE_END = 3;

export class MediaCard {
    constructor(app) {
        this._app = app;
        this._ready = false;
        this._enabled = false;
        this._source = null;
        this._sourceSignalIds = [];
        this._playerSignalIds = new Map();
        this._activePlayer = null;
        this._playerAlive = false;
        this._timerId = 0;
        this._pollToken = 0;
        this._artUrl = null;
        this._lengthUs = 0;
        this._positionUs = 0;
        this._positionMonoUs = 0;
        this._lastStatus = '';
        this._lastTitle = '';
        this._lastArtist = '';

        try {
            this._actor = this._buildActor();
            // Shell shutdown can destroy the stage before extension disable().
            // Stop MPRIS callbacks before they can touch disposed children.
            this._actor.connect('destroy', () => {
                this._ready = false;
                this._actor = null;
                if (this._enabled)
                    this.disable();
            });
            this._ready = true;
        } catch (e) {
            logError(e, 'Rin Shade: failed to build the media card');
            this._actor = new St.Widget({visible: false});
        }
    }

    get actor() {
        return this._actor;
    }

    bindSummary(button) {
        if (!this._ready)
            return;
        const sync = GObject.BindingFlags.SYNC_CREATE;
        this._actor.bind_property('visible', button, 'visible', sync);
        this._playIcon.bind_property('icon-name', button.child, 'icon-name', sync);
        for (const prop of ['reactive', 'opacity', 'accessible-name'])
            this._playButton.bind_property(prop, button, prop, sync);
        button.connect('clicked', () => this._activatePlayPause());
    }

    setGlassOpacity(value) {
        this._glassOpacity = Math.min(1, Math.max(0, Number(value)));
        if (!this._actor)
            return;
        this._actor.set_style(glassStyle(this._glassOpacity, this._tint));
    }

    enable() {
        if (this._enabled)
            return;
        this._enabled = true;

        if (!this._ready) {
            this._log('media: card is not constructed, skipping enable');
            return;
        }

        this._startSource();
        this._startTimer();

        try {
            this._refreshActivePlayer();
        } catch (e) {
            logError(e, 'Rin Shade: media initial refresh failed');
        }
    }

    disable() {
        const wasEnabled = this._enabled;
        this._enabled = false;
        this._pollToken++;

        if (this._timerId) {
            try {
                GLib.source_remove(this._timerId);
            } catch (_e) {
                // already removed
            }
            this._timerId = 0;
        }

        this._stopSource();
        this._unwatchAllPlayers();

        this._activePlayer = null;
        this._playerAlive = false;
        this._artUrl = null;
        this._lengthUs = 0;
        this._positionUs = 0;
        this._positionMonoUs = 0;
        this._lastStatus = '';
        this._lastTitle = '';
        this._lastArtist = '';

        if (this._ready) {
            this._clearArt();
            try {
                this._titleLabel.text = '';
                this._artistLabel.text = '';
            } catch (_e) {}
            try {
                this._progressFill.set_size(0, 0);
                this._progressFill.hide();
            } catch (_e) {}
            try {
                this._actor?.hide();
            } catch (_e) {}
        }

        if (wasEnabled)
            this._log('media: card disabled');
    }

    destroy() {
        this.disable();
        this._ready = false;
        try {
            this._actor?.destroy();
        } catch (_e) {}
        this._actor = null;
    }

    // ---- actor construction ------------------------------------------

    _buildActor() {
        const card = makeBox({
            style_class: CSS.mediaCard,
            orientation: Clutter.Orientation.HORIZONTAL,
            spacing: 12,
            visible: false,
            reactive: true,
            x_expand: true,
        });

        this._artFrame = new St.Widget({
            style_class: ART_STYLE_CLASS,
            x_align: Clutter.ActorAlign.START,
            y_align: Clutter.ActorAlign.CENTER,
            clip_to_allocation: true,
            reactive: false,
        });
        this._artFrame.set_size(ART_SIZE, ART_SIZE);

        this._artIcon = new St.Icon({
            icon_name: 'audio-x-generic-symbolic',
            icon_size: ART_ICON_SIZE,
        });
        this._artIcon.set_position(
            Math.round((ART_SIZE - ART_ICON_SIZE) / 2),
            Math.round((ART_SIZE - ART_ICON_SIZE) / 2));
        this._artFrame.add_child(this._artIcon);
        card.add_child(this._artFrame);

        this._textBox = makeBox({
            orientation: Clutter.Orientation.VERTICAL,
            spacing: 3,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._titleLabel = new St.Label({
            text: '',
            style_class: CSS.mediaTitle,
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
        });
        this._titleLabel.clutter_text.ellipsize = ELLIPSIZE_END;
        this._titleLabel.clutter_text.single_line_mode = true;

        this._artistLabel = new St.Label({
            text: '',
            style_class: CSS.mediaArtist,
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
        });
        this._artistLabel.clutter_text.ellipsize = ELLIPSIZE_END;
        this._artistLabel.clutter_text.single_line_mode = true;

        this._progressTrack = new St.Widget({
            style_class: CSS.mediaProgress,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            clip_to_allocation: true,
            reactive: false,
        });

        this._progressFill = new St.Widget({
            style_class: CSS.mediaFill,
            visible: false,
            reactive: false,
        });
        this._progressTrack.add_child(this._progressFill);
        // Geometry becomes known only after the shade lays the card out;
        // refresh the fill immediately instead of waiting for the next tick.
        this._progressTrack.connect('notify::width',
            () => this._updateProgress());
        this._progressTrack.connect('notify::height',
            () => this._updateProgress());

        this._textBox.add_child(this._titleLabel);
        this._textBox.add_child(this._artistLabel);
        this._textBox.add_child(this._progressTrack);
        card.add_child(this._textBox);

        this._controls = makeBox({
            style_class: CSS.mediaButtons,
            orientation: Clutter.Orientation.HORIZONTAL,
            spacing: 2,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.CENTER,
        });

        const previous = this._makeButton(
            'media-skip-backward-symbolic', '上一首',
            () => this._activatePrevious());
        const play = this._makeButton(
            'media-playback-start-symbolic', '播放',
            () => this._activatePlayPause());
        const next = this._makeButton(
            'media-skip-forward-symbolic', '下一首',
            () => this._activateNext());

        this._prevButton = previous.button;
        this._playButton = play.button;
        this._playButton.add_style_class_name('rin-media-play');
        this._playIcon = play.icon;
        this._nextButton = next.button;

        this._controls.add_child(this._prevButton);
        this._controls.add_child(this._playButton);
        this._controls.add_child(this._nextButton);
        card.add_child(this._controls);

        return card;
    }

    _makeButton(iconName, accessibleName, handler) {
        const icon = new St.Icon({
            icon_name: iconName,
            icon_size: 16,
        });

        const button = new St.Button({
            style_class: CSS.mediaButton,
            can_focus: true,
            reactive: true,
            track_hover: true,
            x_align: Clutter.ActorAlign.CENTER,
        });
        button.set_child(icon);
        button.accessible_name = accessibleName;
        button.connect('clicked', () => {
            try {
                handler();
            } catch (e) {
                logError(e, 'Rin Shade: media button handler failed');
            }
        });

        return {button, icon};
    }

    // ---- MPRIS source and player tracking ---------------------------

    _startSource() {
        try {
            const source = new MprisSource();
            this._source = source;
            this._sourceSignalIds.push([source, source.connect('player-added',
                (_source, player) => this._onPlayerAdded(player))]);
            this._sourceSignalIds.push([source, source.connect('player-removed',
                (_source, player) => this._onPlayerRemoved(player))]);
            this._log('media: MPRIS source started');
        } catch (e) {
            this._source = null;
            this._log(`media: MPRIS unavailable: ${e.message ?? e}`);
        }
    }

    _stopSource() {
        for (const [source, id] of this._sourceSignalIds) {
            try {
                source.disconnect(id);
            } catch (_e) {
                // source already gone
            }
        }
        this._sourceSignalIds = [];

        if (this._source) {
            try {
                if (typeof this._source.destroy === 'function')
                    this._source.destroy();
            } catch (_e) {}
            this._source = null;
        }
    }

    _watchPlayer(player) {
        if (this._playerSignalIds.has(player))
            return;

        const ids = [];
        // MprisPlayer emits 'changed' from _updateState() whenever the
        // remote player proxy reports new properties (mpris.js:123-127,
        // 181-185). That covers PlaybackStatus and Metadata. can-play is
        // the only property with a notify signal.
        try {
            ids.push(player.connect('changed',
                () => this._onPlayerChanged(player)));
        } catch (_e) {}
        try {
            ids.push(player.connect('notify::can-play',
                () => this._onPlayerChanged(player)));
        } catch (_e) {}

        this._playerSignalIds.set(player, ids);
    }

    _unwatchPlayer(player) {
        const ids = this._playerSignalIds.get(player);
        if (!ids)
            return;
        for (const id of ids) {
            try {
                player.disconnect(id);
            } catch (_e) {}
        }
        this._playerSignalIds.delete(player);
    }

    _unwatchAllPlayers() {
        for (const [player, ids] of this._playerSignalIds) {
            for (const id of ids) {
                try {
                    player.disconnect(id);
                } catch (_e) {}
            }
        }
        this._playerSignalIds.clear();
    }

    _onPlayerAdded(player) {
        if (!this._enabled || !this._ready || !player)
            return;
        try {
            this._watchPlayer(player);
            this._refreshActivePlayer();
        } catch (e) {
            logError(e, 'Rin Shade: media player-added handler failed');
        }
    }

    _onPlayerRemoved(player) {
        if (!this._enabled || !this._ready)
            return;
        try {
            this._unwatchPlayer(player);
            if (this._activePlayer === player) {
                this._activePlayer = null;
                this._playerAlive = false;
            }
            this._refreshActivePlayer();
        } catch (e) {
            logError(e, 'Rin Shade: media player-removed handler failed');
        }
    }

    _onPlayerChanged(player) {
        if (!this._enabled || !this._ready)
            return;
        try {
            if (player === this._activePlayer)
                this._syncFromPlayer(player);
            this._refreshActivePlayer();
        } catch (e) {
            logError(e, 'Rin Shade: media player-changed handler failed');
        }
    }

    _getPlayers() {
        try {
            if (!this._source)
                return [];
            const players = this._source.players;
            return Array.isArray(players) ? players.filter(p => !!p) : [];
        } catch (_e) {
            return [];
        }
    }

    _readStatus(player) {
        try {
            const status = player.status;
            return typeof status === 'string' ? status : '';
        } catch (_e) {
            // The remote proxy was closed; this player is no longer alive.
            return null;
        }
    }

    _pickActivePlayer(players) {
        const usable = [];
        for (const player of players) {
            if (this._readStatus(player) !== null)
                usable.push(player);
        }

        if (usable.length === 0)
            return null;

        const active = this._activePlayer;
        if (active && usable.includes(active)) {
            if (this._readStatus(active) === PLAYING)
                return active;
            for (const player of usable) {
                if (this._readStatus(player) === PLAYING)
                    return player;
            }
            return active;
        }

        for (const player of usable) {
            if (this._readStatus(player) === PLAYING)
                return player;
        }
        return usable[0];
    }

    _refreshActivePlayer() {
        if (!this._enabled || !this._ready)
            return;

        const players = this._getPlayers();
        const next = this._pickActivePlayer(players);

        if (!next) {
            if (this._activePlayer) {
                this._setActivePlayer(null);
            } else {
                this._playerAlive = false;
                try {
                    this._actor.hide();
                } catch (_e) {}
            }
            return;
        }

        if (next !== this._activePlayer) {
            this._setActivePlayer(next);
            return;
        }

        this._syncFromPlayer(next);
    }

    _setActivePlayer(player) {
        if (!this._ready)
            return;

        this._activePlayer = player;
        this._playerAlive = !!player;
        this._pollToken++;
        this._artUrl = null;
        this._lengthUs = 0;
        this._positionUs = 0;
        this._positionMonoUs = GLib.get_monotonic_time();
        this._lastStatus = '';
        this._lastTitle = '';
        this._lastArtist = '';
        this._clearArt();

        if (!player) {
            try {
                this._actor.hide();
            } catch (_e) {}
            return;
        }

        try {
            this._actor.show();
        } catch (_e) {}

        this._syncFromPlayer(player);
        this._pollPosition();
    }

    _syncFromPlayer(player) {
        if (!this._ready || !this._enabled || !player ||
            player !== this._activePlayer)
            return;

        let status;
        try {
            status = player.status;
        } catch (_e) {
            this._playerAlive = false;
            return;
        }
        this._playerAlive = true;

        const title = this._readString(player, 'trackTitle') || '未知曲目';
        const artist = this._readArtists(player) || '未知艺术家';
        const artUrl = this._readString(player, 'trackCoverUrl');

        const titleChanged = title !== this._lastTitle;
        const artistChanged = artist !== this._lastArtist;
        const artChanged = artUrl !== this._artUrl;
        const trackChanged = titleChanged || artistChanged || artChanged;

        if (titleChanged) {
            this._lastTitle = title;
            try {
                this._titleLabel.text = title;
            } catch (_e) {}
        }

        if (artistChanged) {
            this._lastArtist = artist;
            try {
                this._artistLabel.text = artist;
            } catch (_e) {}
        }

        if (artChanged) {
            this._artUrl = artUrl;
            this._loadArt(artUrl);
        }

        if (trackChanged) {
            this._positionUs = 0;
            this._lengthUs = 0;
            this._positionMonoUs = GLib.get_monotonic_time();
        }

        this._updateStatus(status);
        this._updateButtons(player);
        this._updateProgress();
    }

    _readString(player, property) {
        try {
            const value = player[property];
            return typeof value === 'string' ? value : '';
        } catch (_e) {
            return '';
        }
    }

    _readArtists(player) {
        try {
            const artists = player.trackArtists;
            if (!Array.isArray(artists))
                return '';
            const names = artists.filter(
                name => typeof name === 'string' && name.trim() !== '');
            return names.join(' / ');
        } catch (_e) {
            return '';
        }
    }

    _readBool(player, property) {
        try {
            return !!player[property];
        } catch (_e) {
            return false;
        }
    }

    // ---- transport controls -----------------------------------------

    _activatePlayPause() {
        const player = this._activePlayer;
        if (!this._canUsePlayer(player) || !this._readBool(player, 'canPlay'))
            return;
        try {
            player.playPause();
        } catch (e) {
            this._handleControlFailure(player, e);
        }
    }

    _activateNext() {
        const player = this._activePlayer;
        if (!this._canUsePlayer(player) || !this._readBool(player, 'canGoNext'))
            return;
        try {
            player.next();
        } catch (e) {
            this._handleControlFailure(player, e);
        }
    }

    _activatePrevious() {
        const player = this._activePlayer;
        if (!this._canUsePlayer(player) ||
            !this._readBool(player, 'canGoPrevious'))
            return;
        try {
            player.previous();
        } catch (e) {
            this._handleControlFailure(player, e);
        }
    }

    _canUsePlayer(player) {
        return !!player && this._enabled && this._ready &&
            this._playerAlive && player === this._activePlayer;
    }

    _handleControlFailure(player, error) {
        logError(error, 'Rin Shade: media control failed');
        this._playerAlive = false;
        if (player === this._activePlayer) {
            this._activePlayer = null;
            try {
                this._refreshActivePlayer();
            } catch (e) {
                logError(e, 'Rin Shade: media recovery failed');
            }
        }
    }

    _updateButtons(player) {
        if (!this._ready)
            return;
        this._setButtonEnabled(this._prevButton,
            this._readBool(player, 'canGoPrevious'));
        this._setButtonEnabled(this._nextButton,
            this._readBool(player, 'canGoNext'));
        this._setButtonEnabled(this._playButton,
            this._readBool(player, 'canPlay'));
    }

    _setButtonEnabled(button, enabled) {
        try {
            button.reactive = !!enabled;
            button.opacity = enabled ? 255 : 90;
        } catch (_e) {}
    }

    // ---- state/display updates --------------------------------------

    _updateStatus(status) {
        if (typeof status !== 'string')
            status = '';
        if (status === this._lastStatus)
            return;

        if (this._lastStatus === PLAYING)
            this._positionUs = this._displayPosition();

        this._positionMonoUs = GLib.get_monotonic_time();
        this._lastStatus = status;

        const playing = status === PLAYING;
        try {
            this._playIcon.icon_name = playing
                ? 'media-playback-pause-symbolic'
                : 'media-playback-start-symbolic';
            this._playButton.accessible_name = playing ? '暂停' : '播放';
        } catch (_e) {}
    }

    _displayPosition() {
        let position = this._positionUs;
        if (this._lastStatus === PLAYING && this._positionMonoUs > 0) {
            const elapsed = GLib.get_monotonic_time() - this._positionMonoUs;
            if (elapsed > 0)
                position += elapsed;
        }
        if (this._lengthUs > 0)
            position = Math.min(position, this._lengthUs);
        return Math.max(0, position);
    }

    _updateProgress() {
        if (!this._ready)
            return;

        let width = 0;
        let height = 0;
        try {
            width = this._progressTrack.width;
            height = this._progressTrack.height;
        } catch (_e) {
            return;
        }

        let ratio = 0;
        if (this._lengthUs > 0)
            ratio = clamp(this._displayPosition() / this._lengthUs, 0, 1);

        const fillWidth = Math.round(width * ratio);
        try {
            if (this._progressFill.width !== fillWidth ||
                this._progressFill.height !== height)
                this._progressFill.set_size(fillWidth, height);
            this._progressFill.visible =
                width > 0 && height > 0 && this._lengthUs > 0;
        } catch (_e) {}
    }

    // ---- progress polling -------------------------------------------

    _getBusName(player) {
        // MprisPlayer has no public bus-name getter in GNOME Shell 50
        // (mpris.js:31-45 stores it as _busName). Prefer that field, then
        // fall back to the unique name of the player proxy. If neither is
        // available we keep the progress bar static instead of guessing.
        try {
            const name = player._busName;
            if (typeof name === 'string' && name.length > 0)
                return name;
        } catch (_e) {}

        try {
            const unique = player._playerProxy?.g_name_owner;
            if (typeof unique === 'string' && unique.startsWith(':'))
                return unique;
        } catch (_e) {}

        return '';
    }

    _pollPosition() {
        if (!this._ready || !this._enabled || !this._activePlayer ||
            !this._playerAlive)
            return;

        const player = this._activePlayer;
        const busName = this._getBusName(player);
        if (!busName)
            return;

        const token = ++this._pollToken;
        try {
            Gio.DBus.session.call(
                busName,
                MPRIS_PATH,
                PROPERTIES_IFACE,
                'GetAll',
                new GLib.Variant('(s)', [MPRIS_PLAYER_IFACE]),
                new GLib.VariantType('(a{sv})'),
                Gio.DBusCallFlags.NONE,
                POLL_TIMEOUT_MS,
                null,
                (connection, result) => {
                    if (!this._enabled || !this._ready ||
                        token !== this._pollToken ||
                        player !== this._activePlayer)
                        return;

                    let reply = null;
                    try {
                        reply = connection.call_finish(result);
                    } catch (_e) {
                        // The player vanished between ticks; the next
                        // MPRIS event or tick selects a new player.
                        return;
                    }
                    this._applyPositionReply(reply);
                });
        } catch (e) {
            this._log(`media: position poll failed: ${e.message ?? e}`);
        }
    }

    _applyPositionReply(reply) {
        let props = null;
        try {
            const unpacked = reply.deepUnpack();
            props = Array.isArray(unpacked) ? unpacked[0] : unpacked;
        } catch (_e) {
            return;
        }
        if (!props)
            return;

        const position = toNumber(readValue(props, 'Position'));
        if (Number.isFinite(position) && position >= 0) {
            this._positionUs = position;
            this._positionMonoUs = GLib.get_monotonic_time();
        }

        const metadata = readValue(props, 'Metadata');
        const length = toNumber(readValue(metadata, 'mpris:length'));
        if (Number.isFinite(length) && length > 0)
            this._lengthUs = length;

        const status = readValue(props, 'PlaybackStatus');
        if (typeof status === 'string')
            this._updateStatus(status);

        this._updateProgress();
    }

    // ---- album art ---------------------------------------------------

    _loadArt(url) {
        this._clearArt();

        if (typeof url !== 'string' || !url.startsWith('file://'))
            return;

        let pixbuf = null;
        try {
            const file = Gio.File.new_for_uri(url);
            const info = file.query_info(
                'standard::type,standard::size',
                Gio.FileQueryInfoFlags.NONE, null);
            if (info.get_file_type() !== Gio.FileType.REGULAR)
                return;
            if (Number(info.get_size()) > ART_MAX_BYTES) {
                this._log('media: album art file is too large');
                return;
            }

            const path = file.get_path();
            if (!path)
                return;

            pixbuf = GdkPixbuf.Pixbuf.new_from_file_at_scale(
                path, ART_SIZE, ART_SIZE, true);
        } catch (e) {
            this._log(`media: album art unavailable: ${e.message ?? e}`);
            return;
        }

        if (!pixbuf)
            return;

        try {
            const width = pixbuf.get_width();
            const height = pixbuf.get_height();
            if (width <= 0 || height <= 0 || width > ART_SIZE ||
                height > ART_SIZE)
                return;

            const coglContext =
                global.stage.context.get_backend().get_cogl_context();
            const content =
                St.ImageContent.new_with_preferred_size(width, height);
            content.set_bytes(
                coglContext,
                pixbuf.read_pixel_bytes(),
                pixbuf.get_has_alpha() ? Cogl.PixelFormat.RGBA_8888 : Cogl.PixelFormat.RGB_888,
                width,
                height,
                pixbuf.get_rowstride());

            this._artFrame.set_content(content);
            this._artFrame.set_content_gravity(
                Clutter.ContentGravity.RESIZE_FILL);
            this._artIcon.hide();
            this._tint = coverTint(pixbuf);
            this.setGlassOpacity(this._glassOpacity);
        } catch (e) {
            this._log(`media: album art decode failed: ${e.message ?? e}`);
            this._clearArt();
        }
    }

    _clearArt() {
        if (!this._ready)
            return;
        try {
            this._artFrame.set_content(null);
            if (this._tint) {
                this._tint = null;
                this.setGlassOpacity(this._glassOpacity);
            }
        } catch (_e) {}
        try {
            this._artIcon.show();
        } catch (_e) {}
    }

    // ---- timer -------------------------------------------------------

    _startTimer() {
        if (this._timerId)
            return;

        const configured = Number(CONFIG.MEDIA_POSITION_REFRESH_MS);
        const interval =
            Number.isFinite(configured) && configured >= 100
                ? configured
                : DEFAULT_REFRESH_MS;

        this._timerId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, interval, () => this._onTick());
    }

    _onTick() {
        if (!this._enabled)
            return GLib.SOURCE_REMOVE;

        try {
            this._refreshActivePlayer();
            if (this._activePlayer && this._playerAlive) {
                this._updateProgress();
                this._pollPosition();
            }
        } catch (e) {
            logError(e, 'Rin Shade: media refresh tick failed');
        }

        return GLib.SOURCE_CONTINUE;
    }

    _log(message) {
        try {
            this._app?._log?.(message);
        } catch (_e) {
            // Logging must never take down the card.
        }
    }
}

function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
}

function toNumber(value) {
    if (typeof value === 'bigint')
        return Number(value);
    const number = Number(value);
    return Number.isFinite(number) ? number : NaN;
}

function variantToJs(value) {
    if (!(value instanceof GLib.Variant))
        return value;
    try {
        if (value.get_type_string() === 'v') {
            const inner = value.get_variant();
            return inner ? variantToJs(inner) : undefined;
        }
        return value.deepUnpack();
    } catch (_e) {
        return undefined;
    }
}

function readValue(dictionary, key) {
    if (!dictionary)
        return undefined;
    try {
        if (dictionary instanceof GLib.Variant)
            return variantToJs(dictionary.lookup_value(key, null));
        if (typeof dictionary === 'object')
            return variantToJs(dictionary[key]);
    } catch (_e) {
        // Not a dictionary, or the key is missing.
    }
    return undefined;
}

// Pick the most prominent saturated hue from the existing local thumbnail.
function coverTint(pixbuf) {
    const bins = new Map();
    const pixels = pixbuf.get_pixels();
    const channels = pixbuf.get_n_channels();
    const stride = pixbuf.get_rowstride();
    for (let y = 0; y < pixbuf.get_height(); y += 2) {
        for (let x = 0; x < pixbuf.get_width(); x += 2) {
            const i = y * stride + x * channels;
            if (channels === 4 && pixels[i + 3] < 128)
                continue;
            const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
            const saturation = Math.max(r, g, b) - Math.min(r, g, b);
            if (saturation < 26)
                continue;
            const key = (r >> 6) * 16 + (g >> 6) * 4 + (b >> 6);
            const bin = bins.get(key) ?? {score: 0, count: 0, rgb: [0, 0, 0]};
            bin.score += saturation;
            bin.count++;
            bin.rgb[0] += r;
            bin.rgb[1] += g;
            bin.rgb[2] += b;
            bins.set(key, bin);
        }
    }
    const best = [...bins.values()].sort((a, b) => b.score - a.score)[0];
    return best ? best.rgb.map(c => c / best.count) : null;
}
