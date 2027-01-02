#!/bin/bash
# Compiles the String Catalog the Settings window and the status item read their
# wording from.
# Usage: ./build.sh
#
# Nothing is compiled or signed here any more: both surfaces are SwiftUI inside the
# Electron process, so their code is the dylib in `native/addon/`, which the addon links. What is
# still per-app is the wording, and that resolves against `Bundle.main` — Magimail.app — so
# the compiled catalog has to land in `Contents/Resources/en.lproj`.
#
# SwiftPM copies a `.xcstrings` into a resource bundle uncompiled, which reads as the
# English keys it was written against and nothing else, so compile it here and let
# electron-builder carry the result into the app.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR" && git rev-parse --show-toplevel)"
# signing.sh for `ensure_xcode`, which puts a full Xcode on PATH for `xcstringstool`;
# nothing here signs anything any more.
. "$REPO_ROOT/tools/signing.sh"
. "$REPO_ROOT/tools/localization.sh"

# xcstringstool ships with a full Xcode, not the Command Line Tools.
ensure_xcode "Magimail's String Catalog" || exit 1

RESOURCES_DIR="$SCRIPT_DIR/build/Compiled"
rm -rf "$RESOURCES_DIR"
mkdir -p "$RESOURCES_DIR"
compile_string_catalog "$SCRIPT_DIR/Resources/Localizable.xcstrings" "$RESOURCES_DIR"

echo "Compiled Magimail's String Catalog into $RESOURCES_DIR"
