#!/usr/bin/env bash
set -euo pipefail

# Rasterises an app's icon.svg into its iconset and compiles icon.icns.
#
# Both build scripts and the screenshot pipeline call this, so the icon a bundle
# ships is always the artwork in the SVG beside it.
#
# Usage: ./tools/build-icons.sh <magimail|magical>

APP="${1:?usage: build-icons.sh <magimail|magical>}"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

if [ ! -f "apps/$APP/build/icon.svg" ]; then
    echo "No icon.svg for '$APP' (expected apps/$APP/build/icon.svg)" >&2
    exit 1
fi

swift "apps/$APP/build/generate-icons.swift"
iconutil -c icns "apps/$APP/build/icon.iconset" -o "apps/$APP/build/icon.icns"
