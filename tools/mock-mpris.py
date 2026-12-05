#!/usr/bin/env python3
"""Minimal fake MPRIS player for devkit UI tests.

Run with the devkit session bus:
    DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/rin-devkit/bus \
        python3 tools/mock-mpris.py
"""
import sys
import time

import dbus
import dbus.service
from dbus.mainloop.glib import DBusGMainLoop
from gi.repository import GLib

BUS_NAME = "org.mpris.MediaPlayer2.RinTest"
PATH = "/org/mpris/MediaPlayer2"
PLAYER_IFACE = "org.mpris.MediaPlayer2.Player"


class MockPlayer(dbus.service.Object):
    def __init__(self, bus):
        self._bus_name = dbus.service.BusName(BUS_NAME, bus)
        super().__init__(bus, PATH)
        self._playing = True
        self._position = 31_000_000
        self._props = {
            "PlaybackStatus": "Playing",
            "CanPlay": True,
            "CanPause": True,
            "CanGoNext": True,
            "CanGoPrevious": True,
            "CanSeek": True,
            "Position": dbus.Int64(self._position),
            "Rate": 1.0,
            "MinimumRate": 1.0,
            "MaximumRate": 1.0,
            "Volume": 1.0,
            "Metadata": dbus.Dictionary(
                {
                    "mpris:trackid": dbus.ObjectPath("/org/rin/test/track/1"),
                    "mpris:length": dbus.Int64(240_000_000),
                    "xesam:title": "Liquid Glass",
                    "xesam:artist": dbus.Array(["Rin Shade Demo"], signature="s"),
                    "xesam:album": "Shrine Fox",
                    "mpris:artUrl": "",
                },
                signature="sv",
            ),
        }

    @dbus.service.method(
        "org.freedesktop.DBus.Properties",
        in_signature="ss", out_signature="v")
    def Get(self, interface, prop):
        if interface == PLAYER_IFACE or interface == "":
            if prop == "Position":
                return dbus.Int64(self._position)
            return self._props[prop]
        raise dbus.exceptions.DBusException("UnknownProperty")

    @dbus.service.method(
        "org.freedesktop.DBus.Properties",
        in_signature="s", out_signature="a{sv}")
    def GetAll(self, interface):
        if interface not in ("", PLAYER_IFACE):
            return {}
        props = dict(self._props)
        props["Position"] = dbus.Int64(self._position)
        return props

    @dbus.service.method(
        "org.freedesktop.DBus.Properties",
        in_signature="ssv")
    def Set(self, interface, prop, value):
        if interface == PLAYER_IFACE:
            self._props[prop] = value
            self.PropertiesChanged(interface, {prop: value}, [])

    @dbus.service.signal(
        "org.freedesktop.DBus.Properties",
        signature="sa{sv}as")
    def PropertiesChanged(self, interface, changed, invalidated):
        pass

    @dbus.service.method(PLAYER_IFACE)
    def PlayPause(self):
        self._playing = not self._playing
        self._props["PlaybackStatus"] = "Playing" if self._playing else "Paused"
        self.PropertiesChanged(
            PLAYER_IFACE,
            {"PlaybackStatus": self._props["PlaybackStatus"]}, [])

    @dbus.service.method(PLAYER_IFACE)
    def Play(self):
        self._playing = True
        self._props["PlaybackStatus"] = "Playing"
        self.PropertiesChanged(
            PLAYER_IFACE, {"PlaybackStatus": "Playing"}, [])

    @dbus.service.method(PLAYER_IFACE)
    def Pause(self):
        self._playing = False
        self._props["PlaybackStatus"] = "Paused"
        self.PropertiesChanged(
            PLAYER_IFACE, {"PlaybackStatus": "Paused"}, [])

    @dbus.service.method(PLAYER_IFACE)
    def Next(self):
        self._props["xesam:title"] = "Next Demo"
        self.PropertiesChanged(
            PLAYER_IFACE, {"Metadata": self._props["Metadata"]}, [])

    @dbus.service.method(PLAYER_IFACE)
    def Previous(self):
        self._props["xesam:title"] = "Previous Demo"
        self.PropertiesChanged(
            PLAYER_IFACE, {"Metadata": self._props["Metadata"]}, [])

    @dbus.service.method(PLAYER_IFACE)
    def Stop(self):
        self.Pause()

    @dbus.service.method(PLAYER_IFACE)
    def Seek(self, offset):
        self._position = max(0, self._position + int(offset))

    @dbus.service.method(PLAYER_IFACE)
    def SetPosition(self, trackid, position):
        self._position = int(position)

    @dbus.service.method("org.mpris.MediaPlayer2", out_signature="s")
    def Identity(self):
        return "Rin Test Player"

    @dbus.service.method("org.mpris.MediaPlayer2", out_signature="b")
    def CanQuit(self):
        return False

    def tick(self):
        if self._playing:
            self._position = (self._position + 1_000_000) % 240_000_000
            self.PropertiesChanged(
                PLAYER_IFACE,
                {"Position": dbus.Int64(self._position)}, [])


def main():
    DBusGMainLoop(set_as_default=True)
    bus = dbus.SessionBus()
    player = MockPlayer(bus)
    print(f"mock MPRIS player on {BUS_NAME}", flush=True)
    loop = GLib.MainLoop()

    def _tick():
        try:
            player.tick()
        except Exception as exc:  # noqa: BLE001
            print(f"tick error: {exc}", file=sys.stderr, flush=True)
        return True

    GLib.timeout_add(1000, _tick)
    try:
        loop.run()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
