#!/usr/bin/env bash
set -euo pipefail

# Window video capture for product clips.
#
# Records one take with `screencapture -v`, cropped to a single window's own
# rectangle so nothing else on the desktop is in frame. Cursor and click
# highlights are on: a clip of a window with no pointer in it reads as a
# slideshow of screenshots, however good the screenshots are.
#
# The app must already be running under `--demo`. This script does not launch
# anything and does not sign anyone in. It refuses to record while a live
# instance is running, because a take is a file full of whatever the window
# happens to be showing, and that file tends to end up on the internet.
#
# Usage:
#   ./tools/record-demo.sh --app <magical|magimail> [options]
#   ./tools/record-demo.sh --region <x,y,w,h> [options]
#
# Options:
#   --app <magical|magimail>  Record this app's front window. Brings it to the
#                             front first, and reads its bounds each time, so
#                             the crop follows wherever you left the window.
#   --region <x,y,w,h>        Record a screen rectangle instead, in points. Use
#                             this for a beat that spans two apps, such as the
#                             Share sheet over Safari.
#   --seconds N               Take length in seconds (default 15).
#   --pad P                   Points of margin around the window, so the drop
#                             shadow is in frame (default 24).
#   --delay N                 Countdown before the take starts, so you can get
#                             your hands in position (default 3, 0 for none).
#   --out FILE                Output path (default out/video/take-<label>-<time>.mov).
#
# Output is a .mov at the display's backing scale, 60 fps, H.264. Takes are
# inputs: cut, caption and encode them afterwards with ffmpeg.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

app=""
region=""
seconds=15
pad=24
delay=3
out=""

usage() {
  sed -n '/^# Usage:/,/^# inputs:/p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --app) app="${2:-}"; shift 2 ;;
    --region) region="${2:-}"; shift 2 ;;
    --seconds) seconds="${2:-}"; shift 2 ;;
    --pad) pad="${2:-}"; shift 2 ;;
    --delay) delay="${2:-}"; shift 2 ;;
    --out) out="${2:-}"; shift 2 ;;
    --help|-h) usage; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

case "$app" in
  magical) process="Magical"; port=9223 ;;
  magimail) process="Magimail"; port=9222 ;;
  "")
    if [[ -z "$region" ]]; then
      echo "Pass --app or --region." >&2
      usage >&2
      exit 2
    fi
    process="" ;;
  *) echo "--app must be magical or magimail, not '${app}'." >&2; exit 2 ;;
esac

if [[ -n "$process" ]]; then
  start_demo() {
    cat >&2 <<EOF
  nohup /Applications/${process}.app/Contents/MacOS/${process} --demo --debug-port=${port} \\
    >/tmp/${app}-demo.log 2>&1 &
EOF
  }

  # A live instance and a demo instance are indistinguishable on screen, so the
  # process list is the only place to tell them apart before a take exists.
  live=""
  while read -r pid; do
    [[ -n "$pid" ]] || continue
    command=$(ps -o command= -p "$pid" 2>/dev/null || true)
    [[ "$command" == *"--demo"* ]] || live+="${pid} "
  done < <(pgrep -f "/Applications/${process}.app/Contents/MacOS/${process}( |$)" || true)

  if [[ -n "$live" ]]; then
    echo "Refusing to record: a live ${process} is running (pid ${live% })." >&2
    echo "Quit it, then start the demo profile:" >&2
    start_demo
    exit 1
  fi

  if ! pgrep -f "/Applications/${process}.app/Contents/MacOS/${process}.*--demo" >/dev/null; then
    echo "${process} is not running under --demo. Start it first:" >&2
    start_demo
    exit 1
  fi

  # `screencapture -R` photographs the Space that is on screen, so a window on
  # another Space records as whatever is there instead: a take of the editor
  # rather than the app. Activating the app is what moves the Space; setting
  # `frontmost` alone does not, and AXRaise is what makes the window key, which
  # is what colours the traffic lights.
  osascript <<EOF >/dev/null 2>&1 || true
tell application "${process}" to activate
delay 0.4
tell application "System Events" to tell process "${process}"
  set frontmost to true
  perform action "AXRaise" of window 1
end tell
EOF

  focused=false
  for _ in 1 2 3 4 5 6; do
    frontmost=$(osascript -e 'tell application "System Events" to get name of first process whose frontmost is true' 2>/dev/null || true)
    key_window=$(osascript -e "tell application \"System Events\" to tell process \"${process}\" to get value of attribute \"AXMain\" of window 1" 2>/dev/null || true)
    if [[ "$frontmost" == "$process" && "$key_window" == "true" ]]; then
      focused=true
      break
    fi
    sleep 0.5
  done

  if [[ "$focused" != true ]]; then
    echo "${process} did not come to the front (frontmost: ${frontmost:-none}, window is main: ${key_window:-unknown})." >&2
    echo "Bring it forward by hand, then run again: a take of a window behind another app records the other app." >&2
    exit 1
  fi

  bounds=$(osascript -e "tell application \"System Events\" to tell process \"${process}\" to get {position, size} of window 1" 2>/dev/null || true)
  if [[ -z "$bounds" ]]; then
    echo "Could not read ${process}'s window bounds. Is a window open, and is this terminal allowed to control the computer (System Settings -> Privacy & Security -> Accessibility)?" >&2
    exit 1
  fi

  IFS=', ' read -r x y w h <<<"$bounds"
  region="$((x - pad)),$((y - pad)),$((w + 2 * pad)),$((h + 2 * pad))"
  label="$app"
fi

if [[ ! "$region" =~ ^-?[0-9]+,-?[0-9]+,[0-9]+,[0-9]+$ ]]; then
  echo "--region must be x,y,w,h in points, not '${region}'." >&2
  exit 2
fi

if [[ -z "$out" ]]; then
  mkdir -p "$REPO_ROOT/out/video"
  out="$REPO_ROOT/out/video/take-${label:-region}-$(date +%Y%m%d-%H%M%S).mov"
fi
mkdir -p "$(dirname "$out")"

if (( delay > 0 )); then
  printf 'Recording %s at %s for %ss in ' "${process:-$region}" "$region" "$seconds"
  for (( i = delay; i > 0; i-- )); do
    printf '%s.. ' "$i"
    sleep 1
  done
  printf '\n'
fi

# A cue the operator can hear, because the countdown is in a terminal they are
# not looking at once the app has the focus. `screencapture -v` records no audio
# unless asked, so the cue cannot end up in the take.
afplay /System/Library/Sounds/Tink.aiff >/dev/null 2>&1 &

screencapture -x -v -V"$seconds" -R"$region" -C -k "$out" || true

if [[ ! -s "$out" ]]; then
  echo "No take was written. macOS is most likely refusing screen recording to this terminal; grant it in System Settings -> Privacy & Security -> Screen & System Audio Recording, then run again." >&2
  exit 1
fi

ffprobe -hide_banner -loglevel error \
  -show_entries stream=width,height,r_frame_rate,nb_frames \
  -show_entries format=duration,size \
  -of default=noprint_wrappers=1 "$out"
echo "-> $out"
