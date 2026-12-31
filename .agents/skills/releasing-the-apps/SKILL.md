---
name: releasing-the-apps
description: Build, notarise and publish a Magimail or Magical release. Use when asked to build or make a release, publish a new version, work out the next version, or recover a release that failed after its tag was pushed.
---

# Releasing the apps

A release means the whole pipeline: tag, build, notarise, upload to R2, publish the GitHub Release
and update the Homebrew tap. When the user asks to build a release or make a release, carry it
through to publication unless they explicitly ask for a local build only. Unless they say otherwise,
pull `main` first. A release request authorises publication; include the dry-run summary in the
first progress update, and wait for a second confirmation only if the user asks for one.

Releases run on the Mac that holds the Developer ID certificate, the `magic-apps-notary` keychain
profile and the R2 credentials, from the main worktree at `~/magic-apps`. Both apps use
`tools/release.sh`; `apps/<app>/scripts/release.sh` sets three names and calls it. Release one app
at a time so the git and build runs do not overlap.

## Before releasing

- **Main worktree, clean, on main at origin/main.** Run `git pull --ff-only origin main` in
  `~/magic-apps` first. Check `git status --short` is empty and `git rev-parse HEAD` equals
  `git rev-parse origin/main`, so local `main` is neither behind nor ahead. The script checks the
  tree is clean, checks out `main` and fast-forwards it to `origin/main`, but run from `~/magic-apps`
  because that worktree holds `.env.release` and main can only be checked out in one worktree.
- **Release config.** `.env.release` in the main worktree holds `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`,
  `R2_SECRET_ACCESS_KEY` and `R2_BUCKET`; it is gitignored. A dry run does not need it.
- **Signing identity.** `security find-identity -v -p codesigning` lists `Developer ID Application`.
  `build-app.sh --dist` refuses to build without it.
- **Notarisation profile.** Check it with
  `xcrun notarytool history --keychain-profile magic-apps-notary`. Do not check it with
  `security find-generic-password -s magic-apps-notary`:
  the profile lives in the data-protection keychain (`com.apple.gke.notary.tool`), which that search
  does not see, so it reports not found even when the profile is present. The profile is readable
  only while the Mac's screen is unlocked. Run releases under `caffeinate -d -i` so an idle lock
  cannot hide it during the build. If notarisation reports
  `No Keychain password item found for profile: magic-apps-notary`, ask the user to unlock the Mac,
  then resume; do not re-store the credential or delete the tag.
- **Tools.** `gh auth status` succeeds and `aws` is on `PATH`.

## Build locally

Always build through the app's `scripts/build-app.sh`. It builds every native artefact, signs them
with one identity and refuses to package if any is missing; `electron-builder` alone only warns and
packages a bundle with no toolbar, widgets or extensions.

```bash
pnpm --filter magimail app     # Magimail.app into apps/magimail/release/
pnpm --filter magical app      # Magical.app into apps/magical/release/
```

Use `--dist` with `build-app.sh` for a release-grade Developer ID build; a plain build picks the best
certificate installed. A release passes the version through `MAGIC_BUILD_VERSION`, so it is not read
from `package.json`.

A local `build-app.sh --dist` is not a release. It stamps the bundle with a development version and
the commit hash, tags nothing, notarises nothing and publishes nothing. The version is baked into
the bundle at build time, so those artefacts cannot be reused for a release. Use the release script
for anything the user calls a release.

## Release

Do not put `--` before flags: `pnpm run release:magimail -- --dry-run` passes a literal `--` to the
script and fails. `pnpm run release:magimail --dry-run` works, and calling the script directly also
works.

```bash
cd ~/magic-apps
./apps/magimail/scripts/release.sh --dry-run
./apps/magical/scripts/release.sh --dry-run
```

The dry run prints the target version, tag, commit, bucket and update URL. It derives the version
from Conventional Commits since the last `<app>-vX.Y.Z` tag: `!:` in the subject or a
`BREAKING CHANGE:` footer bumps major, `feat` bumps minor, everything else bumps patch. The range is
limited to `apps/<app>` and the shared `packages/` directory, so commits that only touch the other
app or build tooling do not change this app's version, while a change in `packages/` counts for
both. Use the version the dry run prints; do not work it out by hand. Pass `patch`, `minor`, `major`
or an explicit version when the user asks for it or the derived version needs overriding. Then run
one app at a time in the background, writing to a log file:

```bash
cd ~/magic-apps
nohup caffeinate -d -i ./apps/magimail/scripts/release.sh --yes > /tmp/release-magimail.log 2>&1 &
echo $! > /tmp/release-magimail.pid
```

