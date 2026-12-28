# Canary box

The live canary runs on a headless Linux box against a Chromium container that holds one burner
account's signed-in session. `tools/canary-box/run.mjs` drives that browser over CDP and runs seven
checks: the calendar wire check in `tools/canary/calendar-sync.mjs`, which is the same set the
Magical-app driver runs; Magical's own calendar request and its recurrence expander, in
`calendar-poller.mjs` and `calendar-recurrence.mjs`; the invitation and link shapes in
`calendar-invites.mjs`; the Google Tasks read in `calendar-tasks.mjs`; the Gmail Atom feed check in
`gmail-atom.mjs`; and the category sub-feeds in `gmail-categories.mjs`.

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
- **Calendar poller** drives an actual `CalendarPoller` with a fetch that runs inside the
  signed-in page, so the request body the app itself sends is the one Google answers. It checks the
  body the poller built (its own client label, its capability block and the calendars it names),
  that Google accepted it, that the production decoder read the answer, and that the
  `secondarycalendars` RPC the poller calls first still parses.
- **Recurrence expansion** hands the decoded live payload to
  `expandRecurringEvents` from `calendar-recurrence.ts`. It checks that the expander runs, that
  every event it emits has an id, two instants and falls in the window, that a standalone event
  comes through unchanged, that no occurrence is emitted at a slot the series' own schedule never
  listed, and that an occurrence an `EXDATE` rule excludes is not emitted.
- **Invitations and links** reads the conference link, the guest list, the account's own answer and
  the `eid` of whatever events the window holds, through `unwrapRedirectors` and the event-link
  readers. It skips each shape the window did not carry rather than passing it.
- **Google Tasks** drives `TasksPoller` with the request made inside the calendar page: a
  `SAPISIDHASH` signed over the session's `SAPISID` cookie, the account's Gaia ID and the page's API
  key. It checks the signed headers the poller built, that Google answered the request, and that the
  decoder read the answer.
- **Gmail Atom** asks the signed-in mail page for `/mail/feed/atom` and reads it with Magimail's
  production poller. It checks that the feed carries a readable `fullcount`, that each entry
  resolves a message id, and that the entry's fields and its id-to-thread-id mapping match what the
  app reads. It drives the poller's pure parser rather than an `AtomFeedPoller` instance, so no
  atom-state file is written and no seen ids are tracked.
- **Gmail categories** asks the same mail page for the main feed and each category sub-feed the
  poller reads, at the addresses `categoryFeedUrl` in `atom-poller.ts` returns. It checks that every
  sub-feed answered with a readable `fullcount` and that its ids resolve, and it runs the
  production `resolveMessageCategory` over the two sets. A category the inbox holds no unread mail
  in is skipped rather than passed, and the classification is skipped when a sub-feed failed to
  answer, which is also when the poller withholds it.

The feeds have to be asked from the pages that own them: Google answers the Atom feed same-origin
only, a request from the calendar page fails on CORS, and the Tasks RPC is signed over
`calendar.google.com` and needs that origin's cookies. Every check attaches to a page already open in
the container's browser and never opens one itself.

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

The Magical build carries the entries the calendar checks drive: `calendar-decoder.js`,
`calendar-recurrence.js`, `calendar-poller.js`, `tasks-poller.js` and `event-links.js`. Magimail's
`atom-poller.js` carries the category addresses, the parser and the resolver the category check
reads.

`--endpoint <url>` points at another CDP endpoint (default `http://127.0.0.1:9222`), `--target <match>`
picks each check's page target by a substring of its title, and `--range <days>` sets the event range
(default `14`). `--help` prints the same list. An endpoint on another host is refused unless
`--allow-remote-endpoint` is passed, because reaching a CDP endpoint means controlling the browser
behind it.

The driver prints each check's table, a closing line counting what every check ran and skipped, one
line of the same counts per check, then the combined outcome, and exits with the combined code. A
failure in any check fails the run, and a check that never reached a signed-in page exits 2 unless
another check failed:

| Exit | Reason                 | What it means                                                                                     |
| :--- | :--------------------- | :------------------------------------------------------------------------------------------------ |
| 0    | `passed`               | Every check passed against the signed-in feeds.                                                   |
| 1    | `failed`, `http-error` | A check failed, or a feed answer was not the feed; compare it with the app's parser.              |
| 1    | `json-parse`           | The calendar answer was not JSON, so no check could run on it.                                    |
| 2    | `auth-expired`         | A request reached Google without a signed-in session. Sign in again.                              |
| 2    | `restricted`           | Google refused the endpoints for this account, so the request says nothing about the wire format. |
| 2    | `rate-limited`         | Google answered HTTP 429; nothing about the feed is known either way.                             |
| 2    | `transport-error`      | A request made from the signed-in page never reached Google.                                      |
| 2    | `cdp-unreachable`      | Nothing answered CDP; the container is stopped or Chromium is still starting.                     |
| 2    | `cdp-socket`           | A page socket never opened or stopped answering: the relay or browser is stuck.                   |
| 2    | `no-calendar-target`   | The container's browser has no `calendar.google.com` page open.                                   |
| 2    | `no-mail-target`       | The container's browser has no `mail.google.com` page open.                                       |

An unseeded burner calendar and an inbox with nothing unread both pass with skips. The envelope and
index checks run on any signed-in session, so the run exits 0 while the `Coverage:` checks read
`skip`, and the closing lines say how many checks each feed skipped. A pass on a calendar with
nothing seeded in it, or an inbox holding no unread mail, says the feeds still decode, not that
their features were exercised. The checks that need seeding name what to seed: a recurring series
for the expander's series and exclusion rows, a video meeting or an invitation for the conference
and RSVP rows, a task for the Tasks rows, unread mail in a category for the category rows. Seed the
four scenarios the `running-the-canaries` skill names, and leave unread mail in the burner inbox,
before reading a run as coverage.

The driver keeps the canary's privacy properties. Every feed stays in memory, nothing is written to
disk, and only counts, array lengths, index positions, data types and field names are printed: no
event titles, attendees or meeting links, and no message subjects, senders, snippets or addresses.
The Atom check drives the poller's pure parser rather than a poller instance, so it persists no
state. The driver prints no page target titles either, since Google puts the signed-in account's
address in them; a run names a page by its URL host, and `--target` matches a title without
printing it.

The Tasks check reads the session's `SAPISID` cookie over CDP, because the request it signs needs
the value. It is held in a local variable for the length of one request and never printed, written
to disk or put in an error message. The Gaia ID and the page's API key are read inside the page by
shape, so `initialdata` and the account's address never enter the driver, and the poller is driven
without the account's address so nothing here reads it either.

## Re-authenticating

A run that exits 2 with `[AUTH EXPIRED]`, or reports that the browser has no calendar or mail page
open while the container has been running for weeks, means the burner session has expired or been
signed out. Open the web VNC through the tunnel, sign in again, navigate to `https://calendar.google.com/`
and `https://mail.google.com/`, leave both tabs open, and re-run the driver. Nothing in the driver
or the container signs in for you, and the container keeps running throughout.

A signed-out browser redirects both URLs to `workspace.google.com`, so a run against a container
whose burner has never signed in, or whose earlier tabs redirected before sign-in, reports
`no-calendar-target` or `no-mail-target` and exits 2.
