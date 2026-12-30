#!/usr/bin/env bash
set -euo pipefail

# Rasterises an app's icon.svg into its iconset, compiles icon.icns, and builds
# the Icon Composer catalog (AppIcon.icon -> Assets.car) that macOS 26 uses for
# the Dark, Clear and Tinted icon styles.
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

# The legacy `.icns` stays the icon Sonoma and Sequoia draw. It carries the
# squircle inset and template shadow those systems expect.
swift "apps/$APP/build/generate-icons.swift"
iconutil -c icns "apps/$APP/build/icon.iconset" -o "apps/$APP/build/icon.icns"

# The `.icon` catalog is what macOS 26 reads to render the Dark, Clear and
# Tinted styles. Generated from the same SVG so the two cannot drift.
node "$REPO_ROOT/tools/generate-icon-composer.mjs" "$APP"

# actool 26 is the only compiler for `.icon`, and it lives inside Xcode rather
# than the CommandLineTools that xcode-select may point at.
find_actool() {
    local candidate
    for candidate in \
        "$(xcode-select -p 2>/dev/null)/usr/bin/actool" \
        "/Applications/Xcode.app/Contents/Developer/usr/bin/actool"; do
        if [ -x "$candidate" ]; then
            printf '%s\n' "$candidate"
            return 0
        fi
    done
    return 1
}

ACTOOL="$(find_actool || true)"
if [ -z "$ACTOOL" ]; then
    echo "actool not found. The Icon Composer catalog needs Xcode 26 or later." >&2
    exit 1
fi

ACTOOL_VERSION="$("$ACTOOL" --version | awk '/short-bundle-version/{getline; gsub(/<[^>]*>/,""); gsub(/[[:space:]]/,""); print}')"
ACTOOL_MAJOR="${ACTOOL_VERSION%%.*}"
if [ -z "$ACTOOL_MAJOR" ] || [ "$ACTOOL_MAJOR" -lt 26 ]; then
    echo "actool $ACTOOL_VERSION is too old. The Icon Composer catalog needs Xcode 26 or later." >&2
    exit 1
fi

CATALOG_DIR="apps/$APP/build/.icon-catalog"
rm -rf "$CATALOG_DIR"
mkdir -p "$CATALOG_DIR"

# actool links Xcode's own frameworks, and on a system older than Xcode it
# prints a page of dyld symbol warnings. Keep those out of the build log while
# still surfacing anything that made compilation fail.
if ! "$ACTOOL" "apps/$APP/build/AppIcon.icon" \
    --compile "$CATALOG_DIR" \
    --output-format human-readable-text \
    --notices --warnings --errors \
    --output-partial-info-plist "$CATALOG_DIR/partial.plist" \
    --app-icon AppIcon \
    --include-all-app-icons \
    --enable-on-demand-resources NO \
    --development-region en \
    --target-device mac \
    --minimum-deployment-target 26.0 \
    --platform macosx 2> "$CATALOG_DIR/actool.log"; then
    cat "$CATALOG_DIR/actool.log" >&2
    exit 1
fi
grep -v '^dyld\[' "$CATALOG_DIR/actool.log" >&2 || true

mv "$CATALOG_DIR/Assets.car" "apps/$APP/build/Assets.car"
rm -rf "$CATALOG_DIR"
