# Canary box

The live canary runs on a headless Linux box against a Chromium container that holds one burner
account's signed-in session. `tools/canary-box/run.mjs` drives that browser over CDP and runs both
checks: the calendar wire check in `tools/canary/calendar-sync.mjs`, which is the same set the
Magical-app driver runs, and the Gmail Atom feed check in `tools/canary/gmail-atom.mjs`.

```mermaid
flowchart LR
    H["run.mjs on the box"] -->|"CDP, 127.0.0.1:9222"| R["cdp-relay.py, container port 9223"]
    R -->|"127.0.0.1:9222"| C["Chromium, profile in /config"]
    V["Selkies web VNC, 127.0.0.1:3001"] --- C
    Y["your browser over an SSH tunnel"] -->|"https://127.0.0.1:3001"| V
```

## What the checks give you

- **Calendar sync** asks the signed-in calendar page for the sync feed and reads it with Magical's
  production decoder. It checks the envelope, the sync token, the pinned event indices and the
  decoder's own parse, and its `Coverage:` rows say which feed features the window exercised.
- **Gmail Atom** asks the signed-in mail page for `/mail/feed/atom` and reads it with Magimail's
  production poller. It checks that the feed carries a readable `fullcount`, that each entry
  resolves a message id, and that the entry's fields and its id-to-thread-id mapping match what the
  app reads. It drives the poller's pure parser rather than an `AtomFeedPoller` instance, so no
  atom-state file is written and no seen ids are tracked.

The feed has to be asked from a `mail.google.com` page, because Google answers it same-origin only
and a request from the calendar page fails on CORS. Both checks attach to a page already open in
the container's browser and never open one themselves.

## Start and stop

```bash
docker compose -f tools/canary-box/compose.yaml up -d
docker compose -f tools/canary-box/compose.yaml stop
docker compose -f tools/canary-box/compose.yaml down
```

`up -d` starts Chromium with two tabs, `https://calendar.google.com/` and `https://mail.google.com/`.
Wait for both pages to load before running the driver: `docker compose -f tools/canary-box/compose.yaml
logs chromium` shows the relay's startup line a few seconds before the browser is up.

The container reports `healthy` in `docker compose -f tools/canary-box/compose.yaml ps` once the
relay answers CDP on `127.0.0.1:9223` inside it, and `unhealthy` when the relay has died, so a dead
relay is visible before a run reports that no calendar or mail page is open.

Those logs open with a warning that the contents of `/custom-cont-init.d` are not owned by root.
That is expected: the script is bind-mounted from the repository, so it belongs to your user
account rather than to root, and the image runs it anyway.

`stop` keeps the container and its signed-in profile, and `down` removes the container and the
network while keeping the profile volume. `down -v` also deletes the profile, so the burner account
has to sign in again.

## How the CDP port reaches Chromium

Chromium 156 accepts `--remote-debugging-port` but listens only on loopback; `--remote-debugging-address`
was removed from Chromium, and setting it is silently ignored. A Docker port publish arrives on the
container's bridge address instead, so the published port cannot reach Chromium directly.

`compose.yaml` pins an image tag for that Chromium build, so a relay that stops answering after an
image bump is the first thing to check.

`tools/canary-box/cdp-relay.py` listens on `0.0.0.0:9223` inside the container and forwards each
connection to `127.0.0.1:9222`. Compose mounts it and starts it from `/custom-cont-init.d` before the
desktop session launches Chromium, and publishes it as `127.0.0.1:9222:9223`. Nothing reaches
Chromium's own port from outside the container.

The relay carries bytes in both directions and reads none of them. Chromium echoes the `Host` header
into the `webSocketDebuggerUrl` of `/json/list`; the driver still rewrites that URL's host onto the
endpoint it listed from, so a browser reached under any other name or port opens its socket where the
list came from.

## What the container gives away

Both published ports are as sensitive as the session in the container. The image streams a whole
desktop, including a terminal with passwordless root inside the container, and the CDP port controls
the same browser, so each is published on the box's loopback and reached through an SSH tunnel. The
burner account is the only account that signs in there.

The container is the boundary. The image's Chromium wrapper sends Chromium's own output to
`/dev/null` and runs it with `--no-sandbox`, so anything the browser complains about is missing from
`docker compose logs`, and Chromium is not sandboxed inside the container either. Treat the
container, not the browser, as the thing that holds the session.

