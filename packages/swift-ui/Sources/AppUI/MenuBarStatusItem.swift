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
@MainActor
public final class MenuBarStatusItem {
    /// What the button shows. The title is used when no image could be made.
    public struct Content {
        public let image: NSImage?
        public let title: NSAttributedString
        public let accessibilityDescription: String?

        public init(
            image: NSImage?,
            title: NSAttributedString = NSAttributedString(),
            accessibilityDescription: String? = nil
        ) {
            self.image = image
            self.title = title
            self.accessibilityDescription = accessibilityDescription
        }
    }

    public typealias Renderer = @MainActor (_ scale: CGFloat, _ appearance: NSAppearance?) -> Content

    public let item: NSStatusItem
    public var button: NSStatusBarButton? {
        item.button
    }

    private let renderer: Renderer
    private let redrawView = RedrawView()

    public init(renderer: @escaping Renderer) {
        self.renderer = renderer
        item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)

        redrawView.onNeedsRedraw = { [weak self] in
            self?.redraw()
        }
        if let button = item.button {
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
        if let description = content.accessibilityDescription {
            content.image?.accessibilityDescription = description
        }
        button.image = content.image
        button.attributedTitle = content.title
    }

    /// Takes the item out of the menu bar.
    public func remove() {
        redrawView.removeFromSuperview()
        NSStatusBar.system.removeStatusItem(item)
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
