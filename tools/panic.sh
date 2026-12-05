#!/usr/bin/env bash
# Emergency close for Rin Shade. Works even if the shade has a modal grab:
# first ask the extension to close, then disable it entirely.
set -u

if command -v gdbus >/dev/null 2>&1; then
    gdbus call --session --dest org.rin.Shade --object-path /org/rin/Shade \
        --method org.rin.Shade.Close >/dev/null 2>&1 || true
fi

if command -v gnome-extensions >/dev/null 2>&1; then
    gnome-extensions disable rin-shade@kagura >/dev/null 2>&1 || true
fi

echo "Rin Shade closed and disabled."
