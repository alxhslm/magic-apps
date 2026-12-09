# Notifications posted by the app process

Both apps post banners through the Swift helper today, which is why the helper has to live in
`Contents/MacOS` and carry the app's signing identifier. Moving posting into the Electron main process
gives every banner the app's own identity, and lets the helper stop claiming one for notifications.
The helper keeps Settings, the menu bar popover and the Focus filter. The delivery contract, the
content order and the per-app categories stay as they are; what changes is the process that calls
`UNUserNotificationCenter`.

```mermaid
flowchart LR
    Manager["notification-manager.ts"] --> Post["@magic-apps/core/notifications"]
    Post --> Electron["Electron Notification"]
    Electron --> UN["UNUserNotificationCenter"]
    UN --> Banner["Banner with buttons"]
    Banner -->|click or action| Post
    Post --> Manager
    Focus["focusFilter.changed from helper"] --> Manager
```

## Delivery lives once

The half that does not differ between the apps goes in `packages/core/src/notifications.ts`, exported
as `@magic-apps/core/notifications` so a renderer import cannot pull it in. It owns the `Notification`
object, the event wiring and the reference that keeps that object alive while its banner is on screen.
Each app keeps its own manager for content, categories and the mapping from an action to what the app
does.

```ts
post({
  id,
  title,
  subtitle,
  body,
  groupId,
  silent,
  icon,
  actions: [{ text: 'Archive', kind: 'archive' }],
  onClick,
  onAction,
});
```

- **`id` is the existing key**, so `withdraw(keys)` calls `Notification.remove(keys)` and the caller
  does not learn a second identifier. No notification carries a trigger, so there is no pending
  request to cancel; every posted banner is already delivered.
- **The wrapper holds each `Notification` in a map until it closes or is withdrawn.** Electron events
  are instance events, and a garbage-collected object stops reporting the press.
- **`groupId` keeps the grouping each app has today**: the Gmail category for Magimail, the account for
  Magical. The issue's `threadIdentifier` mapping is the mechanism, not a reason to regroup what
  Notification Center already stacks usefully.
- **`actions` maps by index.** Electron emits `actionIndex`, so the manager supplies the kinds in the
  same order as the labels and reads the kind back. Electron builds a `UNNotificationCategory` for the
  action set on each notification, so an action that cannot apply is omitted rather than disabled,
  the rule the helper categories follow today.
- **Magimail's Delete loses its red styling.** Electron exposes no destructive option and creates
  every action with none, so the button reads like the others. The label and the action stay. The
  alternative is keeping the helper as the poster for one button's colour.
- **`Notification.removeAll()` is the whole of `notify.clearAll`.** Electron has no API to unregister
  the categories it created; they are keyed to the bundle that is being removed.

`hasReply` is unused: neither app has an inline reply. `closeButtonText` stays unset, so macOS uses its
own wording.

## Buttons need the alert style

macOS shows Electron's action buttons only when the app is signed and `NSUserNotificationAlertStyle` is
`alert` in `Info.plist`. Both apps add the key to `extendInfo` in their `electron-builder.json`.
Without it the banner still appears and the buttons silently do not, which is the failure this spec
exists to avoid.

The helper's bundle-identity check is deleted along with its notification code. After this change,
nothing in the helper calls `UNUserNotificationCenter`.

Development builds post under Electron's identity, so a banner can be checked under `pnpm run dev`;
buttons and the System Settings row still have to be checked on a signed install.

## Authorization at launch

Electron requests authorization when the first `Notification` object is constructed, not when one is
shown. `Notification.isSupported()` at launch is enough to instantiate the macOS presenter and put the
app in System Settings before the first banner. The request has no JavaScript result, and an alert
posted before the prompt is answered is not shown, which is the gap that matters: the first mail or
meeting of a fresh install would be the one that asks for permission and is lost.

The existing native addon fills that gap. It already runs in the main process with the app's identity,
so it gains two methods: one calls `UNUserNotificationCenter.requestAuthorization` and resolves with
`granted`, the other reads `getNotificationSettings` for the current status. `prepareNotifications()`
calls the first at launch and keeps Magical's denial dialog. The helper is not involved.

