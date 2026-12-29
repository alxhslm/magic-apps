#!/usr/bin/env bash
# Runs the live canary on a GitHub-hosted runner against a Browserless cloud session and writes
# the job summary and annotations GitHub's failure email links to. The driver's exit code is the
# job's; extra arguments pass through to the driver (for example --skip-css).
set -euo pipefail

integration="${CANARY_INTEGRATION:?CANARY_INTEGRATION must name the Browserless 1Password integration}"
item="${CANARY_OP_ITEM:?CANARY_OP_ITEM must name the 1Password item for the test account (Vault/Item)}"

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
  --cloud-integration "$integration" \
  --op-item "$item" \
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
      echo "**Result:** not judged (exit 2). A check never reached a signed-in page, or the Browserless session ended before the run finished. The reason and the next step are named below. For an auth reason, check the 1Password service account in Browserless and re-run." ;;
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

# Drift (exit 1) opens or comments on one issue labelled canary; a pass closes it. A run that was
# not judged (exit 2: a lapsed session, a vendor failure) opens no issue, so auth expiry never looks
# like drift. Issue handling needs the Actions token and only runs on GitHub.
if [ -n "${GH_TOKEN:-}" ] && [ -n "${GITHUB_REPOSITORY:-}" ] && command -v gh >/dev/null 2>&1; then
  run_url="${GITHUB_SERVER_URL:-https://github.com}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID:-0}"
  existing="$(gh issue list --repo "$GITHUB_REPOSITORY" --label canary --state open --limit 1 --json number --jq '.[0].number // empty' 2>/dev/null || true)"
  if [ "$status" -eq 1 ]; then
    body="$(mktemp)"
    trap 'rm -f "$body"' EXIT
    {
      echo "The live canary failed a check (exit 1), so a Google answer no longer matches what the app reads."
      echo
      echo "Run: ${run_url}"
      echo
      echo '````'
      cat "$log"
      echo '````'
    } >"$body"
    if [ -n "$existing" ]; then
      gh issue comment "$existing" --repo "$GITHUB_REPOSITORY" --body-file "$body" >/dev/null
    else
      gh issue create --repo "$GITHUB_REPOSITORY" --title "Live canary drift: $(date -u +%F)" --label canary --body-file "$body" >/dev/null
    fi
  elif [ "$status" -eq 0 ] && [ -n "$existing" ]; then
    gh issue comment "$existing" --repo "$GITHUB_REPOSITORY" --body "The live canary passed on ${run_url}; closing." >/dev/null
    gh issue close "$existing" --repo "$GITHUB_REPOSITORY" >/dev/null
  fi
fi

exit "$status"
