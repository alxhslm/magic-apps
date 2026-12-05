# Menu bar status item and popover

Both apps put a status item in the menu bar, and both open a native popover from it. The mechanism is
shared; what each app shows in the popover is not. Magimail's unread feed is in
[`../magimail/menu-bar.md`](../magimail/menu-bar.md), Magical's agenda in
[`../magical/menu-bar.md`](../magical/menu-bar.md).

## Status item and the popover run in the helper

The `NSStatusItem` and its `NSPopover` both live in the Swift helper process, not in Electron. The
main process serialises the state the item and popover need into one `tray.update` push and the
helper renders from it:

```mermaid
flowchart LR
    Main["Main process (poller)"] -->|tray.update| Helper["Swift helper"]
    Helper --> Item["NSStatusItem title"]
    Helper --> Popover["NSPopover → TrayPopoverView"]
    Popover -->|tray.* events| Main
```

Opening the popover never waits on a request, because everything it shows arrives in the push. A
helper that is missing or has crashed leaves the status item absent for the run, which is a packaging
failure rather than a runtime one.

`MenuBarStatusItem` in `HelperUI` owns the `NSStatusItem`. It takes the item's name and VoiceOver label
and fixes them before the item is first drawn. Its renderer returns the button's image, the title to use
if no image can be made, and the reading for VoiceOver, and takes the scale and appearance as arguments
so neither controller resolves them. An `NSView` inside the button calls the renderer when the item joins
a window, when the bar's appearance changes, and when the backing scale changes.

## Item identity

**Each item is named once and keeps that name.** `MenuBarStatusItem` sets the name as the item's
`autosaveName` and as the button's accessibility identifier, and sets the VoiceOver label beside it. The
names are `com.alexhaslam.magimail.menubar` and `com.alexhaslam.magical.menubar`, and a test pins each
one, because renaming an item that has shipped splits it in two in a manager's list.

The constraint is macOS 27. Since Golden Gate the menu bar is a single window owned by `MenuBarAgent`, so
a menu bar manager can no longer find an item's own window and recognise it that way. It identifies the
item by the owning app's bundle identifier plus the name the app publishes through Accessibility. A name
that changes therefore reads as an item the manager has never seen: the item loses its place in the
layout and stops being moved or hidden with the rest. Managers on Tahoe and Sequoia read the same names.

Two consequences for what the item displays:

- **A reading that changes goes into the image and the accessibility value**, never into the title, the
  label or the image's description. Magimail's unread counts are the button's accessibility value and
  the item is called Magimail; Magical draws its countdown into the image and calls the item Magical.
- **The item is hidden, not removed.** `tray.destroy` sets `isVisible = false` and a later `tray.create`
  shows the same item again, because an item removed and made again is a new item to a manager. Only the
  process ending takes the item away.

The item is made by the helper process, which takes its bundle identity from the app bundle that contains
it. Judging how a manager sees the item therefore needs a build installed in `/Applications`; a
development build can be attributed differently and is not evidence either way.

## Glyph

**AppKit inverts a template image to suit the menu bar it lands in, over a light desktop, a dark
desktop or a fullscreen menu bar, and keeps only the alpha.** Rendering the brand's full-colour
artwork with `isTemplate = true` is pixel-identical to rendering a black copy of it, so neither app
keeps a black copy: both draw one `MarkArtwork` from `packages/swift-brand`, and a surface differs
only in that flag and in width. Everywhere but the menu bar the flag stays false and the image is
pinned `.renderingMode(.original)`, or SwiftUI flattens the brand's colours to a single tint.

Each app's glyph is compiled into the Swift helper binary (`MenuBarGlyph`, in
`packages/swift-brand`), so there is no external resource bundle to load it from. If vector
rasterisation fails, the status controllers fall back to a standard SF Symbol such as `envelope` or
`calendar`.

The box sizes, the glyph grid and the shared line weight are in
[`brand-and-icons.md`](brand-and-icons.md).

