@testable import AppNative
import Testing

@Suite("Title Bar Double-Click Action Tests")
struct TitlebarDoubleClickActionTests {
    @Test func readsFillAsFill() {
        #expect(TitlebarDoubleClickAction(preference: "Fill") == .fill)
    }

    /// Zoom kept the raw value it had before Fill existed.
    @Test func readsMaximizeAsZoom() {
        #expect(TitlebarDoubleClickAction(preference: "Maximize") == .zoom)
        #expect(TitlebarDoubleClickAction(preference: "Zoom") == .zoom)
    }

    @Test func readsMinimizeAsMinimize() {
        #expect(TitlebarDoubleClickAction(preference: "Minimize") == .minimize)
    }

    @Test func readsNoneAsDoNothing() {
        #expect(TitlebarDoubleClickAction(preference: "None") == .doNothing)
    }

    /// An unset or unrecognised value must not turn a double-click into a window action.
    @Test func readsAnUnknownValueAsDoNothing() {
        #expect(TitlebarDoubleClickAction(preference: nil) == .doNothing)
        #expect(TitlebarDoubleClickAction(preference: "Other") == .doNothing)
        #expect(TitlebarDoubleClickAction(preference: "") == .doNothing)
    }
}
