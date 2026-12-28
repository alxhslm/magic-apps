import AppKit

// MARK: - Add account button

/// The empty-state control in the toolbar's accounts slot, shown while the app
/// has no accounts.
///
/// A real `NSButton` rather than a hosted SwiftUI view, for the same reason as
/// `AccountSegmentedControl`: AppKit draws the button's chrome and hover states
/// on every supported macOS release. The title is carried in the button rather
/// than an icon-only toolbar item, because at first run the control has to read
/// as the way out of an empty window.
public final class AddAccountButton: NSButton {
    public convenience init(title: String) {
        self.init(frame: .zero)
        bezelStyle = .texturedRounded
        image = NSImage(systemSymbolName: "plus", accessibilityDescription: title)
        imagePosition = .imageLeading
        target = self
        action = #selector(handleClick)
        update(title: title)
    }

    public func update(title: String) {
        self.title = title
        toolTip = title
        setAccessibilityLabel(title)
        sizeToFit()
    }

    @objc private func handleClick() {
        ActionBridge.emit("addAccount")
    }
}
