---
title: Sharing
description: Sending an event out of Magical as a link, and where that link opens.
---

Magical can send the event you are looking at to another app, to someone else, or to a script. All of
it is in **File → Share**, and in the Share item in the [toolbar](/help/magical/toolbar/).

Unlike Magimail, Magical has no Share Sheet extension: nothing arrives into Magical from another app's
share menu. Sharing here is one way, out.

## Sharing an event

Open an event's details, or Google's full editor for it, then:

1. Click **Share** in the toolbar, or choose **File → Share → Share Link…**.
2. Pick where to send it: Mail, Messages, Notes, Reminders, or any other app that accepts a link.

![The macOS share sheet, opened over Google Calendar, offering to send the event to Mail, Messages, Notes and other apps](/assets/shot-share-magical.webp)

## The other three items

**File → Share → Copy Link** puts the same link on the clipboard, for pasting into another app.

**File → Share → Copy Web Link** gives you the ordinary `google.com/calendar/event?eid=…` address, for
someone who has neither app.

**File → Share → Copy App Link** gives you a link that only works on this Mac, for a Shortcut, Raycast
or a terminal. It is the one item that dims on its own: a script link has to name the event's date, and
an event Magical has not synced has none to give.

All four are dimmed until you open an event, because there is nothing to share from the calendar grid
itself. A Google Task or a working location has no Calendar page to link to, so those stay dimmed too.

When you share one instance of a repeating event, the link opens that occurrence rather than the
series, so the other person sees the same date you do.