**A denied user needs a route back.** macOS never prompts twice; after a denial only System Settings
can turn notifications on, so a toggle in the app would lie. Each app's Notifications pane instead
carries a line of text with an inline link: **Notifications are turned off. Open System Settings.**
The link opens `x-apple.systempreferences:com.apple.Notifications-Settings.extension`, the same URL
the denial dialog already uses. When the status is `authorized` the line stays out of the way. It
re-reads the status when the pane appears and when the app regains focus, because the user may have
changed it while the app was in the background.

The Settings window belongs to the helper, which no longer has a notification identity to ask. Main
pushes the status to it over the existing RPC, the same way it pushes settings and accounts. The
helper renders the row and opens System Settings; it never claims a permission of its own.

This is the one thing Electron 45 does not cover. Posting, actions, withdrawal and grouping all move
without native code; requesting permission, reading its status and hearing the answer do not.

## Focus filtering moves to main

The helper currently drops a banner when the Focus filter silences every calendar holding the event,
or the account holding the mail. The decision moves into each app's notification manager, because the
banner no longer passes through the helper. The state is already in main: the helper forwards
`focusFilter.changed` for the Dock badge, the switcher and the toolbar, and both apps keep it.

The first `focusFilter.changed` after launch is a readiness barrier. A dispatch waits for it before
deciding, with a short bound, so an alert cannot slip out unfiltered because the helper's setup reply
has not arrived yet. If no state arrives within the bound, the banner posts: losing an alert is worse
than showing one during a Focus.

The filter file, the pruning rules and the helper's own use of the filter for the popover and Settings
do not move. Main does not read `focus-filter.json` a second time.

An edit to the filter is applied on the next Focus transition, not when the sheet is saved. macOS
stores the configuration and runs the extension when the Focus changes, so a filter edited while its
Focus is on keeps the previous state until the Focus is cycled. That is the extension's existing
limitation, and moving the decision to main does not change it.

## Content, sound and the icon

The title, subtitle and body mappings, the sender and subject order, the meeting lines and the stale
source mark stay exactly as they are. `subtitle` is a macOS option on Electron's `Notification`, so no
content loses a line.

Sound becomes `silent: level !== 'loud'` for Magimail and `silent: false` for Magical. Electron's
macOS delegate presents a notification with sound whenever the app is frontmost, whatever `silent`
says, so a Magimail category set to silent can sound in that one case. That is a regression from the
helper's `willPresent` hook. It is accepted because the alternative is keeping the helper as the
poster, and the case is a banner arriving while Magimail is already the frontmost app.

**`icon` does render on macOS.** Electron turns it into a `UNNotificationAttachment`, the same channel
the helper uses for Magimail's category thumbnail. Magimail therefore keeps its five category glyphs,
but as PNGs generated at build time from the same SF Symbols instead of rendered per banner in Swift.
A missing or failed attachment posts the banner without it, as the helper does today.

Magimail's Copy Code moves from `NSPasteboard` in the helper to Electron's `clipboard` module in main.
The action still copies without bringing the app forward.

## What is deleted

- `apps/magical/swift/Sources/MagicalHelperLib/NotificationController.swift`,
  `apps/magimail/swift/Sources/MagimailHelperLib/NotificationController.swift`,
  `CategoryAttachment.swift` and the helper-side notification tests.
- `packages/swift-notifications`, and the helper packages' dependency on it.
- The `notify.setup`, `notify.dispatch`, `notify.clearAll`, `alert.dispatch` and `alert.withdraw` RPC
  methods, and their routing in `main.swift`.
- The `notify.click`, `notify.action`, `alert.action` and `notify.authorization` events from the
  helper. The managers call their handlers directly instead.

`scripts/test-native-notifications.mjs` and `scripts/test-native-alerts.mjs` test the helper RPC that
is going away. They become main-process tests that post through the wrapper with a debug switch, or
are deleted if the wrapper's unit tests and the installed build cover the same ground.

## Testing

The wrapper's unit tests mock Electron's `Notification` and assert the option mapping, the action
index mapping, the withdrawal identifier and the reference lifetime. Each app's manager tests keep
their existing content tests and gain one for the Focus predicate and one for the action kind.

The part no unit test reaches is the signed bundle: the System Settings row, the buttons, the
thumbnail and the Focus suppression. Those are checked on an installed build, as the shared
notifications document already requires.
