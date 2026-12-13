# Deep links

Magical handles custom URL schemes via `magical://`. The shared protocol registration, cold-start
buffering, and second-instance architecture are documented in
[`../shared/deep-links.md`](../shared/deep-links.md).

A cold launch from one of these links opens the account the link names; without a link the last active
account is restored. See
[`../shared/deep-links.md#cold-launch-account-selection`](../shared/deep-links.md#cold-launch-account-selection).

## Route taxonomy

| Route                 | Parameters                                                  | Action performed                                                           |
| :-------------------- | :---------------------------------------------------------- | :------------------------------------------------------------------------- |
| `magical://event`     | `account`, `eid`, `at`, `action`, `popout`                  | Reveals the event in the calendar or executes an action.                   |
| `magical://date`      | `account`, `at`, `view`                                     | Opens Google Calendar on the specified date, in the named view.            |
| `magical://search`    | `q`, `query`, `account`                                     | Runs calendar search query or focuses search in target view.               |
| `magical://create`    | `account`, `text`, `dates`, `details`, `location`, `popout` | Opens the new event editor in a window, prefilled when fields are present. |
| `magical://tasks`     | `account`                                                   | Opens the full-screen Tasks view.                                          |
| `magical://navigate`  | `url`, `account`                                            | Navigates the account's view to an arbitrary Google Calendar URL.          |
| `magical://open`      | `account`                                                   | Surfaces and focuses the main calendar window.                             |
| `magical://subscribe` | `url`, `account`                                            | Subscribes the account to a `webcal` or `ical` calendar feed.              |
| `magical://import`    | `file`, `account`                                           | Imports a `.ics` calendar file into the account.                           |

### Event routing (`magical://event`)

Reveals a specific event or executes a response/deletion on it:

```text
magical://event?account=work-account&eid=c3RhdHVzX21lZXRpbmc=&at=2026-10-12T10:00:00.000Z&action=reveal
```

- **`eid`**: Google Calendar event identifier.
- **`at`**: ISO 8601 timestamp of the occurrence. Carried because an `eid` names an event but not where
  it sits, and revealing one means routing to its day before the chip exists to click.
- **`action`**: Defaults to `reveal`. Accepts `reveal`, `yes`, `no`, `maybe`, `delete`, and `edit`.
- **`popout`**: For `edit`, `1` opens the editor in a window and `0` or omission opens it in the
  account's view. Other actions ignore it. An unrecognized value is logged and the default used.
- **Focus behaviour**: `reveal` raises and focuses the window before clicking the event chip. `edit`
  raises and focuses the window it opens, or the account's view when it edits in place. RSVP actions
  (`yes`, `no`, `maybe`) and `delete` execute silently against the view without focusing the window, matching
  notification triage semantics.
- **Blocked reveals**: when the account's view holds an unsaved draft, Calendar will not leave the editor,
  so the event opens in an editor window of its own instead and the reveal reports `popped`. An id the
  editor will not load, a task's or a working location's, reports `failed` instead. Year and
  schedule draw no chips, so there the event is revealed by loading `/r/<mode>?eid=<eid>`; see
  [`actions.md`](actions.md#revealing-an-event).
- An unknown action is rejected rather than silently opening the event.
- **An event that will not open.** A link naming an event the account cannot place says so by the rule
  in
  [`../shared/deep-links.md`](../shared/deep-links.md#when-a-failed-link-shows-a-dialog-and-when-it-logs):
  a warning dialog naming the event. A reveal that reached the day but not the panel is the same
  failure. A day link is unaffected: it has somewhere to go.
- **A route this build does not serve.** Logged and dropped without raising a window of its own.

#### Which occurrence the `eid` names

An `eid` names one occurrence, and the grid labels each chip with the occurrence's own id, so a series
id matches no chip.

- **From Google:** the event's `webUrl` already names the occurrence, so it is used as it is.
- **Expanded from a schedule:** the occurrence inherits the `webUrl` of the record it copied, which
  names a different one. The link is rebuilt from its own slot: `<seriesId>_20260918T084000Z` timed,
  `<seriesId>_20260918` all-day.
- **A task's chip id** is not an `eid` and passes through.

Answering, deleting and completing reuse this `eventEid`, so an action and the reveal it came
from address the same occurrence.

### Date fallback (`magical://date`)

Used when an event has no resolvable `eid` or when navigating directly to a calendar day:

```text
magical://date?account=work-account&at=2026-10-12
magical://date?account=work-account&at=2026-10-12&view=week
```

Opens the calendar view on that day. Date links take only `action=reveal`.

**`view`** is the timeframe to open: `day` (the default), `week`, `month`, `year` or `agenda`. Year
and agenda carry no day in their route, so `view=year` opens the year and `view=agenda` the month.
Any other value is ignored and the day is opened. This is what `googlecalendar://r/week/…` becomes,
so a link a phone shares opens the same week here.

### Search (`magical://search`)

Navigates Google Calendar to a search query:

```text
magical://search?q=dentist&account=personal-account
```

- **`q`** or **`query`**: Search terms to execute. Loads `https://calendar.google.com/calendar/r/search?q=<query>`.
- If `q` is empty or omitted, Magical focuses the search input in the active view (or triggers the native
  search action).

### New events and tasks (`magical://create`, `magical://tasks`)

Emitted by WidgetKit widgets, the menu bar popover and cross-app links:

- **`magical://create`**: Opens the new event editor in a window and prompts for the account when there are several. With `text`, `dates`, `details`, `location` or `ctz` the event arrives prefilled. **`popout`**: omitted or `1` opens the editor in a window, and `0` uses the account view. A create link is for writing a new event rather than for looking at the account, so it opens a window unless the link asks otherwise. For an existing event, `popout` follows the `edit` action under [Event routing](#event-routing-magicalevent).
- **`magical://tasks`**: Opens the full-screen Tasks route for the account.
- **`magical://open`**: Raises and focuses the main window.
- **`magical://subscribe`** (alias `magical://webcal`): Subscribes to an external feed URL (`url` parameter). Also claims incoming `webcal://` and `ical://` URLs, driving Google Calendar's **From URL** pane (`/settings/addbyurl`) in a background view without CDP.
- **`magical://import`** (alias `magical://ics`): Imports a local `.ics` calendar file (`file` or `path` parameter, must be an absolute `.ics` path) into an account using Google Calendar's Import pane.

## Google Calendar's scheme (`googlecalendar://`)

Google Calendar for iOS declares `googlecalendar://`, and Magical claims it, so an event link shared
from a phone opens here. Every route carries the event in `eid` and the date in the path, as the web
form does.

| Google Calendar's link                                 | Magical route                                                |
| :----------------------------------------------------- | :----------------------------------------------------------- |
| `googlecalendar://event?eid=<eid>`                     | `magical://event?eid=<eid>&action=reveal`                    |
| `googlecalendar://r/day/<yyyy>/<m>/<d>`                | `magical://date?at=<yyyy>-<mm>-<dd>T00:00:00.000Z&view=day`  |
| `googlecalendar://r/week/<yyyy>/<m>/<d>`               | `magical://date?at=<yyyy>-<mm>-<dd>T00:00:00.000Z&view=week` |
| `googlecalendar://r/month/<yyyy>/<m>`                  | `magical://date?at=<yyyy>-<mm>-01T00:00:00.000Z&view=month`  |
| `googlecalendar://r/year/<yyyy>`                       | `magical://date?at=<yyyy>-01-01T00:00:00.000Z&view=year`     |
| `googlecalendar://r/agenda/<yyyy>/<m>`                 | `magical://date?at=<yyyy>-<mm>-01T00:00:00.000Z&view=agenda` |
| `googlecalendar://render?action=TEMPLATE&text=&dates=` | `magical://create?action=TEMPLATE&text=&dates=`              |
| `googlecalendar://`                                    | `magical://open`                                             |

- An `eid` anywhere on the scheme opens that event and the path is ignored, which is what iOS does.
- The view survives: a link naming `week` opens that week rather than its first day. Year and agenda
  carry no day in their route, so their path stops at the year or the month.
- `account` is honoured when a link carries one, though Google's own app ignores it on this scheme.
- A route the app does not know drops the link rather than opening the calendar.
  An event link names no account, so the account is read from the link itself:

- **`ctok`**, when a link carries it, is base64url of the account's address, so
  `YWxleEBleGFtcGxlLmNvbQ` is `alex@example.com`. It only chooses between the accounts that
  hold the calendar the `eid` names. It is a query parameter anyone can write, so one naming
  an account that does not hold the calendar is ignored rather than followed, and one naming
  no account at all leaves the shared-calendar rule below to answer.
- **The `eid`'s second field** is the calendar id with Google's own domains compacted to one
  character: `gmail.com` becomes `m`, `group.calendar.google.com` becomes `g`,
  `group.v.calendar.google.com` becomes `v`, and `import.calendar.google.com` becomes `i`. A custom
  domain is spelled out whole, so a Workspace primary keeps its full address in the field. The field
  is not a prefix of the calendar id: `alex@m` does not begin `alex@gmail.com`, and matching it as
  one finds nothing.
- The `eid` names a **calendar**, not an account. A calendar shared between two accounts carries the
  same `eid` from either, so a link to one of those cannot choose between them and the active account
  answers.

## Sharing an event

The toolbar's Share item and File > Share offer four forms for the event on screen:

| Item              | Link                                              |
| :---------------- | :------------------------------------------------ |
| **Share Link…**   | `googlecalendar://event?eid=<eid>`                |
| **Copy Link**     | the same                                          |
| **Copy Web Link** | `https://www.google.com/calendar/event?eid=<eid>` |
| **Copy App Link** | `magical://event?account=<id>&eid=<eid>&at=<iso>` |

What each form is for is in
[`../shared/deep-links.md`](../shared/deep-links.md#what-a-share-hands-out). What decides whether the
items are enabled, and which occurrence the `eid` names, is in
[`actions.md`](actions.md#sharing-an-event).

Copy App Link carries `account` and `at` as well, because it is built by `buildEventLink`, the same
function a notification banner uses. An event outside the polled window has no start time to place it,
and gets `eventLinkForEid`'s form instead: the event without `at`, which reveals it without moving to
its day first.

## Outbound links

External links clicked in Google Calendar views, event descriptions and tasks pass through `openExternalUrl`
in `links.ts`. Magical unwraps Google tracking redirectors via `@magic-apps/core` and opens the result
in the chosen browser and account profile. Meeting links (Zoom and Microsoft Teams) and Todoist tasks
and projects are rewritten to custom URL schemes; see
[`conference-links.md`](conference-links.md) and
[`../shared/third-party-links.md`](../shared/third-party-links.md).

`toTodoistAppUrl` rewrites `app.todoist.com/app/task/<id>` to `todoist://task?id=<id>` and the
project form the same way. `openTodoistLinksInApp` (General, **Open Todoist links in the Todoist
app**) is on by default; off sends those links to the browser and account profile. A missing Todoist
client falls back to the browser through `hasApplicationForUrl`, like a meeting link.