Do not leave a release running in a foreground command with no output. Apple's notarisation queue can
take 45 minutes or more, and a long wait is not a failure. Poll the log and the process and give the
user a short progress update while it runs:

```bash
sleep 120
grep -aE '▸|✓|✗|Notaris|status:|Uploading|GitHub Release|Homebrew|released' /tmp/release-magimail.log | tail -10
pgrep -F /tmp/release-magimail.pid >/dev/null && echo running || echo finished
```

The log uses carriage returns for notarisation progress;
`tr '\r' '\n' < /tmp/release-magimail.log | tail -10` reads the latest status cleanly. Do not kill a
slow notarisation. Resume only after the process has exited and the log shows a failure.

The script does these in order:

1. Creates and pushes `<app>-vX.Y.Z`. The tag can only be created once, so a later failure leaves it
   pushed.
2. Builds with `build-app.sh --dist`, then checks the artefacts and `latest-mac.yml` on disk.
3. Submits the DMG to Apple, staples the ticket and updates the DMG hash in `latest-mac.yml`.
4. Uploads the versioned binaries first, then `latest-mac.yml`, then the unversioned `<App>.dmg` to
   the bucket the dry run prints (default `magic-apps-releases`), under the `<app>/` prefix.
5. Creates the GitHub Release with generated notes and attaches the DMG.
6. Triggers `bump-cask.yml` in `alxhslm/homebrew-magic-apps`.

The tag is the version record; a release does not commit a version bump. `--skip-notarize` exists
but must not be used for a release: an un-notarised DMG opens only on the build Mac.

## Verify the release

The Homebrew bump is a workflow triggered at the end of the release, so the script exits before it
finishes. Check each of these before reporting the release done.

- **GitHub Release and tag.** `gh release view <tag> --json name,assets` shows the DMG asset, and
  `git ls-remote --tags origin <tag>` shows the tag on origin.
- **Homebrew workflow.** Open the workflow URL printed by the script and wait for
  `gh run view <run-id> --repo alxhslm/homebrew-magic-apps --json status,conclusion` to report
  `completed` and `success`. When the run id is gone from the log, use
  `gh run list --repo alxhslm/homebrew-magic-apps --workflow bump-cask.yml --limit 1`; filter by
  workflow because the tap's `tests.yml` workflow also runs on every push.
- **Cask version and hash.** Read `Casks/<app>.rb` from the tap with
  `gh api repos/alxhslm/homebrew-magic-apps/contents/Casks/<app>.rb --jq .content | base64 -d`. Its
  `version` is the new version and its `sha256` equals
  `shasum -a 256 apps/<app>/release/<App>-<version>-arm64.dmg`, the stapled DMG on disk.
- **Local Homebrew view.** Run `brew update`, then `brew info --cask alxhslm/magic-apps/<app>` and
  check it shows the new version.

## Resume after a failure

A failure before the tag is created leaves nothing published; fix it and rerun. A failure after
step 1 leaves the tag pushed and the release incomplete. Do not delete or move the tag unless the
user explicitly asks, and do not start a fresh release. If the built files are still in
`apps/<app>/release/`, make the script treat the pushed tag as its trigger and skip the build:

```bash
GITHUB_ACTIONS=true GITHUB_REF_TYPE=tag GITHUB_REF_NAME="<app>-v<version>" \
  caffeinate -d -i ./apps/<app>/scripts/release.sh --yes --skip-build
```

This requires `HEAD` to equal the tag's commit and to be an ancestor of `origin/main`. If `main` has
moved on, run `git checkout <tag>` in `~/magic-apps` first; CI mode skips the branch check and the
ignored `release/` directory survives the checkout. It resumes at notarisation. Omit `--skip-build`
if the artefacts are gone and the build must run again. `--skip-build` is only safe when
`apps/<app>/release/latest-mac.yml` names the same version. A local `build-app.sh --dist` run in
between rewrites it with a development version (`pnpm --filter <app> app` does not); with
notarisation enabled the rerun fails when it updates the manifest, and with `--skip-notarize` it
fails at the upload verify. Add `--skip-notarize` only when the log shows both `Ticket stapled` and
`Manifest updated and verified against stapled DMG` and the failure is at the upload step or later;
`--skip-notarize` also skips the manifest update. Add `--skip-upload` when the binaries and
`latest-mac.yml` are already uploaded and only the GitHub Release or Homebrew is left. Add
`--skip-github-release` when the GitHub Release already exists and only Homebrew is left. If only
the Homebrew trigger failed, run the `gh workflow run bump-cask.yml` command printed at the end of
the log.
