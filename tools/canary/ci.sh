#!/usr/bin/env bash
# Runs the live canary on a GitHub-hosted runner against a Browserless cloud session and writes
# the job summary and annotations GitHub's failure email links to. The driver's exit code is the
# job's; extra arguments pass through to the driver (for example --skip-css).
set -euo pipefail

profile="${CANARY_PROFILE:?CANARY_PROFILE must name the Browserless profile}"

if [ -z "${BROWSERLESS_TOKEN:-}" ]; then
  echo "::error::BROWSERLESS_TOKEN is not set. Add the Browserless API token as a repository secret; see docs/developer-guidelines/canaries.md § Cloud browser."
  exit 1
fi

log="$(mktemp)"
trap 'rm -f "$log"' EXIT

# Not set -e around the driver: its exit code decides the summary and the annotation below.
set +e
node tools/canary/run.mjs \
  --cloud \
  --cloud-profile "$profile" \
  --open-pages \
  "$@" >"$log" 2>&1
status=$?
set -e

{
  echo "## Live canary (Browserless)"
  echo
  case "$status" in
    0)
      echo "**Result:** every check passed." ;;
    1)
      echo "**Result:** a check failed (exit 1). A feed answer was not what the app reads, or a check's structure moved. The failing check and the source beside it are named below." ;;
    2)
      echo "**Result:** not judged (exit 2). A check never reached a signed-in page, or the Browserless session ended before the run finished. The reason and the next step are named below. For an auth reason, sign in again locally as the burner and run: browserless profile refresh --name ${profile}" ;;
    *)
      echo "**Result:** the driver could not run (exit ${status})." ;;
  esac
  echo
  echo "### Driver output"
  echo
  echo '````'
  cat "$log"
  echo '````'
} >>"$GITHUB_STEP_SUMMARY"

if [ "$status" -eq 2 ]; then
  echo "::error::Live canary was not judged (exit ${status}): the job summary names the reason and the next step."
elif [ "$status" -ne 0 ]; then
  echo "::error::Live canary failed (exit ${status}): the job summary names the check that failed."
fi
exit "$status"
