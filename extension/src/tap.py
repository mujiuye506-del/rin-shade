"""Read the designated touchpad without grabbing it. Emit only gesture phases."""
from contextlib import closing
import os
import sys

from evdev import InputDevice, ecodes as e

DEVICE = '/dev/input/by-path/platform-AMDI0010:00-event-mouse'
NAME = 'ASCF120C:00 2808:0353 Touchpad'


class FourFinger:
    def __init__(self, xres, yres):
        self.res = (xres, yres)
        self.slot = 0
        self.contacts = {}
        self.starts = {}
        self.started = None
        self.four = None
        self.invalid = False
        self.count = 0

    def feed(self, kind, code, value, ms):
        if kind == e.EV_ABS:
            if code == e.ABS_MT_SLOT:
                self.slot = value
            elif code == e.ABS_MT_TRACKING_ID:
                if value < 0:
                    self.contacts.pop(self.slot, None)
                else:
                    if self.started is None:
                        self.started = ms
                    self.count += 1
                    self.contacts[self.slot] = [None, None]
            elif self.slot in self.contacts and code in (e.ABS_MT_POSITION_X, e.ABS_MT_POSITION_Y):
                self.contacts[self.slot][int(code == e.ABS_MT_POSITION_Y)] = value
        elif kind == e.EV_SYN and code == e.SYN_DROPPED:
            cancel = self.four is not None
            self.__init__(*self.res)
            return 'cancel' if cancel else None
        elif kind == e.EV_SYN and code == e.SYN_REPORT and self.started is not None:
            return self.frame(ms)
        return None

    def frame(self, ms):
        if not self.contacts:
            valid = self.four is not None and not self.invalid and ms - self.started <= 500
            result = None
            if self.four is not None:
                result = 'end' if valid and ms - self.four >= 12 else 'cancel'
            slot = self.slot
            self.__init__(*self.res)
            self.slot = slot
            return result
        if self.count > 4 or ms - self.started > 500:
            self.invalid = True
        for slot, pos in self.contacts.items():
            if None in pos:
                continue
            start = self.starts.setdefault(slot, tuple(pos))
            if sum(((p - s) / r) ** 2 for p, s, r in zip(pos, start, self.res)) > 3.5 ** 2:
                self.invalid = True
        if self.invalid and self.four is not None:
            self.four = None
            return 'cancel'
        if (not self.invalid and self.four is None and len(self.contacts) == 4
                and ms - self.started <= 135):
            self.four = ms
            return 'begin'
        return None


def main():
    with closing(InputDevice(DEVICE, readonly=True)) as pad:
        if pad.name != NAME or (pad.info.vendor, pad.info.product) != (0x2808, 0x0353):
            return
        if e.KEY_A in pad.capabilities().get(e.EV_KEY, []):
            return
        x, y = (pad.absinfo(axis) for axis in (e.ABS_MT_POSITION_X, e.ABS_MT_POSITION_Y))
        detector = FourFinger(x.resolution or max(1, (x.max - x.min) / 148),
                              y.resolution or max(1, (y.max - y.min) / 96))
        print('ready', flush=True)
        for event in pad.read_loop():
            phase = detector.feed(event.type, event.code, event.value,
                                  event.sec * 1000 + event.usec // 1000)
            if phase:
                if not os.access(DEVICE, os.R_OK):
                    break
                print(phase, flush=True)


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError):
        sys.exit(1)
