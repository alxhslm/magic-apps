import AppKit

/// A status item's whole content drawn as one image.
///
/// macOS dims a status item on a display that does not own the active menu bar,
/// but only the parts it draws itself: a template image, or a title run with no
/// colour. A run with an explicit colour, and an inline image attachment, are
/// drawn verbatim and stay at full strength, which is why an item whose marks
/// carry account colours stayed bright there while the glyph beside it greyed.
///
/// A coloured image assigned to the button does dim, so drawing the item's
/// content here puts every part of it on the path the system dims. The cost is
/// that the system no longer tints the glyph for us: it is a template, and a
/// template inside a coloured image would come out black, so it is drawn through
/// the menu bar's own colour instead.
public enum StatusItemImage {
    /// The item as one non-template image, or `nil` if the bitmap cannot be made.
    ///
    /// `title` is drawn after the glyph, with the gap its own leading spacer
    /// holds. Its runs keep their colours; a run without one takes the menu bar's
    /// colour, resolved in `appearance`, which is what lets the words dim with
    /// the rest of the bar rather than staying at full strength.
    public static func compose(
        title: NSAttributedString,
        glyph: NSImage?,
        glyphSize: NSSize,
        gap: CGFloat = 0,
        scale: CGFloat,
        appearance: NSAppearance?
    ) -> NSImage? {
        let font = (title.length > 0 ? title.attribute(.font, at: 0, effectiveRange: nil) as? NSFont : nil)
            ?? NSFont.monospacedDigitSystemFont(ofSize: 12, weight: .regular)
        let lineHeight = font.ascender - font.descender
        let height = max(glyphSize.height, lineHeight)
        let titleWidth = title.length > 0 ? title.size().width : 0
        let glyphWidth = glyph == nil ? 0 : glyphSize.width
        let width = glyphWidth + (titleWidth > 0 ? gap : 0) + titleWidth
        guard width > 0, height > 0, scale > 0, let image = bitmap(width: width, height: height, scale: scale),
              let rep = image.representations.first as? NSBitmapImageRep,
              let context = NSGraphicsContext(bitmapImageRep: rep)
        else { return nil }

        NSGraphicsContext.saveGraphicsState()
        // The rep's context already maps points to its pixels, so drawing is in
        // points and the scale is carried by the rep.
        NSGraphicsContext.current = context
        appearance?.performAsCurrentDrawingAppearance {
            // The glyph box is centred on the item and the title's capitals are
            // centred on the same line. The artwork's box carries the room that
            // lifts the mark onto the middle of those capitals, so centring the
            // box is what aligns the two, exactly as AppKit did when the glyph was
            // the button's image and the title its own text.
            if let glyph {
                let glyphRect = NSRect(
                    x: 0,
                    y: (height - glyphSize.height) / 2,
                    width: glyphSize.width,
                    height: glyphSize.height
                )
                drawTinted(glyph, in: glyphRect, color: .labelColor)
            }

            guard title.length > 0 else { return }
            let baseline = height / 2 - font.capHeight / 2
            let coloured = withDefaultColour(title, colour: .labelColor)
            // `draw(at:)` puts the bottom of the line box at the point, so the
            // baseline sits one descender above it.
            coloured.draw(at: NSPoint(x: glyphWidth + gap, y: baseline + font.descender))
        }
        NSGraphicsContext.restoreGraphicsState()
        return image
    }

    /// An empty bitmap of `width` × `height` points, `scale` pixels to the point.
    private static func bitmap(width: CGFloat, height: CGFloat, scale: CGFloat) -> NSImage? {
        let pixelsWide = Int((width * scale).rounded())
        let pixelsHigh = Int((height * scale).rounded())
        guard pixelsWide > 0, pixelsHigh > 0,
              let rep = NSBitmapImageRep(
                  bitmapDataPlanes: nil,
                  pixelsWide: pixelsWide,
                  pixelsHigh: pixelsHigh,
                  bitsPerSample: 8,
                  samplesPerPixel: 4,
                  hasAlpha: true,
                  isPlanar: false,
                  colorSpaceName: .deviceRGB,
                  bytesPerRow: 0,
                  bitsPerPixel: 0
              )
        else { return nil }
        rep.size = NSSize(width: width, height: height)
        let image = NSImage(size: NSSize(width: width, height: height))
        image.addRepresentation(rep)
        image.isTemplate = false
        return image
    }

    /// Draws a template image through `color`, keeping its alpha.
    private static func drawTinted(_ image: NSImage, in rect: NSRect, color: NSColor) {
        guard let context = NSGraphicsContext.current?.cgContext else { return }
        context.saveGState()
        context.beginTransparencyLayer(auxiliaryInfo: nil)
        image.draw(in: rect)
        context.setBlendMode(.sourceIn)
        color.setFill()
        context.fill(rect)
        context.endTransparencyLayer()
        context.restoreGState()
    }

    /// A copy of `title` whose runs without a foreground colour take `colour`.
    private static func withDefaultColour(
        _ title: NSAttributedString,
        colour: NSColor
    ) -> NSAttributedString {
        let result = NSMutableAttributedString(attributedString: title)
        let whole = NSRange(location: 0, length: result.length)
        result.enumerateAttribute(.foregroundColor, in: whole) { value, range, _ in
            if value == nil {
                result.addAttribute(.foregroundColor, value: colour, range: range)
            }
        }
        return result
    }
}
