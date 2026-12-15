// Rin Shade constants.

export const CONFIG = {
    UUID: 'rin-shade@kagura',

    // Gesture
    FINGER_COUNT: 4,
    GESTURE_DIRECTION_LOCK: 16, // unaccelerated touchpad units
    GESTURE_OPEN_TRAVEL: 300,   // units for a full 0 -> 1 reveal
    GESTURE_MIN_THRESHOLD: 0.26,
    GESTURE_CLOSE_THRESHOLD: 0.74,
    GESTURE_VELOCITY_THRESHOLD: 0.006, // progress / ms
    SNAP_MIN_MS: 140,
    SNAP_MAX_MS: 580,
    EDGE_RADIUS: 36,
    PEEK: 0.28, // logical gesture position, independent of row height
    PEEK_HOLD_MS: 110,

    // Debug / development
    // 平时保持 false：true 会为每个手势事件写一条日志，曾把 user.log 灌到 68G。
    DEBUG_LOG: false,
    DBUS_NAME: 'org.rin.Shade',
    DBUS_PATH: '/org/rin/Shade',

    // Notifications
    MAX_NOTIFICATIONS_PER_SOURCE: 2,
    MAX_NOTIFICATIONS: 5,

    // Media / controls refresh
    MEDIA_POSITION_REFRESH_MS: 1000,
    CLOCK_REFRESH_MS: 30000,
};

export const CSS = {
    shade: 'rin-shade',
    dim: 'rin-shade-dim',
    curtain: 'rin-shade-curtain',
    wallpaper: 'rin-shade-wallpaper',
    tint: 'rin-shade-tint',
    content: 'rin-lock-content',
    clockBox: 'rin-clock-box',
    clockTime: 'rin-clock-time',
    clockDate: 'rin-clock-date',
    lockGlyph: 'rin-lock-glyph',
    hint: 'rin-shade-hint',
    edgeShadow: 'rin-shade-edge-shadow',
    edgeRim: 'rin-shade-edge-rim',
    card: 'rin-notification-card',
    cardCritical: 'rin-notification-card-critical',
    cardIcon: 'rin-notification-icon',
    cardHeader: 'rin-notification-header',
    cardApp: 'rin-notification-app',
    cardTime: 'rin-notification-time',
    cardCount: 'rin-notification-count',
    cardTitle: 'rin-notification-title',
    cardBody: 'rin-notification-body',
    cardActions: 'rin-notification-actions',
    cardAction: 'rin-notification-action',
    empty: 'rin-empty-state',
    controls: 'rin-controls',
    toggle: 'rin-toggle',
    toggleActive: 'rin-toggle-active',
    sliderRow: 'rin-slider-row',
    sliderTrack: 'rin-slider-track',
    sliderFill: 'rin-slider-fill',
    sliderKnob: 'rin-slider-knob',
    sliderLabel: 'rin-slider-label',
    mediaCard: 'rin-media-card',
    mediaTitle: 'rin-media-title',
    mediaArtist: 'rin-media-artist',
    mediaButtons: 'rin-media-buttons',
    mediaButton: 'rin-media-button',
    mediaProgress: 'rin-media-progress',
    mediaFill: 'rin-media-fill',
    statusRow: 'rin-status-row',
    statusItem: 'rin-status-item',
};
