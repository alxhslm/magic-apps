# Live canary on a headless box

The calendar wire canary runs on a headless Linux box against a Chromium container that holds one
burner account's signed-in session. `tools/live-canary/harness.mjs` drives that browser over CDP and
runs the checks in `tools/wire-canary-core.mjs`, which are the same checks the Magical-app driver
runs.

```mermaid
flowchart LR
    H["harness.mjs on the box"] -->|"CDP, 127.0.0.1:9222"| R["cdp-relay.py, container port 9223"]
    R -->|"127.0.0.1:9222"| C["Chromium, profile in /config"]
    V["Selkies web VNC, 127.0.0.1:3001"] --- C
    Y["your browser over an SSH tunnel"] -->|"https://127.0.0.1:3001"| V
```

## Start and stop

```bash
docker compose -f tools/live-canary/compose.yaml up -d
docker compose -f tools/live-canary/compose.yaml stop
docker compose -f tools/live-canary/compose.yaml down
```

`up -d` starts Chromium at `https://calendar.google.com/`. Wait for that page to load before running
the harness: `docker compose -f tools/live-canary/compose.yaml logs chromium` shows the relay's
startup line a few seconds before the browser is up.

`stop` keeps the container and its signed-in profile, and `down` removes the container and the
network while keeping the profile volume. `down -v` also deletes the profile, so the burner account
has to sign in again.

## How the CDP port reaches Chromium

Chromium 156 accepts `--remote-debugging-port` but listens only on loopback; `--remote-debugging-address`
was removed from Chromium, and setting it is silently ignored. A Docker port publish arrives on the
container's bridge address instead, so the published port cannot reach Chromium directly.

`tools/live-canary/cdp-relay.py` listens on `0.0.0.0:9223` inside the container and forwards each
connection to `127.0.0.1:9222`. Compose mounts it and starts it from `/custom-cont-init.d` before the
desktop session launches Chromium, and publishes it as `127.0.0.1:9222:9223`. Nothing reaches
Chromium's own port from outside the container.

The relay carries bytes in both directions and reads none of them. Chromium echoes the `Host` header
into the `webSocketDebuggerUrl` of `/json/list`; the harness still rewrites that URL's host onto the
endpoint it listed from, so a browser reached under any other name or port opens its socket where the
list came from.

## First-time burner sign-in

The web VNC is bound to the box's loopback, so reach it through an SSH tunnel:

```bash
ssh -L 3001:127.0.0.1:3001 <user>@<box>
```

Open `https://127.0.0.1:3001`, accept the self-signed certificate, and sign in with the burner
account at `https://calendar.google.com/` in the container's Chromium. Wait for the calendar grid to
appear and leave that tab open. Signing in happens only here, in a person's browser at the VNC; the
harness neither signs in nor opens the calendar page itself.

The image streams a whole desktop, including a terminal with passwordless root inside the container.
That is why the web VNC is published on loopback only and reached through the tunnel, and it is why
the burner account is the only account that ever signs in there.

> [!WARNING]
> The `live-canary_chromium-config` volume holds the burner account's session cookies, so treat it as
> a secret. Do not copy it into the repository, a backup or another machine. Delete it with
> `docker compose -f tools/live-canary/compose.yaml down -v` when the burner account changes or the
> box is retired.

The burner account is a real Google account, so its address stays out of tracked files, commit
messages and the docs; `pnpm run privacy` refuses a non-synthetic address.

## Run the harness

The checks load Magical's production decoder from its build, so build it first:

```bash
pnpm --filter @magic-apps/core run build
pnpm --filter magical run build
node tools/live-canary/harness.mjs
```

`--endpoint <url>` points at another CDP endpoint (default `http://127.0.0.1:9222`), `--target <match>`
picks the page target by a substring of its title, and `--range <days>` sets the event range (default
`14`). `--help` prints the same list.

The harness prints the core's check table and one closing outcome line, then exits with the core's
code:

| Exit | Reason                 | What it means                                                                 |
| :--- | :--------------------- | :---------------------------------------------------------------------------- |
| 0    | `passed`               | Every check passed against the signed-in feed.                                |
| 1    | `failed`, `http-error` | A check failed, or the answer was not a feed; compare it with the decoder.    |
| 1    | `json-parse`           | The answer was not JSON, so no check could run on it.                         |
| 2    | `auth-expired`         | The request reached Google without a signed-in session. Sign in again.        |
| 2    | `cdp-unreachable`      | Nothing answered CDP; the container is stopped or Chromium is still starting. |
| 2    | `no-calendar-target`   | The container's browser has no `calendar.google.com` page open.               |

The harness keeps the canary's privacy properties. The feed stays in memory, nothing is written to
disk, and only array lengths, index positions and data types are printed: no event titles, attendees
or meeting links.

## Re-authenticating

A run that exits 2 with `[AUTH EXPIRED]`, or reports that the browser has no calendar page open while
the container has been running for weeks, means the burner session has expired or been signed out.
Open the web VNC through the tunnel, go to `https://calendar.google.com/` and sign in again, leave
the calendar tab open, and re-run the harness. Nothing in the harness or the container signs in for
you, and the container keeps running throughout.
