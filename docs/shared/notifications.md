# Native notifications

Both apps post banners from the Electron main process, which already holds the app's bundle
identity. What each app announces, and when, is its own: Magimail's arrival and watermark logic is in
[`../magimail/notifications.md`](../magimail/notifications.md), Magical's alert scheduler and invite
watcher in [`../magical/notifications.md`](../magical/notifications.md).

## The app process posts the banner

Electron's `Notification` calls `UNUserNotificationCenter` from main. The delivery half is shared in
`packages/core/src/notifications.ts`: it owns the `Notification` object, the click and action wiring,
and the reference that keeps the object alive while its banner is on screen. Each app's
`notification-manager.ts` supplies the content and the actions, and routes a press back to its own
handler.

A banner's `id` is the key the app already uses. Nothing uses a trigger: the scheduler has already
waited for the exact moment, and a trigger would put that timing in two places.

`groupId` maps to `threadIdentifier`. Magimail groups by Gmail category, Magical by account, which is
the grouping Notification Center already stacks usefully.

## Authorization happens at launch

Electron requests authorization when the first `Notification` object is constructed, not when one is
shown. Calling `Notification.isSupported()` at launch constructs the presenter, so the prompt appears
before the first banner. Electron reports no result to JavaScript, so a banner posted before the user
answers is lost.

A denial cannot be undone from inside the app: macOS never prompts twice. The Notifications pane in
Settings carries a **Permissions** section whose button opens the app's page under **System Settings >
Notifications**, the only place the setting can be changed. The app cannot read the permission state,
so the section is always there.

## The page cannot post notifications

The shared session configuration denies the web `Notification` API on every Google partition. That
stops Gmail or Calendar posting a second banner for the same event.

## Withdrawing a delivered banner

`withdrawNotifications(ids)` in `packages/core/src/notifications.ts` takes back one or more delivered
banners with `Notification.remove()`, keyed by the `id` each was posted with. Because removal is by
identifier, it also reaches banners delivered before a restart. Each app owns what each id represents
and when it stops being current; see [`../magical/notifications.md`](../magical/notifications.md) and
[`../magimail/notifications.md`](../magimail/notifications.md).

## Clearing on removal

**Remove All App Data and Quit…** calls `clearAllNotifications` as its first step, before anything is
deleted. It takes back every delivered banner with `Notification.removeAll()`. There are no pending
requests to cancel and no categories to unregister: Electron creates a category per action set on the
notification that uses it. The rest of the removal is in
[`sessions-and-security.md`'s Removing an app](sessions-and-security.md#removing-an-app).

**Authorisation cannot be revoked.** macOS has no API for it, so the app's row under System Settings,
Notifications stays until the user turns it off, and the user is the only one who can. Clearing what
has been posted is the whole of what the app can do from inside itself.

## Bundle identity

`UNUserNotificationCenter` aborts without a bundle identity, which is why the process that posts the
banners has to be the app. It is: Electron main posts them, under the app's own signing identifier.
There is no second process holding the same identity, so nothing needs a `--identifier` override or a
`signIgnore` entry to keep one in line.

The signing rules and `signIgnore` are in [`building-and-signing.md`](building-and-signing.md); the
identity the widget extension needs is in [`process-model-and-ipc.md`](process-model-and-ipc.md); the
Focus filter's identity requirement is in [`focus-filters.md`](focus-filters.md).

## Buttons

macOS shows action buttons only when the app is signed and `NSUserNotificationAlertStyle` is `alert`
in `Info.plist`. Both apps set it in `electron-builder.json`. Without it the banner appears and the
buttons silently do not.

Electron builds a `UNNotificationCategory` for the action set on each notification, so an action that
cannot apply is omitted rather than disabled. macOS shows the first button as the primary action and
puts the rest behind **Options**.

Electron exposes no destructive option, so Magimail's Delete button is not red. The label and the
action are unchanged.

## Content and formatting

macOS lays a banner out as **title, then subtitle, then body**, and the order is not the order the
fields are named in. A subject therefore has to be the _subtitle_ to appear above a snippet; assigning
the snippet to the subtitle renders it above the subject and in bold, which reads as the subject being
a preview of itself.

Magimail's mapping is: sender name as title, subject as subtitle, snippet as body; when the snippet is
empty the subject moves into the body rather than being printed twice.

Magical's mapping is: an alert uses the meeting name, then `In 5 minutes · 14:30`, then the conference
provider or the location. An invitation uses the event name, then `Invitation from <organiser>`, then
when it is.

Magimail's category glyph is a build-time PNG passed as `icon`, which Electron turns into a
`UNNotificationAttachment`. It is the one channel that puts a per-notification image in the banner;
the app's own icon is always what macOS draws otherwise. A missing image posts the banner without it.

## Sound belongs to the category level

The loud level sets `silent: false` and every other level sets `silent: true`. macOS System Settings
remains the final say.

Electron's macOS delegate presents a notification with sound whenever the app is frontmost, whatever
`silent` says, so a Magimail category set to silent can sound in that one case. That is the cost of
letting Electron own the banner rather than a `willPresent` hook.
