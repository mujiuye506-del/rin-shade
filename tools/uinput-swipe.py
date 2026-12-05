#!/usr/bin/env python3
"""Create a virtual touchpad and emit a four-finger vertical swipe.

This uses /dev/uinput, which is writable by user kagura on this machine via a
udev ACL.  It never touches the real touchpad.  Use it only while testing the
Rin Shade extension in the live shell: the host compositor will receive these
events.

Examples:
    ./uinput-swipe.py --check
    ./uinput-swipe.py --direction down --distance 520
    ./uinput-swipe.py --direction up --distance 520
"""
import argparse
import subprocess
import sys
import time

from evdev import UInput, AbsInfo, ecodes as e

X_MAX = 1500
Y_MAX = 950
SLOTS = 5


def build_events():
    # python-evdev expects a list of (code, (value, min, max, fuzz, flat,
    # resolution)) tuples here; passing a code->AbsInfo dict silently leaves
    # the kernel with min == max and libinput rejects the device.
    abs_caps = [
        (e.ABS_MT_SLOT, (0, 0, SLOTS - 1, 0, 0, 0)),
        (e.ABS_MT_TRACKING_ID, (0, 0, 65535, 0, 0, 0)),
        (e.ABS_MT_POSITION_X, (X_MAX // 2, 0, X_MAX, 0, 0, 0)),
        (e.ABS_MT_POSITION_Y, (Y_MAX // 2, 0, Y_MAX, 0, 0, 0)),
        (e.ABS_X, (X_MAX // 2, 0, X_MAX, 0, 0, 0)),
        (e.ABS_Y, (Y_MAX // 2, 0, Y_MAX, 0, 0, 0)),
    ]
    keys = [
        e.BTN_LEFT,
        e.BTN_TOUCH,
        e.BTN_TOOL_FINGER,
        e.BTN_TOOL_DOUBLETAP,
        e.BTN_TOOL_TRIPLETAP,
        e.BTN_TOOL_QUADTAP,
        e.BTN_TOOL_QUINTTAP,
    ]
    return {e.EV_ABS: abs_caps, e.EV_KEY: keys}


def create_device():
    caps = build_events()
    return UInput(
        caps,
        name="RinShade Test Touchpad",
        vendor=0x2808,
        product=0x0353,
        version=0x0100,
        bustype=0x18,  # BUS_I2C
        input_props=[e.INPUT_PROP_POINTER, e.INPUT_PROP_BUTTONPAD],
    )


def devnode(ui):
    try:
        if getattr(ui, "device", None) is not None:
            return ui.device.path
    except Exception:
        pass

    time.sleep(0.4)
    try:
        text = open("/proc/bus/input/devices", encoding="utf-8",
                    errors="replace").read()
    except OSError:
        return None
    for block in text.split("\n\n"):
        if "RinShade Test Touchpad" not in block:
            continue
        import re
        match = re.search(r"H: Handlers=.*?(event\d+)", block)
        if match:
            return "/dev/input/" + match.group(1)
    return None


def check_udev(path):
    if not path:
        print("could not determine uinput devnode")
        return False
    props = subprocess.run(
        ["udevadm", "info", "-q", "property", "--name", path],
        capture_output=True, text=True, check=False).stdout
    print(f"devnode: {path}")
    for line in props.splitlines():
        if any(k in line for k in (
                "ID_INPUT", "ID_PATH", "ID_BUS", "ID_MODEL",
                "ID_INPUT_TOUCHPAD")):
            print(line)
    return "ID_INPUT_TOUCHPAD=1" in props


def open_slots(ui, fingers):
    for slot in range(fingers):
        x = X_MAX // 2 + (slot - (fingers - 1) / 2.0) * 130
        y = Y_MAX // 2
        ui.write(e.EV_ABS, e.ABS_MT_SLOT, slot)
        ui.write(e.EV_ABS, e.ABS_MT_TRACKING_ID, slot + 1)
        ui.write(e.EV_ABS, e.ABS_MT_POSITION_X, int(x))
        ui.write(e.EV_ABS, e.ABS_MT_POSITION_Y, int(y))
        ui.write(e.EV_ABS, e.ABS_X, int(x))
        ui.write(e.EV_ABS, e.ABS_Y, int(y))
    ui.write(e.EV_KEY, e.BTN_TOUCH, 1)
    # Exactly one BTN_TOOL_* bit matching the contact count; setting FINGER
    # together with QUADTAP makes libinput reject the fake finger state.
    if fingers == 4:
        ui.write(e.EV_KEY, e.BTN_TOOL_QUADTAP, 1)
    else:
        ui.write(e.EV_KEY, e.BTN_TOOL_TRIPLETAP, 1)
    ui.syn()
    return [(int(X_MAX // 2 + (slot - (fingers - 1) / 2.0) * 130), Y_MAX // 2)
            for slot in range(fingers)]


def move_slots(ui, positions, dy, fingers):
    for _ in range(1, max(1, abs(dy) // 12) + 1):
        step = 12 if dy > 0 else -12
        for slot in range(fingers):
            x, y = positions[slot]
            y = max(10, min(Y_MAX - 10, y + step))
            positions[slot] = (x, y)
            ui.write(e.EV_ABS, e.ABS_MT_SLOT, slot)
            ui.write(e.EV_ABS, e.ABS_MT_POSITION_Y, y)
            ui.write(e.EV_ABS, e.ABS_X, x)
            ui.write(e.EV_ABS, e.ABS_Y, y)
        ui.syn()
        time.sleep(0.008)


def close_slots(ui, fingers):
    for slot in range(fingers):
        ui.write(e.EV_ABS, e.ABS_MT_SLOT, slot)
        ui.write(e.EV_ABS, e.ABS_MT_TRACKING_ID, -1)
    if fingers == 4:
        ui.write(e.EV_KEY, e.BTN_TOOL_QUADTAP, 0)
    else:
        ui.write(e.EV_KEY, e.BTN_TOOL_TRIPLETAP, 0)
    ui.write(e.EV_KEY, e.BTN_TOUCH, 0)
    ui.syn()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true",
                        help="create the device, print udev classification, then exit")
    parser.add_argument("--direction", choices=["down", "up"], default="down")
    parser.add_argument("--distance", type=int, default=520)
    parser.add_argument("--fingers", type=int, default=4, choices=[3, 4])
    parser.add_argument("--delay", type=float, default=0.8,
                        help="seconds to keep the device before sending")
    args = parser.parse_args()

    ui = create_device()
    try:
        ui.syn()
        path = devnode(ui)
        ok = check_udev(path)
        print("ID_INPUT_TOUCHPAD=" + ("1" if ok else "MISSING"))
        if args.check:
            return 0 if ok else 1

        time.sleep(max(0.1, args.delay))
        positions = open_slots(ui, args.fingers)
        dy = args.distance if args.direction == "down" else -args.distance
        move_slots(ui, positions, dy, args.fingers)
        close_slots(ui, args.fingers)
        print(f"sent {args.fingers}-finger swipe {args.direction}")
        return 0
    finally:
        time.sleep(0.1)
        ui.close()


if __name__ == "__main__":
    sys.exit(main())
