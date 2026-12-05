import AppKit

/// A status item whose content is redrawn from inside its button.
///
/// A bitmap carrying the menu bar's colour is only correct for the bar it was
/// drawn for. The renderer is handed the scale and appearance the button is
/// actually drawn with, so neither app resolves them. A view inside the button
/// is what notices the three inputs: the item joining a window, the bar's
/// appearance changing, and a move to a display with a different scale.
///
/// `viewDidMoveToWindow` matters most at launch: before the status bar has
/// given the item a window, the button's appearance is the app's, not the
/// bar's, and a colour resolved then can be the wrong one for the menu bar.
///
/// The item's name is its identity. Since macOS 27 the bar is one window owned by
/// `MenuBarAgent`, so a manager can no longer find an item's window and recognise
/// it that way; it keys the item by the owning app's bundle identifier and the name
/// the app publishes through Accessibility. A name that changes looks like an item
/// the manager has never seen, and the item loses its place, so the name is fixed
/// when the item is made and the reading changes in the accessibility value.
@MainActor
public final class MenuBarStatusItem {
    /// What the button shows. The title is used when no image could be made.
    public struct Content {
        public let image: NSImage?
        public let title: NSAttributedString
        /// The reading, for VoiceOver: "Personal 3 unread". It changes with the
        /// mail, so it is a value and never part of the item's name.
        public let accessibilityValue: String?

        public init(
            image: NSImage?,
            title: NSAttributedString = NSAttributedString(),
            accessibilityValue: String? = nil
        ) {
            self.image = image
            self.title = title
            self.accessibilityValue = accessibilityValue
        }
    }

    public typealias Renderer = @MainActor (_ scale: CGFloat, _ appearance: NSAppearance?) -> Content

    public let item: NSStatusItem
    public var button: NSStatusBarButton? {
        item.button
    }

    private let renderer: Renderer
    private let redrawView = RedrawView()

    /// - Parameters:
    ///   - name: The item's identity, and permanent. See the class comment.
    ///   - label: What VoiceOver calls the item. It does not change either.
    public init(name: String, label: String, renderer: @escaping Renderer) {
        self.renderer = renderer
        item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        // Named before the first draw, so no manager ever sees the item unnamed.
        item.autosaveName = NSStatusItem.AutosaveName(name)

        redrawView.onNeedsRedraw = { [weak self] in
            self?.redraw()
        }
        if let button = item.button {
            button.setAccessibilityIdentifier(name)
            button.setAccessibilityLabel(label)
            redrawView.frame = button.bounds
            redrawView.autoresizingMask = [.width, .height]
            button.addSubview(redrawView)
        }
    }

    /// Re-renders the item for the bar it is currently on.
    public func redraw() {
        guard let button else { return }
        let content = renderer(
            redrawView.window?.backingScaleFactor ?? button.window?.backingScaleFactor ?? 2,
            redrawView.effectiveAppearance
        )
        button.image = content.image
        button.attributedTitle = content.title
        button.setAccessibilityValue(content.accessibilityValue)
    }

    /// Takes the item out of the menu bar without giving it up.
    ///
    /// A manager keys an item by its name, so an item that is removed and made
    /// again is a different item to it, and starts over wherever the manager
    /// files new items. Hide this one instead, and show it again when it is wanted.
    public var isVisible: Bool {
        get { item.isVisible }
        set { item.isVisible = newValue }
    }
}

/// The view that turns AppKit's redraw signals into a call back into the item.
///
/// It draws nothing and refuses hit tests, so it sits over the button without
/// changing what it looks like or which clicks it receives.
private final class RedrawView: NSView {
    var onNeedsRedraw: (() -> Void)?

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        onNeedsRedraw?()
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        onNeedsRedraw?()
    }

    override func viewDidChangeBackingProperties() {
        super.viewDidChangeBackingProperties()
        onNeedsRedraw?()
    }

    override func hitTest(_: NSPoint) -> NSView? {
        nil
    }
}
