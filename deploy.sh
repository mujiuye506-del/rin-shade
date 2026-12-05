#!/usr/bin/env bash
# Development deploy: copy src/ into a fresh build/r<stamp>/ directory, point
# build/CURRENT at it, copy the extension to the user extension directory and
# toggle it so the stable loader imports the new revision.
#
# This relies on extension.js being statically minimal: the implementation is
# dynamically imported, so a new build path bypasses the GJS ESM cache.
set -euo pipefail

PROJ="$(cd "$(dirname "$0")" && pwd)"
UUID="rin-shade@kagura"
DEST="${HOME}/.local/share/gnome-shell/extensions/${UUID}"
STAMP="r$(date +%Y%m%d%H%M%S)"
REV_DIR="${PROJ}/extension/build/${STAMP}"

mkdir -p "${REV_DIR}"
cp -a "${PROJ}/extension/src/." "${REV_DIR}/"
printf '%s' "${STAMP}" > "${PROJ}/extension/build/CURRENT"

if [ ! -d "${DEST}" ]; then
    echo "extension is not installed yet; run ./install.sh first" >&2
    exit 1
fi

rm -rf "${DEST}/build" "${DEST}/src" "${DEST}/extension.js" \
    "${DEST}/metadata.json" "${DEST}/style.css" 2>/dev/null || true
cp -a "${PROJ}/extension/." "${DEST}/"

# Keep only the newest few revisions to avoid unbounded growth.
ls -1d "${PROJ}/extension/build"/r* 2>/dev/null | sort | head -n -5 | \
    xargs -r rm -rf

if gnome-extensions list 2>/dev/null | grep -qx "${UUID}"; then
    gnome-extensions disable "${UUID}" 2>/dev/null || true
    sleep 0.2
    gnome-extensions enable "${UUID}" 2>/dev/null || true
    echo "toggled ${UUID} to load ${STAMP}"
else
    echo "extension copied; it will load at next login (${STAMP})"
fi
