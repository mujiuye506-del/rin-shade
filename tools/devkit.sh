#!/usr/bin/env bash
# Launch an isolated nested GNOME Shell (devkit) with Rin Shade deployed.
set -euo pipefail

PROJ="${HOME}/專案/rin-shade"
RUNDIR="/tmp/rin-devkit"
BUS="${RUNDIR}/bus"
DATA="${RUNDIR}/data"
CONFIG="${RUNDIR}/config"
CACHE="${RUNDIR}/cache"
UUID="rin-shade@kagura"

mkdir -p "${RUNDIR}" "${DATA}/gnome-shell/extensions" "${CONFIG}" "${CACHE}"

rm -rf "${DATA}/gnome-shell/extensions/${UUID}"
mkdir -p "${DATA}/gnome-shell/extensions/${UUID}"
# Always test the current src/ tree, never a stale build/CURRENT revision.
cp -a "${PROJ}/extension/extension.js" \
      "${PROJ}/extension/metadata.json" \
      "${DATA}/gnome-shell/extensions/${UUID}/"
cp -a "${PROJ}/extension/src" \
      "${DATA}/gnome-shell/extensions/${UUID}/src"

if [ -f "${RUNDIR}/dbus.pid" ] && kill -0 "$(cat "${RUNDIR}/dbus.pid" 2>/dev/null)" 2>/dev/null; then
    :
else
    rm -f "${BUS}"
    dbus-daemon --session --address="unix:path=${BUS}" --fork \
        --print-pid > "${RUNDIR}/dbus.pid"
fi

HOST_SCREEN_WP="$(gsettings get org.gnome.desktop.screensaver picture-uri 2>/dev/null | sed -e "s/^'//" -e "s/'$//")"
HOST_BG_WP="$(gsettings get org.gnome.desktop.background picture-uri-dark 2>/dev/null | sed -e "s/^'//" -e "s/'$//")"

# Optional demo wallpaper for screenshots (keeps the user's real wallpaper
# out of public previews).
if [ -n "${RIN_WALLPAPER:-}" ]; then
    HOST_SCREEN_WP="${RIN_WALLPAPER}"
    HOST_BG_WP="${RIN_WALLPAPER}"
fi

export XDG_DATA_HOME="${DATA}"
export XDG_CONFIG_HOME="${CONFIG}"
export XDG_CACHE_HOME="${CACHE}"
export GSETTINGS_BACKEND=keyfile
export DBUS_SESSION_BUS_ADDRESS="unix:path=${BUS}"

# Only our extension is enabled in this isolated keyfile store.
gsettings set org.gnome.shell enabled-extensions "['${UUID}']" >/dev/null 2>&1 || true
if [ -n "${HOST_SCREEN_WP}" ]; then
    gsettings set org.gnome.desktop.screensaver picture-uri "${HOST_SCREEN_WP}" >/dev/null 2>&1 || true
fi
if [ -n "${HOST_BG_WP}" ]; then
    gsettings set org.gnome.desktop.background picture-uri-dark "${HOST_BG_WP}" >/dev/null 2>&1 || true
fi
gsettings set org.gnome.shell disable-user-extensions false >/dev/null 2>&1 || true

if [ -f "${RUNDIR}/shell.pid" ]; then
    OLD_PID="$(cat "${RUNDIR}/shell.pid" 2>/dev/null || true)"
    if [ -n "${OLD_PID}" ] && kill -0 "${OLD_PID}" 2>/dev/null; then
        kill "${OLD_PID}" 2>/dev/null || true
        sleep 0.5
    fi
fi

nohup gnome-shell --headless --virtual-monitor "${RIN_RES:-2560x1600}" > "${RUNDIR}/shell.log" 2>&1 &
echo $! > "${RUNDIR}/shell.pid"

for _ in $(seq 1 120); do
    if gdbus call --session \
        --dest org.gnome.Shell.Extensions \
        --object-path /org/gnome/Shell/Extensions \
        --method org.gnome.Shell.Extensions.GetExtensionInfo "${UUID}" \
        > "${RUNDIR}/extinfo.txt" 2>/dev/null; then
        if grep -q "${UUID}" "${RUNDIR}/extinfo.txt"; then
            break
        fi
    fi
    sleep 0.25
done

echo "--- extension info ---"
cat "${RUNDIR}/extinfo.txt" 2>/dev/null || true
echo
echo "--- shell log tail ---"
tail -30 "${RUNDIR}/shell.log" 2>/dev/null || true
echo
echo "shell pid: $(cat "${RUNDIR}/shell.pid" 2>/dev/null || echo '?')"
echo "bus: ${BUS}"
echo "log: ${RUNDIR}/shell.log"
