#!/usr/bin/env bash
# Remove Rin Shade from the current user's extension directory.
set -euo pipefail

UUID="rin-shade@kagura"
DEST="${HOME}/.local/share/gnome-shell/extensions/${UUID}"

if command -v gnome-extensions >/dev/null 2>&1; then
    gnome-extensions disable "${UUID}" 2>/dev/null || true
fi

python3 - "${UUID}" <<'PY' || true
import ast
import subprocess
import sys

uuid = sys.argv[1]
raw = subprocess.check_output(
    ["gsettings", "get", "org.gnome.shell", "enabled-extensions"],
    text=True).strip()
try:
    entries = list(ast.literal_eval(raw))
except (ValueError, SyntaxError):
    entries = []
entries = [entry for entry in entries if entry != uuid]
value = "[" + ", ".join(repr(entry) for entry in entries) + "]"
subprocess.check_call(
    ["gsettings", "set", "org.gnome.shell", "enabled-extensions", value])
print("enabled extensions:", value)
PY

rm -rf "${DEST}"
echo "Rin Shade removed. cache files under ~/.cache/rin-shade are untouched."
