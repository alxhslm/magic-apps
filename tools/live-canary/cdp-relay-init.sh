#!/bin/bash
# Starts the CDP relay when the container boots.
#
# The image runs every script in /custom-cont-init.d during init, before the desktop
# session launches Chromium. Output stays on the container's stdout so `docker compose logs`
# shows the relay's startup line.
set -euo pipefail

s6-setuidgid abc python3 /usr/local/bin/cdp-relay.py \
  --listen 0.0.0.0 --listen-port 9223 \
  --upstream 127.0.0.1 --upstream-port 9222 &
