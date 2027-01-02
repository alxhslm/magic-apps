# Principles

The rules both apps are built on. Each one settles a decision that would otherwise be re-decided
per feature, and each names the document that holds the mechanism.

## No servers

Mail and calendar data move between the Mac and Google and nowhere else. The project runs no
backend: no account system of ours, no telemetry, no relay for notifications. Anything that would
need a server is out of scope. See [`sessions-and-security.md`](sessions-and-security.md).

## A real Google session, not an OAuth token

An account is a signed-in session in its own Electron partition, not an OAuth client and a token
in a keychain. No scope is requested and nothing needs revoking, because the sign-in is the user's
own. See [`sessions-and-security.md`](sessions-and-security.md).

## Every account isolated

Each account has its own session partition, cache, widget cache and accent colour. Signing in and
out to switch is the thing this removes. See [`sessions-and-security.md`](sessions-and-security.md).

## The real Gmail and Calendar, not a clone

Google's page is the client, so features arrive the day Google ships them. The app adds nothing to
that page: inverting it for dark mode, from `apps/magimail/src/lib/dark-mode.json`, and hiding Google's own
clutter, from `apps/magimail/src/lib/css.ts`, are the only injections. A control, a panel or a view of
our own inside the page is against this rule.

## Native wherever Google doesn't draw

Every surface the app owns is AppKit or SwiftUI. The OS draws itself, so native controls track
each macOS release instead of ageing with a mockup of the last one. See
[`native-ui.md`](native-ui.md) and [`design.md`](design.md).

## Part of the system

To make the app a daily driver, it integrates deeply into macOS: the menu bar and its popover,
actionable notifications, widgets and Focus filters. It reaches other apps through the Share Sheet
and deep links, and it is the default handler for mail and calendar links. See
[`menu-bar.md`](menu-bar.md), [`notifications.md`](notifications.md), [`widgets.md`](widgets.md),
[`focus-filters.md`](focus-filters.md) and [`deep-links.md`](deep-links.md).

## Share everything above the platform boundary

Anything that is not a window, DOM injection or native addon call lives in `packages/core`, which
stays free of the DOM and runs in the main process. A behaviour both apps need is written once
there. See [`process-model-and-ipc.md`](process-model-and-ipc.md).

## Encrypt wherever possible, and store only what has to exist

Every file an app reads back is sealed under a key in the login keychain. The three files that
cannot be sealed, because the widget and App Intents extensions read them from another sandbox,
hold only what those extensions need. Logs carry anonymous information: counts, ids and account
names, never senders, subjects or snippets. See [`sessions-and-security.md`](sessions-and-security.md)
and [`logging.md`](logging.md).

## No scope creep

Magimail is a mail client and Magical is a calendar client, and neither grows beyond that: no
contacts, no third-party services. Where a third party already integrates with Google, there is no
wrapper for it; Todoist already integrates with Google Calendar natively, so there is no Todoist
API here.
