#!/usr/bin/env bash
# Stop the isolated devkit shell (never touches the real session shell).
set -euo pipefail

RUNDIR="/tmp/rin-devkit"
if [ -f "${RUNDIR}/shell.pid" ]; then
    PID="$(cat "${RUNDIR}/shell.pid" 2>/dev/null || true)"
    if [ -n "${PID}" ] && kill -0 "${PID}" 2>/dev/null; then
        kill "${PID}" 2>/dev/null || true
        for _ in $(seq 1 20); do
            kill -0 "${PID}" 2>/dev/null || break
            sleep 0.1
        done
        kill -9 "${PID}" 2>/dev/null || true
    fi
    rm -f "${RUNDIR}/shell.pid"
fi
echo "devkit shell stopped"
