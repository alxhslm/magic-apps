# Menu bar status item and popover

Both apps put a status item in the menu bar, and both open a native popover from it. The mechanism is
shared; what each app shows in the popover is not. Magimail's unread feed is in
[`../magimail/menu-bar.md`](../magimail/menu-bar.md), Magical's agenda in
[`../magical/menu-bar.md`](../magical/menu-bar.md).

## Status item and the popover run in the app process

The `NSStatusItem` and its `NSPopover` are created by the native addon inside the Electron main
process, not by the Swift helper. The main process serialises the state the item and popover need
into one tray payload and hands it straight to the addon, which calls
`MenuBarController` in the dylib it loaded:

```mermaid
flowchart LR
    Main["Main process (poller)"] -->|trayUpdate| Dylib["Native dylib → MenuBarController"]
    Dylib --> Item["NSStatusItem title"]
    Dylib --> Popover["NSPopover → TrayPopoverView"]
    Popover -->|setTrayCallback| Manager["menubar-manager"]
```

**Which process creates the item is what macOS files it under.** Menu bar managers such as Bartender
and Thaw key an app's items by bundle identifier, and on macOS 27 a status item made by a bare helper
binary in `Contents/MacOS` is recorded as a path-keyed `adhocBinary` instead. It is missing from
Bartender's layout list, or concealed by Thaw, with no setting that fixes it. The helper cannot be
nested as an `.app` to dodge that: it shares the app's bundle identifier deliberately (see
[`notifications.md`](notifications.md#bundle-identity)), and a nested bundle would be a second app
called `MagimailHelper`.

Opening the popover never waits on a request, because everything it shows arrives in the push. The
helper no longer holds a tray at all, so a helper that is missing or has crashed, as it is under
`pnpm run dev`, leaves the item in place; an addon that will not load leaves it absent, which is a
packaging failure rather than a runtime one.

The events the popover raises reach the manager through `setTrayCallback`, as the JSON-RPC method and
its params, the same pair the helper's pipe used to carry. `createTray`, `destroyTray`,
`pushTrayMessages` and `pushTrayVerificationCode` in `apps/*/src/native-addon.ts` are the whole of
the JavaScript side of that.

`MenuBarStatusItem` in `HelperUI` owns the `NSStatusItem`. Its renderer returns the button's image and
the title to use if no image can be made, and takes the scale and appearance as arguments so neither
controller resolves them. An `NSView` inside the button calls the renderer when the item joins a
window, when the bar's appearance changes, and when the backing scale changes.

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
