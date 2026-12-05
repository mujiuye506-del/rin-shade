#!/usr/bin/env bash
# Ask the running Rin Shade extension to capture the shell stage to a PNG.
set -euo pipefail

OUT="${1:-/tmp/rin-shade-$(date +%H%M%S).png}"
gdbus call --session --dest org.rin.Shade --object-path /org/rin/Shade \
    --method org.rin.Shade.Screenshot "${OUT}"
