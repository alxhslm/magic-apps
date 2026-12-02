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

    @Test func textKeepsTheTitlesFont() {
        let text = MenuBarTitle.text("14m: Design Sync")
        #expect(text.attribute(.font, at: 0, effectiveRange: nil) as? NSFont == MenuBarTitle.font)
    }
}
