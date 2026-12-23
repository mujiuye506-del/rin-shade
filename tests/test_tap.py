"""Replay MT frames in memory, without reading or injecting any hardware events."""
from pathlib import Path
import runpy
import unittest

from evdev import ecodes as e

FourFinger = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'extension/src/tap.py'))['FourFinger']


def replay(count=4, duration=65, movement=0, stagger=4):
    detector = FourFinger(10, 10)
    result = []

    def frame(t):
        phase = detector.feed(e.EV_SYN, e.SYN_REPORT, 0, t)
        if phase:
            result.append(phase)

    def abs_event(code, value, t):
        detector.feed(e.EV_ABS, code, value, t)

    for i in range(count):
        t = i * stagger
        abs_event(e.ABS_MT_SLOT, i, t)
        abs_event(e.ABS_MT_TRACKING_ID, 42 + i, t)
        abs_event(e.ABS_MT_POSITION_X, 100 + i * 100, t)
        abs_event(e.ABS_MT_POSITION_Y, 200, t)
        frame(t)
    abs_event(e.ABS_MT_POSITION_Y, 200 + movement, duration - 1)
    frame(duration - 1)
    for i in range(count):
        abs_event(e.ABS_MT_SLOT, i, duration)
        abs_event(e.ABS_MT_TRACKING_ID, -1, duration)
        frame(duration)
    return result


class TapTest(unittest.TestCase):
    def test_quick_and_normal(self):
        for length in (40, 70, 125, 220, 350):
            self.assertEqual(replay(duration=length, movement=10), ['begin', 'end'])

    def test_other_fingers(self):
        for count in (1, 2, 3, 5):
            self.assertNotIn('end', replay(count=count))

    def test_cancel(self):
        for params in [dict(movement=40), dict(duration=600),
                       dict(duration=200, stagger=52), dict(duration=18)]:
            self.assertNotIn('end', replay(**params))


if __name__ == '__main__':
    unittest.main()