## First-time burner sign-in

Reach the web VNC through an SSH tunnel:

```bash
ssh -L 3001:127.0.0.1:3001 <user>@<box>
```

Open `https://127.0.0.1:3001`, accept the self-signed certificate, and sign in with the burner
account in the container's Chromium. Wait for the calendar grid to appear at
`https://calendar.google.com/` and the inbox at `https://mail.google.com/`, and leave both tabs
open. A tab that was opened before sign-in can stay on `workspace.google.com`, so navigate it to
`https://mail.google.com/` or `https://calendar.google.com/` once sign-in is done. Signing in
happens only here, in a person's browser at the VNC; the driver neither signs in nor opens either
page itself.

> [!WARNING]
> The `canary-box_chromium-config` volume holds the burner account's session cookies, so treat it as
> a secret. Do not copy it into the repository, a backup or another machine. Delete it with
> `docker compose -f tools/canary-box/compose.yaml down -v` when the burner account changes or the
> box is retired.

The burner account is a real Google account, so its address stays out of tracked files, commit
messages and the docs; `pnpm run privacy` refuses a non-synthetic address.

## Run the driver

The checks load each app's production module from its build, so build both apps first:

```bash
pnpm --filter @magic-apps/core run build
pnpm --filter magical run build
pnpm --filter magimail run build
node tools/canary-box/run.mjs
```

`--endpoint <url>` points at another CDP endpoint (default `http://127.0.0.1:9222`), `--target <match>`
picks each check's page target by a substring of its title, and `--range <days>` sets the event range
(default `14`). `--help` prints the same list. An endpoint on another host is refused unless
`--allow-remote-endpoint` is passed, because reaching a CDP endpoint means controlling the browser
behind it.

The driver prints each check's table and a closing outcome covering both, then exits with the
combined code. A failure in either check fails the run, and a check that never reached a signed-in
page exits 2 unless the other check failed:

| Exit | Reason                 | What it means                                                                        |
| :--- | :--------------------- | :----------------------------------------------------------------------------------- |
| 0    | `passed`               | Every check passed against the signed-in feeds.                                      |
| 1    | `failed`, `http-error` | A check failed, or a feed answer was not the feed; compare it with the app's parser. |
| 1    | `json-parse`           | The calendar answer was not JSON, so no check could run on it.                       |
| 2    | `auth-expired`         | A request reached Google without a signed-in session. Sign in again.                 |
| 2    | `cdp-unreachable`      | Nothing answered CDP; the container is stopped or Chromium is still starting.        |
| 2    | `cdp-socket`           | A page socket never opened or stopped answering: the relay or browser is stuck.      |
| 2    | `no-calendar-target`   | The container's browser has no `calendar.google.com` page open.                      |
| 2    | `no-mail-target`       | The container's browser has no `mail.google.com` page open.                          |

An unseeded burner calendar and an inbox with nothing unread both pass with skips. The envelope and
index checks run on any signed-in session, so the run exits 0 while the `Coverage:` checks read
`skip`, and the closing line says how many checks each feed skipped. A pass on a calendar with
nothing seeded in it, or an inbox holding no unread mail, says the feeds still decode, not that
their features were exercised; seed the four scenarios the `running-the-canaries` skill names
and leave unread mail in the burner inbox before reading a run as coverage.

The driver keeps the canary's privacy properties. Both feeds stay in memory, nothing is written to
disk, and only counts, array lengths, index positions, data types and field names are printed: no
event titles, attendees or meeting links, and no message subjects, senders, snippets or addresses.
The Atom check drives the poller's pure parser rather than a poller instance, so it persists no
state. The driver prints no page target titles either, since Google puts the signed-in account's
address in them; a run names a page by its URL host, and `--target` matches a title without
printing it.

## Re-authenticating

A run that exits 2 with `[AUTH EXPIRED]`, or reports that the browser has no calendar or mail page
open while the container has been running for weeks, means the burner session has expired or been
signed out. Open the web VNC through the tunnel, sign in again, navigate to `https://calendar.google.com/`
and `https://mail.google.com/`, leave both tabs open, and re-run the driver. Nothing in the driver
or the container signs in for you, and the container keeps running throughout.

A signed-out browser redirects both URLs to `workspace.google.com`, so a run against a container
whose burner has never signed in, or whose earlier tabs redirected before sign-in, reports
`no-calendar-target` or `no-mail-target` and exits 2.
