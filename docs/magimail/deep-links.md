# Deep links

Magimail handles custom URL schemes via `magimail://` and system `mailto:`. The shared protocol
registration, cold-start buffering, and second-instance architecture are documented in
[`../shared/deep-links.md`](../shared/deep-links.md).

A cold launch from one of these links opens the account the link names; without a link the last active
account is restored. See
[`../shared/deep-links.md#cold-launch-account-selection`](../shared/deep-links.md#cold-launch-account-selection).

## Route taxonomy

| Route                        | Parameters                              | Action performed                                                                      |
| :--------------------------- | :-------------------------------------- | :------------------------------------------------------------------------------------ |
| `magimail://inbox`           | `account`                               | Focuses main window and switches to account inbox.                                    |
| `magimail://snoozed`         | `account`                               | Opens Snoozed mailbox.                                                                |
| `magimail://sent`            | `account`                               | Opens Sent. Also `drafts`, `starred`, `snoozed`, `spam`, `trash`, `all`, `important`. |
| `magimail://label/<name>`    | `account`                               | Opens a label; nested labels keep their slashes.                                      |
| `magimail://category/<name>` | `account`                               | Opens a category.                                                                     |
| `magimail://thread/<id>`     | `account`, `action`, `popout`           | Opens the thread, or triages it where `action` specifies.                             |
| `magimail://search`          | `q`, `query`, `account`                 | Runs Gmail search query or focuses search in target view.                             |
| `magimail://compose`         | `account`, `to`, `su`, `body`, `popout` | Launches compose pop-out or triggers in-window compose.                               |
| `magimail://navigate`        | `url`, `account`                        | Navigates the account's view to an arbitrary Gmail URL.                               |
| `magimail://share`           | `files`, `text`, `url`, `to`, `su`      | Opens compose window and synthesises file drop attachment.                            |

### Inbox (`magimail://inbox`)

Focuses the main window and activates the specified account:

```text
magimail://inbox?account=work-account
```

If `account` is omitted, the currently active account remains selected.

### Thread navigation and triage (`magimail://thread/<id>`)

Opens a specific thread or executes a triage action on it:

```text
magimail://thread/18fa24b91ac051?account=work-account&action=open
```

- **`action`**: Defaults to `open`. Accepts `open`, `archive`, `trash`, `markRead`, and `markUnread`.
- **`popout`**: `1` opens the thread in Gmail's conversation popout, on the target account's
  partition, and leaves the account view's route alone. Omitted or `0` opens it in the account view.
  Triage actions ignore it, because they open nothing.
- **Focus behaviour**: Only `open` focuses a window. Triage actions execute in the target account view
  without raising or focusing the window, allowing non-disruptive background triage from scripts or
  shortcuts.
- An unrecognized action is logged and ignored rather than falling back to `open`. An unrecognized
  `popout` value is logged and the route's default used.

### Search (`magimail://search`)

Navigates the target account to a Gmail search query:

```text
magimail://search?q=from%3Aboss%20is%3Aunread&account=work-account
```

- **`q`** or **`query`**: Search terms to execute. Loads `https://mail.google.com/mail/u/0/#search/<query>`.
- If `q` is empty or omitted, Magimail switches to the account (if specified) and focuses the search field
  in the active view.

### Compose (`magimail://compose`)

Activates email composition:

- With `account`: switches to the account and triggers the in-window compose shortcut or detached compose.
- Without `account`: prompts with the native compose account picker.
- **`popout`**: `1` opens the compose window. Omitted or `0` composes in the account view.
- Web mailto templates (`mail.google.com/mail/?extsrc=mailto&url=mailto:...`) unpack automatically into pre-filled compose fields (`to`, `subject`, `body`, `cc`, `bcc`).

### Query permalinks (`?th=...`)

Print views (`?view=pt&th=...`), popout views (`?view=cv&th=...`), and direct query permalinks (`?th=...`) are detected when no hash fragment is present and routed directly to `magimail://thread/<id>` rather than loading raw webmail.

### Gmail's scheme (`googlegmail://`)

Gmail for iOS declares `googlegmail://`, and Magimail claims it, so a conversation link shared from a
phone opens here. The scheme has two routes, and they disagree about where the route sits: the
conversation is in the authority and compose is in the path.

| Gmail's link                                                                      | Magimail route                                       |
| :-------------------------------------------------------------------------------- | :--------------------------------------------------- |
| `googlegmail://conversation/?conversationID=thread-f:<id>%7Cmsg-f:<id>&account=…` | `magimail://thread/thread-f:<id>?account=…`          |
| `googlegmail:///co?to=&cc=&bcc=&subject=&body=`                                   | `magimail://compose?to=&cc=&bcc=&su=&body=&popout=1` |
| `googlegmail://`                                                                  | `magimail://inbox`                                   |

- The `msg-f:` half of a conversation id names one message inside the thread. Gmail's web router
  cannot parse the pipe and only the thread is a route, so the message half is dropped.
- The iOS route calls the subject `subject` and Gmail's web form calls it `su`. Magimail's compose
  route reads either, so the link is normalised to `su`.
- A compose link that carries any field is translated to `popout=1`. In-window compose is Gmail's own
  box, opened empty by clicking Compose, and no route fills it, so the fields would be dropped. A form
  with nothing in it stays in the account's view, where a blank compose belongs. `mailto:` with fields
  opens the pop-out for the same reason.
- `account` is an address, resolved by internal id or verified email like every other route. `huid`
  is a hash of the account rather than the account, and `authuser` is an index into the browser's own
  sign-in list, so neither names an account here and both are ignored.
- A conversation id that is not one of Gmail's forms drops the link, as does a route the app does not
  know. Neither falls back to `magimail://navigate`, because the id would be untrusted text in an
  authenticated view.

### Share Extension (`magimail://share`)

Invoked by the macOS Share extension (`MagimailShare.appex`) to hand staged attachments and shared text to
Electron Main. See [`share-and-handlers.md`](share-and-handlers.md) for full payload specification and file
security checks.

### Navigation and Calendar Source (`magimail://navigate`)

Navigates an account's WebContentsView to an authorized Gmail URL (`mail.google.com` or `gmail.com`).

```text
magimail://navigate?url=https%3A%2F%2Fmail.google.com%2Fmail%2Fu%2F0%2F%23settings%2Flabels&account=work-account
```

When `url` points to a calendar event source link (`extsrc=cal` and `plid=...`), Magimail does not render
the standalone card webview into the main window. Instead, it resolves the `plid` token in the background,
extracts the real thread ID, and routes the main window directly to `#inbox/<threadId>`. If resolution fails
or times out, the resolver window is cleanly destroyed without popping up extra windows.

## Outbound links

External links clicked in email bodies, detached thread views, and compose popouts are intercepted by
`setWindowOpenHandler` and `will-navigate` in `accounts-manager.ts` and `compose.ts`. Magimail unwraps
Google tracking redirectors via `@magic-apps/core`, rewrites Zoom and Microsoft Teams meeting links to
native desktop schemes (`toNativeMeetingUrl`), and checks LaunchServices via `hasApplicationForUrl`.
When the client is installed it opens in the desktop app directly; otherwise it opens in the chosen
browser and account profile without the system's "no application is set" dialog. See
[`../shared/third-party-links.md`](../shared/third-party-links.md).
