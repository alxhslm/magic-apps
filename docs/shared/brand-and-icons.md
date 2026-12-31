# Brand and icons

Magic Apps has no app of its own, so the shared mark is the star both app icons carry on the shared
indigo ground, drawn in `website/src/assets/suite.svg`. It is the marketing site's favicon and social
image. Each app adds its own artwork on top.

## Two marks

- **Magimail: the envelope.** A generic postal envelope with thin seams, a crimson outline and a
  golden star at the top left. The star sits top left because macOS draws the dock badge top right.
  Never reintroduce Gmail's trade dress: no thick red pillars, no thick red "V" folds forming "M".
  `build/icon.svg` carries the invariant as comments.
- **Magical: the calendar.** A ring-bound calendar page on the indigo field, with a magic wand from
  the left and sparkles at its tip. `apps/magical/build/icon.svg`.

## Artwork in code

Both marks live in `packages/swift-brand`, the shared Swift package the native dylibs and widget
extensions link. `MarkArtwork.swift` holds one definition per mark and the one rasteriser;
`BrandMarkKind` picks a mark, and `MenuBarGlyph` and `BrandMark` choose a width and whether it is a
template image, so every surface draws the same mark.

Each app binds its mark once in `BrandArtwork.swift`; the status-item rules are in
[`menu-bar.md`](menu-bar.md). The envelope's outline is open where the star sits, so moving one means
moving the other.

The box is 36 × 30 because that is the mark in device pixels: 18pt wide on a Retina display. A widget
is drawn in an extension and receives the artwork as pixels; flattening asks the SVG for a bitmap
without naming a size and gets the box back. A smaller box draws a soft envelope in the widget.

## Glyph grid

- **One box unit is one device pixel.** Marks are 18pt wide, 36 device pixels on a Retina display, so
  both boxes are 36 across and heights are whole numbers: 30 for Magimail, 39 for Magical. Keep
  Magical under 22pt: a box past 44 shrinks the whole glyph.
- **Straight runs sit on whole units with an even `stroke-width`.** Both use 2, and every horizontal
  and vertical coordinate is an integer. Diagonals and curves keep the weights they were drawn with.
- **Boxes centre on the mark's body, not the whole artwork.** AppKit centres the frame, transparent
  margins included, and both marks hang a star off the top-left. The body is the envelope outline and
  the calendar card without its rings.
- **Settle apparent size by looking**, at true size and blurred, not by measuring.

## Icon pipeline

- **Source of truth**: `apps/magimail/build/icon.svg` and `apps/magical/build/icon.svg`.
- **Generation**: `tools/build-icons.sh <app>` rasterises the SVG into `build/icon.iconset` and
  compiles `build/icon.icns`. Both `build-app.sh` scripts and the screenshot pipeline call it.
- **macOS 26 icon styles**: `tools/generate-icon-composer.mjs` cuts the SVG's `data-layer="backdrop"`
  and `data-layer="mark"` groups into a full-bleed 1024 `build/AppIcon.icon`, and `actool` from Xcode
  26 compiles it to `build/Assets.car`. The bundle ships `Assets.car` beside `icon.icns` and sets
  `CFBundleIconName`; a legacy `.icns` alone gives only the Default look, which is why the Dark, Clear
  and Tinted styles did nothing before. Sonoma and Sequoia ignore the catalog and draw the `.icns`.
  Dark and Mono (`tinted`, what Clear and Tinted read) are second and third renders of the mark,
  built from `-dark`/`-mono` gradients and `data-*-fill`/`data-*-stroke` overrides in the SVG. The
  backdrop carries blurred silhouette copies behind the envelope, card and hat as a rim glow. Two
  engine quirks the document depends on: Icon Composer 1.2 stacks the first group on top, so Mark
  precedes Backdrop; and CoreSVG only applies a blur when the filter is on the shape, not a group
  wrapper.
- **Apple's grid and shadow**: the `.icns` generator scales the SVG's 448-of-512 body onto 824 of
  1024 and casts the template shadow, measured from Mail, Notes and Reminders. Magical's Dock tile
  carries the same treatment in [`../magical/dock-icon.md`](../magical/dock-icon.md).
- **Magical's Dock tile reads the SVG** rather than embedding it: `icon.svg` ships verbatim as
  `Contents/Resources/icon.svg`. See
  [`../magical/dock-icon.md#the-artwork-at-runtime`](../magical/dock-icon.md#the-artwork-at-runtime).
- **Website**: `astro.config.mjs` copies `icon.svg`; `src/assets/suite.svg`, the `--velvet*` tokens
  in `site.css`, the docs theme and the inline brand marks carry the same light stops.
  `src/assets/envelope.svg` and `hero-art.svg` are hand-maintained and change with the artwork.
- **Nothing is drawn over the squircle's edge.** Both marks end at the body; the template shadow
  separates them.

## Dock tile

- **The dock tile is drawn in-process.** An `NSView` on `dockTile.contentView` renders with AppKit,
  Core Graphics and Core Text, crisp at every scale, rather than rasterising a bitmap through
  `app.dock.setIcon()`. Magical's date tile, midnight rollover and badge are in
  [`../magical/dock-icon.md`](../magical/dock-icon.md).
- **Badge only what needs triage.** A dock badge counts unanswered meeting invites and unread inbox
  items, never completed or scheduled events.
