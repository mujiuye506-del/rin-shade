#!/usr/bin/env bash
# Install Rin Shade into the current user's GNOME Shell extension directory.
# User-level only: no sudo, no system files, no password.
set -euo pipefail

PROJ="$(cd "$(dirname "$0")" && pwd)"
UUID="rin-shade@kagura"
DEST="${HOME}/.local/share/gnome-shell/extensions/${UUID}"
BACKUP_DIR="${HOME}/.config/rin-shade"
BACKUP="${BACKUP_DIR}/enabled-extensions.backup.$(date +%Y%m%d_%H%M%S)"

mkdir -p "${DEST}" "${BACKUP_DIR}"
cp -a "${PROJ}/tools/lg-bootstrap.mjs" "${BACKUP_DIR}/lg-bootstrap.mjs"

# Back up the enabled-extension list before touching it.
gsettings get org.gnome.shell enabled-extensions > "${BACKUP}" 2>/dev/null || true
echo "backup: ${BACKUP}"

rm -rf "${DEST}/build" "${DEST}/src" "${DEST}/extension.js" \
    "${DEST}/metadata.json" "${DEST}/style.css" 2>/dev/null || true
mkdir -p "${DEST}"
cp -a "${PROJ}/extension/." "${DEST}/"

python3 - "${UUID}" <<'PY'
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
if uuid not in entries:
    entries.append(uuid)
value = "[" + ", ".join(repr(entry) for entry in entries) + "]"
subprocess.check_call(
    ["gsettings", "set", "org.gnome.shell", "enabled-extensions", value])
print("enabled extensions:", value)
PY

echo
echo "Rin Shade installed to: ${DEST}"
echo
echo "First load into the RUNNING shell:"
echo "  * log out and back in once, OR"
echo "  * use the Looking Glass bootstrap described in README.md"
echo
echo "After the first load, code changes can be reloaded without logout with:"
echo "  ${PROJ}/deploy.sh"
