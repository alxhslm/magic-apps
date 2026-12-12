---
title: Deep Links & Automation
description: Using the magimail:// URL scheme with Apple Shortcuts, Raycast, Alfred, and where external links open.
---

Magimail registers the native macOS `magimail://` URL scheme, allowing you to trigger navigation, compose drafts, search inboxes, and execute triage actions from Apple Shortcuts, Raycast, Alfred, Stream Deck buttons, terminal scripts, or custom web links.

:::tip[Links shared from a phone]
`googlegmail://` is the recommended scheme for most users. It is the one Gmail for iOS declares, so a link on it opens on a phone and on the Mac. For triage, search, labels or pop-outs, use `magimail://`.
:::

## Gmail links

Magimail supports the same `googlegmail://` scheme used by the Gmail iOS app.

| What it does        | `googlegmail://` link                             |
| :------------------ | :------------------------------------------------ |
| Open the inbox      | `googlegmail://`                                  |
| Open a conversation | `googlegmail://conversation/?conversationID=<id>` |
| Write an email      | `googlegmail:///co?to=&cc=&bcc=&subject=&body=`   |

Every one of them takes `account=<email>` to name the account, and ignores any other parameter. A `googlegmail://` compose link that carries a field opens in its own window, because Gmail's in-window compose box cannot be filled from a link.

## Magimail links

Magimail also supports its own more powerful `magimail://` scheme, which only works on the Mac. That makes it more useful for automation and power users.

| URL Pattern                  | Parameters                                           | Description                                                                                     |
| :--------------------------- | :--------------------------------------------------- | :---------------------------------------------------------------------------------------------- |
| `magimail://inbox`           | `account`                                            | Focuses Magimail and opens the inbox for the specified account.                                 |
| `magimail://snoozed`         | `account`                                            | Opens the Snoozed mailbox view.                                                                 |
| `magimail://sent`            | `account`                                            | Opens Sent. Also `drafts`, `starred`, `snoozed`, `spam`, `trash`, `all`, `important`.           |
| `magimail://label/<name>`    | `account`                                            | Opens a custom label; nested labels keep their slashes (e.g. `label/Work/Projects`).            |
| `magimail://category/<name>` | `account`                                            | Opens a Gmail category (e.g. `category/social`, `category/updates`).                            |
| `magimail://compose`         | `to`, `cc`, `bcc`, `su`, `body`, `account`, `popout` | Opens compose pre-filled; a link with fields always opens a window.                             |
| `magimail://navigate`        | `url`, `account`                                     | Navigates the Gmail view to an arbitrary Gmail URL (or resolves calendar events to threads).    |
| `magimail://share`           | `files` (repeated), `text`, `url`, `to`              | Opens a compose window with attached files staged from Finder or external scripts.              |
| `magimail://search`          | `q` or `query`, `account`                            | Runs a search query directly in Gmail.                                                          |
| `magimail://thread/<id>`     | `account`, `action`, `popout`                        | Opens the thread, or executes an action (`open`, `archive`, `trash`, `markRead`, `markUnread`). |

:::tip[Targeting accounts by id or email]
The `account` parameter accepts either an internal account identifier (such as `account=work`) or the account's email address (such as `account=alex@company.com`). If omitted or if no account matches, Magimail targets the currently active account.
:::

:::tip[Opening a window from a link]
Use `popout=1` to open a thread or compose in its own window. Omitted or `popout=0` uses the account view. The exception is a compose link carrying fields such as `to`, `subject` or `body`: those are only filled in the pop-out, so `popout=0` is ignored and the link opens a window.
:::

:::tip[Headless background triage]
When a deep link includes a triage action such as `action=archive`, `action=trash` or `action=markRead`, Magimail applies the change in the background without opening the main window or taking focus from the app you are in.
:::

:::tip[Calendar event links open native threads]
When you click an email link inside an automated Google Calendar event (such as flight, hotel, or reservation details created from Gmail), Magimail resolves it in the background and opens the full conversation directly in your inbox, instead of showing a stripped-down web card.
:::

## Examples

### Compose an Email with Pre-filled Details

```sh
open "magimail://compose?to=team@example.com&su=Weekly%20Update&body=Hi%20team,%0A%0AHere%20is%20the%20report."
```

### Search an Account's Inbox

```sh
open "magimail://search?q=is:unread%20from:github&account=work"
```

### Archive a Thread in the Background

```sh
open "magimail://thread/18fa24b91ac051?action=archive"
```

### Open a Specific Mailbox or Label

```sh
open "magimail://sent"
open "magimail://label/Work/Projects?account=work"
```

### Open a Thread in Its Own Window

```sh
open "magimail://thread/18fa24b91ac051?account=work&popout=1"
```

### Compose in the Account View

```sh
open "magimail://compose?account=work&popout=0"
```

## When a link does not work

If you open a link from another app and the conversation will not load, Magimail tells you which one
it could not open. That is the only case it interrupts for.

A link with a typo in it, or one naming something this version of Magimail does not handle, is logged
and ignored. Opening the link brings the app forward, which macOS does for any link naming one of
its own schemes, but it does not move the view. Magimail's **Collect Diagnostics** in Settings attaches
that log, so a link that quietly failed can be reported without reproducing it.

## Using Deep Links in Automations

### Apple Shortcuts

1. Open the **Shortcuts** app on macOS.
2. Create a new shortcut and add the **Open URL** action.
3. Enter your formatted `magimail://` link (for example, `magimail://inbox?account=work`).
4. Assign a global keyboard shortcut in the shortcut details pane.

### Raycast & Alfred

- In **Raycast**, create a **Quicklink** with the URL `magimail://search?q={query}` to search Gmail directly from your command bar.
- In **Alfred**, create a **Web Search** keyword configured to open `magimail://compose?to={query}`.

## Opening Links

Emails frequently include links to external tools such as Todoist, Notion, Linear, Figma, GitHub, or Slack.

Magimail strips redirect and tracking wrappers before routing a link, then opens it in the browser chosen in **Settings → General → Opening links**, in the Chromium profile for the account it came from. See [Settings Reference](/help/magimail/settings/#chromium-profiles).

:::tip[Calendar and task links open in Magical]
When [Magical](/help/magical/getting-started/) is installed, Google Calendar links (dates, events, search, new event templates, and RSVP actions in invitation emails) and Google Tasks links clicked inside Magimail automatically open in Magical rather than in a web browser tab.
:::

:::tip[Video conference calls]
Meeting links for Zoom and Microsoft Teams open in their native desktop apps when installed. If you prefer to join meetings in your browser, turn on **Always open calls in the browser** in **Settings → General**. See [Settings Reference](/help/magimail/settings/).
:::
