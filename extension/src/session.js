// The ledger holds application IDs and display names only. All times in ms.
export function clockText(seconds) {
    const s = Math.max(0, Math.floor(seconds));
    return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60]
        .map(n => String(n).padStart(2, '0')).join(':');
}

export function readDuration(values) {
    if (values.length !== 3 || values.some((v, i) =>
        !/^\d{1,2}$/.test(v) || Number(v) > (i ? 59 : 99)))
        return 0;
    return values.reduce((n, v) => n * 60 + Number(v), 0);
}

export class Session {
    constructor(now, duration, running) {
        this.start = this.since = now;
        this.duration = duration;
        this.pausedAt = null;
        this.breakTime = 0;
        this.foreground = null;
        this.totals = new Map();
        this.events = [];
        this.running = new Map(running);
    }

    get paused() {
        return this.pausedAt !== null;
    }

    pause(now) {
        if (this.paused)
            return;
        this.changeFocus(now, null);
        this.pausedAt = now;
    }

    resume(now, running) {
        if (!this.paused)
            return;
        this.breakTime += now - this.pausedAt;
        this.pausedAt = null;
        this.running = new Map(running);
    }

    elapsed(now) {
        const active = (this.pausedAt ?? now) - this.start - this.breakTime;
        return Math.max(0, Math.min(active, this.duration * 1000 || Infinity));
    }

    seconds(now) {
        const elapsed = Math.floor(this.elapsed(now) / 1000);
        return this.duration ? this.duration - elapsed : elapsed;
    }

    changeFocus(now, app) {
        if (this.paused)
            return;
        now = this.start + this.elapsed(now);
        if (this.foreground) {
            const [id, name] = this.foreground;
            const row = this.totals.get(id) ?? {name, ms: 0};
            row.ms += now - this.since;
            this.totals.set(id, row);
        }
        this.foreground = app;
        this.since = now;
    }

    changeApp(now, [id, name], opened) {
        if (this.paused || opened === this.running.has(id) ||
            (this.duration && this.seconds(now) === 0))
            return;
        if (opened) {
            this.running.set(id, name);
        } else {
            if (this.foreground?.[0] === id)
                this.changeFocus(now, null);
            name = this.running.get(id);
            this.running.delete(id);
        }
        this.events.push({at: this.elapsed(now), opened, name});
    }

    finish(now) {
        this.changeFocus(now, null);
        return {
            elapsed: this.elapsed(now),
            completed: !!this.duration && this.seconds(now) === 0,
            totals: [...this.totals.values()].sort((a, b) => b.ms - a.ms),
            events: this.events,
        };
    }
}