## Lining the glyph and the bar up with the text

A status item's title sits beside the glyph, and Magical adds an account-colour bar inline. Both sit
on the middle of the title's capitals, which is the line that makes the two menu bar items look level
with each other.

**An inline bar shares the line with the words rather than the button**, so AppKit places it from the
baseline up instead of centring it. The attachment drops it below the baseline by half the difference
between the bar's height and the font's cap height.

## Dimming on an inactive display

macOS dims the menu bar on a display that does not own the active one, but only for the content it
draws itself: a template image, or a title run that carries no colour. A run with an explicit colour,
and an inline image attachment, are drawn verbatim and stay at full strength. That is why an item whose
marks carried account colours stayed bright there while the glyph beside it greyed.

A coloured image assigned to the button does dim, so both apps draw the whole item, glyph included,
into one non-template image and leave the title empty. The system then dims all of it, colours
included. Two consequences:

- The system no longer tints the glyph, so it is drawn through the menu bar's own colour, resolved in
  the appearance of the view inside the button. That view is what notices the three inputs: the item
  joining a window, the bar's appearance changing, and a move to a display with a different scale.
  It also redraws on each title update. Before the status bar has given the item a window, the
  button's appearance is the app's, not the bar's, so `viewDidMoveToWindow` is what corrects the
  first draw.
- A run with no colour takes the menu bar's colour at drawing time, so neutral words dim with
  everything else. Account colours are fixed and keep their value.

The item's width is the glyph plus the gap plus the title's own width, so it depends on the account
count and the reading and never on the mail. The button's frame, and the popover anchored to it, stay
put as counts change.

## Sizing the status item

The status item is `variableLength`, so every item to the left of it moves whenever the title's width
changes. That matters most while someone is using the tray: marking a message read in the popover
changes the count the title reports, and the item and the popover anchored to it must not move under
the pointer.

**Make the title's width depend on something stable**, such as the account count or display mode, not
on the counts. Magimail draws one mark per account, so the count changes the mark, not the space. Its
three readings and widths are in [`../magimail/menu-bar.md`](../magimail/menu-bar.md).

A title that cannot be made stable that way can be drawn into a field of a constant width, with
whatever the reading leaves over appended as a transparent `NSTextAttachment` of the measured
difference. The reserve trails the title rather than leading it: in front it would hold the item's
width just as well, but the words would slide rightwards as the text shortened; at the end it is empty
space against the neighbouring item and nothing visible moves.

The item keeps `variableLength` rather than taking a fixed `length`. A fixed width has to fit the
longest title the mode can draw, and macOS hides menu bar extras when it needs the room for app menus,
so that width comes out of whatever else the user keeps up there.

Magical's countdown is a title that changes on its own, and how its constant width is measured and
why is in [`../magical/menu-bar.md`](../magical/menu-bar.md).

## Popover

The popover is a native `NSPopover` with `.transient` behaviour, so clicking outside dismisses it, and
it takes the system `.popover` material, which follows the light and dark appearances on its own.

The width is a constant, set both on the `NSPopover` and on the popover view's own frame. Left to
disagree, the smaller of the two wins and AppKit clips what the other asked for.

Nothing sets a height. The hosting controller is given `sizingOptions = [.preferredContentSize]`, so
SwiftUI reports the height of what it has laid out and the popover takes it:

```swift
let host = NSHostingController(rootView: view)
host.sizingOptions = [.preferredContentSize]
pop.contentViewController = host
```

- **The popover is as tall as what it holds**, rather than a fixed frame with a void under the list.
- **It follows the content while it is open**, so it grows as state arrives rather than waiting to be
  closed and reopened.
- **A long list stops at `maxListHeight` and scrolls past it.** It is the only part of the popover
  held to a height; the header, search field, banners and footer each take what they need.

A popover whose width would vary with its content measures its widest label to size the window, which
is why both apps filter by a control that costs a fixed width rather than by a segmented control that
grows with the names.
