import AppKit
@testable import HelperUI
import Testing

/// The status item is drawn as one image so macOS dims all of it on an inactive
/// display. These pin the geometry the button used to get from AppKit: the item's
/// width, the capitals' centre line, and the colour a run without one takes.
@Suite("Status item image")
@MainActor
struct StatusItemImageTests {
    private let font = NSFont.monospacedDigitSystemFont(ofSize: 12, weight: .regular)

    private func compose(
        title: NSAttributedString,
        glyph: NSImage? = nil,
        glyphSize: NSSize = .zero,
        appearance: NSAppearance.Name = .darkAqua
    ) -> NSImage? {
        StatusItemImage.compose(
            title: title,
            glyph: glyph,
            glyphSize: glyphSize,
            scale: 2,
            appearance: NSAppearance(named: appearance)
        )
    }

    /// Rows holding ink, top down, and the image's pixel size.
    private func inkBounds(_ image: NSImage) -> (rows: ClosedRange<Int>, pixelsHigh: Int)? {
        guard let rep = image.representations.first as? NSBitmapImageRep else { return nil }
        var first = Int.max
        var last = Int.min
        for y in 0 ..< rep.pixelsHigh {
            for x in 0 ..< rep.pixelsWide {
                if let colour = rep.colorAt(x: x, y: y), colour.alphaComponent > 0.3 {
                    first = min(first, y)
                    last = max(last, y)
                }
            }
        }
        return first == Int.max ? nil : (first ... last, rep.pixelsHigh)
    }

    @Test func theItemIsTheGlyphPlusTheTitle() throws {
        let title = NSAttributedString(string: "12", attributes: [.font: font])
        let image = try #require(
            compose(title: title, glyph: NSImage(size: NSSize(width: 18, height: 15)), glyphSize: NSSize(width: 18, height: 15))
        )
        #expect(abs(image.size.width - (18 + title.size().width)) < 0.001)
        #expect(image.isTemplate == false)
    }

    @Test func aMissingGlyphLeavesTheTitleAlone() throws {
        let title = NSAttributedString(string: "12", attributes: [.font: font])
        let image = try #require(compose(title: title))
        #expect(abs(image.size.width - title.size().width) < 0.001)
    }

    /// The glyph box is centred on the item and the capitals on the same line,
    /// which is what lined the two up when AppKit laid them out.
    @Test func theCapitalsSitOnTheItemsCentreLine() throws {
        let title = NSAttributedString(string: "H", attributes: [.font: font])
        let image = try #require(compose(title: title))
        let ink = try #require(inkBounds(image))
        let centre = Double(ink.pixelsHigh) / 2
        let inkCentre = (Double(ink.rows.lowerBound) + Double(ink.rows.upperBound) + 1) / 2
        #expect(abs(inkCentre - centre) < 2)
    }

    /// A run without a colour is what the words carry, and they have to take the
    /// menu bar's colour or they would draw black on a dark bar.
    @Test func aRunWithoutAColourTakesTheMenuBarColour() throws {
        let title = NSAttributedString(string: "H", attributes: [.font: font])
        let dark = try #require(compose(title: title, appearance: .darkAqua))
        let rep = try #require(dark.representations.first as? NSBitmapImageRep)
        let colour = try #require(strongestPixel(rep)?.usingColorSpace(.sRGB))
        #expect(colour.redComponent > 0.7 && colour.greenComponent > 0.7 && colour.blueComponent > 0.7)
    }

    /// The glyph is a template, and a template drawn into a coloured image comes
    /// out black; on a dark bar that is an invisible item. The compositor has to
    /// draw it through the menu bar's colour instead.
    @Test func theGlyphTakesTheMenuBarColour() throws {
        let glyph = NSImage(size: NSSize(width: 10, height: 10), flipped: false) { rect in
            NSColor.black.setFill()
            rect.fill()
            return true
        }
        glyph.isTemplate = true
        let image = try #require(
            compose(title: NSAttributedString(), glyph: glyph, glyphSize: NSSize(width: 10, height: 10))
        )
        let rep = try #require(image.representations.first as? NSBitmapImageRep)
        let centre = try #require(rep.colorAt(x: rep.pixelsWide / 2, y: rep.pixelsHigh / 2)?.usingColorSpace(.sRGB))
        #expect(centre.redComponent > 0.7 && centre.greenComponent > 0.7 && centre.blueComponent > 0.7)
    }

    /// A nil appearance is the current one, not a reason to draw nothing.
    @Test func aMissingAppearanceStillDraws() throws {
        let title = NSAttributedString(string: "H", attributes: [.font: font])
        let image = try #require(StatusItemImage.compose(
            title: title,
            glyph: nil,
            glyphSize: .zero,
            scale: 2,
            appearance: nil
        ))
        #expect(inkBounds(image) != nil)
    }

    @Test func aColouredRunKeepsItsColour() throws {
        let title = NSAttributedString(
            string: "H",
            attributes: [.font: font, .foregroundColor: NSColor(srgbRed: 0, green: 0.6, blue: 1, alpha: 1)]
        )
        let image = try #require(compose(title: title))
        let rep = try #require(image.representations.first as? NSBitmapImageRep)
        let colour = try #require(strongestPixel(rep)?.usingColorSpace(.sRGB))
        #expect(colour.blueComponent > 0.7)
        #expect(colour.redComponent < 0.4)
    }

    private func strongestPixel(_ rep: NSBitmapImageRep) -> NSColor? {
        var best: NSColor?
        for y in 0 ..< rep.pixelsHigh {
            for x in 0 ..< rep.pixelsWide {
                guard let colour = rep.colorAt(x: x, y: y) else { continue }
                if colour.alphaComponent > (best?.alphaComponent ?? 0) {
                    best = colour
                }
            }
        }
        return best
    }
}
