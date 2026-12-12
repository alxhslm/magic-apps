---
title: Deep Links & Automation
description: Using the magical:// URL scheme with Apple Shortcuts, Raycast, Alfred, and where external links open.
---

Magical registers the native macOS `magical://` URL scheme, allowing you to trigger navigation, open the new event composer, search events, or RSVP to meetings from Apple Shortcuts, Raycast, Alfred, or terminal scripts.

:::tip[Links shared from a phone]
`googlecalendar://` is the recommended scheme for most users. It is the one Google Calendar for iOS declares, so a link on it opens on a phone and on the Mac. For an RSVP, an edit, a delete, a search or a feed subscription, use `magical://`.
:::

## Google Calendar links

Magical supports the same `googlecalendar://` scheme used by the Google Calendar iOS app.

| What it does             | `googlecalendar://` link                               |
| :----------------------- | :----------------------------------------------------- |
| Open a day               | `googlecalendar://r/day/2026/11/5`                     |
| Open a week              | `googlecalendar://r/week/2026/11/5`                    |
| Open a month             | `googlecalendar://r/month/2026/11`                     |
| Open a year              | `googlecalendar://r/year/2026`                         |
| Open the agenda          | `googlecalendar://r/agenda/2026/11/5`                  |
| Open an event            | `googlecalendar://event?eid=<eid>`                     |
| Create a prefilled event | `googlecalendar://render?action=TEMPLATE&text=&dates=` |
| Open Magical             | `googlecalendar://`                                    |

An `eid` is the event, and a link that carries one opens it whichever view the path names. Without an `eid`, `day`, `week`, `month`, `year` and `agenda` open that day in that view. `account=<email>` is honoured, and any other parameter is ignored.

## Magical links

Magical also supports its own more powerful `magical://` scheme, which only works on the Mac. That makes it more useful for automation and power users.

| URL Pattern           | Parameters                                                  | Description                                                                                                        |
| :-------------------- | :---------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------- |
| `magical://open`      | `account`                                                   | Brings the main Magical calendar window to the front.                                                              |
| `magical://navigate`  | `url`, `account`                                            | Navigates the calendar view to a specific Google Calendar or Tasks URL.                                            |
| `magical://create`    | `text`, `dates`, `details`, `location`, `account`, `popout` | Opens the new event in a window, or in the account view with `popout=0`; prefilled when fields are present.        |
| `magical://tasks`     | `account`                                                   | Opens the full-screen Tasks view.                                                                                  |
| `magical://date`      | `at`, `account`, `view`                                     | Navigates the calendar to a date, in the named view (default `day`).                                               |
| `magical://search`    | `q` or `query`, `account`                                   | Searches events and meetings across your schedules.                                                                |
| `magical://event`     | `eid`, `account`, `action`, `at`, `popout`                  | Focuses an event, opens its editor, or executes an RSVP action (`reveal`, `edit`, `yes`, `no`, `maybe`, `delete`). |
| `magical://subscribe` | `url`, `account`                                            | Subscribes to an external `webcal://` or `ical://` calendar feed in the background.                                |
| `magical://import`    | `file`, `account`                                           | Imports a `.ics` calendar file into the designated account.                                                        |

:::tip[Targeting accounts by id or email]
The `account` parameter accepts either an internal account identifier (such as `account=personal`) or the account's email address (such as `account=alex@company.com`). If omitted or if no account matches, Magical targets the currently active account.
:::

:::tip[Popped-out event editors]
Use `popout=1` with `magical://create` or an `action=edit` event link to open the editor in its own window. A `create` link already defaults to a window, so `popout=0` is what asks for the account view.
:::

:::tip[Headless background RSVPs]
When a meeting link carries an RSVP action (`action=yes`, `action=no` or `action=maybe`), Magical records your response in the background without raising the main window. It is the same answer a banner gives; [Meeting Alerts & Invitations](/help/magical/notifications/) covers what happens to the invitation afterwards.
:::

## Examples

### Open New Event Composer

```sh
open "magical://create"
```

With event fields, the composer opens prefilled:

```sh
open "magical://create?text=Standup&dates=20261105T090000Z/20261105T091500Z&location=Room"
```

### Open Google Tasks

```sh
open "magical://tasks"
```

### Jump to a Specific Date

```sh
open "magical://date?at=2026-11-01"
```

### Accept an Invitation Headlessly

```sh
open "magical://event?eid=abc123xyz&action=yes&account=work"
```

### Edit an Event in Its Own Window

```sh
open "magical://event?eid=abc123xyz&at=2026-11-05T09:00:00Z&action=edit&account=work&popout=1"
```

### Open a Prefilled Event in a Window

```sh
open "magical://create?text=Standup&dates=20261105T090000Z/20261105T091500Z&account=work&popout=1"
```

### Search Upcoming Meetings

```sh
open "magical://search?q=Dentist"
```

### Subscribe to a Calendar Feed in the Background

```sh
open "magical://subscribe?url=https%3A%2F%2Fexample.com%2Fcalendar.ics&account=work"
```

Magical also handles system `webcal://` and `ical://` URLs clicked in browsers or mail clients once enabled in **Settings → General**:

```sh
open "webcal://example.com/fixtures.ics"
```

### Import a Calendar File

```sh
open "magical://import?file=%2FUsers%2Falex%2FDownloads%2Fmeeting.ics&account=work"
```

## When a link does not work

If you open an event link from another app and the event will not load, Magical tells you which one it
could not open. That is the only case it interrupts for.

A link with a typo in it, or one naming something this version of Magical does not handle, is logged
and ignored. Opening the link brings the app forward, which macOS does for any link naming one of
its own schemes, but it does not move the view. Magical's **Collect Diagnostics** in Settings attaches
that log, so a link that quietly failed can be reported without reproducing it.

## Using Deep Links in Automations

### Apple Shortcuts

1. Open the **Shortcuts** app on macOS.
2. Create a new shortcut and add the **Open URL** action.
3. Enter your formatted `magical://` link (such as `magical://create`).
4. Bind this shortcut to a global hotkey or macOS menu bar item.

### Raycast & Alfred

- In **Raycast**, create a **Quicklink** with the URL `magical://search?q={query}` to query Google Calendar instantly from your launcher.
- In **Alfred**, create a keyword trigger to launch `magical://create`.

## Opening Links

Event descriptions and Google Tasks frequently include links to external tools such as Todoist, Notion, Linear, Figma, or Slack.

Magical strips Google's redirect prefix before routing a link, then opens it in the browser chosen in **Settings → General → Opening links**, in the Chromium profile for the account it came from. Todoist task and project links open in the Todoist app when it is installed; turn off **Open Todoist links in the Todoist app** to keep them in the browser. See [Settings Reference](/help/magical/settings/#opening-links).

:::tip[Gmail links open in Magimail]
When [Magimail](/help/magimail/getting-started/) is installed, Gmail links (inbox, threads, compose drafts, search, snoozed, and automated flight/reservation event sources) clicked inside Magical automatically open in Magimail rather than in a web browser tab.
:::

:::tip[Video conference calls]
Meeting links for Zoom and Microsoft Teams also open in their native desktop apps when installed. If you prefer to join meetings in your browser, turn on **Always open calls in the browser** in **Settings → Notifications**. See [Settings Reference](/help/magical/settings/).
:::
