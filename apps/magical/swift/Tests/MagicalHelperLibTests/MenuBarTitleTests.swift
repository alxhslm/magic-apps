import AppKit
@testable import MagicalHelperLib
import Testing

/// The menu bar dims the content it colours itself on a display that does not own
/// the active one, and leaves content the app colours alone. The title's text is
/// meant to dim with the glyph beside it, so it carries no colour of its own.
@Suite("Menu bar title")
struct MenuBarTitleTests {
    @Test func textLeavesItsColourToTheMenuBar() {
        let text = MenuBarTitle.text("14m: Design Sync")
        #expect(text.attribute(.foregroundColor, at: 0, effectiveRange: nil) == nil)
    }

    /// The marks and the words are drawn into the button's image so macOS dims
    /// them on an inactive display; the width on screen must not move because of
    /// it.
    @Test func theItemIsTheGlyphTheGapAndTheTitle() throws {
        let title = MenuBarTitle.text(" 14m: Design Sync")
        let image = try #require(MenuBarTitle.image(
            title: title,
            glyph: NSImage(size: NSSize(width: 18, height: 19.5)),
            glyphSize: NSSize(width: 18, height: 19.5),
            scale: 2,
            appearance: NSAppearance(named: .darkAqua)
        ))
        #expect(abs(image.size.width - (18 + 3 + title.size().width)) < 0.001)
        #expect(image.isTemplate == false)
    }

    @Test func textKeepsTheTitlesFont() {
        let text = MenuBarTitle.text("14m: Design Sync")
        #expect(text.attribute(.font, at: 0, effectiveRange: nil) as? NSFont == MenuBarTitle.font)
    }
}
