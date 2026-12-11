import AppKit

// MARK: - Title Bar Double-Click Action

/// What Desktop & Dock's "Window title bar double-click action" asks for.
///
/// The preference stores Zoom as `Maximize`, the name it had before Fill existed, so
/// its raw values are not the labels System Settings shows.
public enum TitlebarDoubleClickAction: Equatable {
    case fill
    case zoom
    case minimize
    case doNothing

    public init(preference: String?) {
        switch preference {
        case "Fill":
            self = .fill
        case "Maximize", "Zoom":
            self = .zoom
        case "Minimize":
            self = .minimize
        default:
            self = .doNothing
        }
    }
}

// MARK: - Title Bar Double-Click Monitor

/// Applies the title bar's double-click action to a toolbar's empty space.
///
/// macOS 26 no longer turns a double-click on the toolbar background into the
/// configured action, so the gesture arrived and nothing happened. The monitor acts on
/// the release, and only when the pointer stayed where it pressed. A double-click on an
/// item still reaches the item, and dragging the window by the toolbar still works.
@MainActor
public final class TitlebarDoubleClickMonitor {
    /// Read on each double-click, so a change in System Settings applies without a relaunch.
    private static let preferenceKey = "AppleActionOnDoubleClick"
    /// How far the pointer may move between the second press and release and still
    /// count as a double-click rather than a drag.
    private static let dragTolerance: CGFloat = 4
    /// The AppKit classes that draw the toolbar and one item. They are private, so they
    /// are matched by name.
    private static let toolbarViewClassName = "NSToolbarView"
    /// macOS 26 puts an `NSGlassContainerView` between the toolbar and its items, so an
    /// item's viewer is found by walking up rather than as the toolbar's direct child.
    private static let toolbarItemViewerClassName = "NSToolbarItemViewer"
    /// AppKit's own Fill action, which goes through the system tiling path and so honours
    /// "Tiled windows have margins". Chromium and Zed guard the same selector.
    private static let fillSelector = NSSelectorFromString("_zoomFill:")

    private let readPreference: () -> String?
    private var monitor: Any?
    private var pressLocation: NSPoint?

    public init(readPreference: (() -> String?)? = nil) {
        self.readPreference = readPreference ?? {
            UserDefaults.standard.string(forKey: Self.preferenceKey)
        }
    }

    deinit {
        // An unremoved monitor stays registered for the life of the process.
        if let monitor {
            NSEvent.removeMonitor(monitor)
        }
    }

    /// Watch `window` until `remove()` or the next `install(for:)`.
    public func install(for window: NSWindow) {
        remove()
        monitor = NSEvent.addLocalMonitorForEvents(
            matching: [.leftMouseDown, .leftMouseUp]
        ) { [weak self, weak window] event in
            guard let self, let window,
                  event.window === window || (event.window == nil && NSApp.keyWindow === window)
            else { return event }
            return handle(event, in: window)
        }
    }

    public func remove() {
        pressLocation = nil
        guard let monitor else { return }
        NSEvent.removeMonitor(monitor)
        self.monitor = nil
    }

    private func handle(_ event: NSEvent, in window: NSWindow) -> NSEvent? {
        switch event.type {
        case .leftMouseDown:
            pressLocation = event.locationInWindow
            return event

        case .leftMouseUp:
            defer { pressLocation = nil }
            guard event.clickCount == 2,
                  let pressLocation,
                  hypot(
                      event.locationInWindow.x - pressLocation.x,
                      event.locationInWindow.y - pressLocation.y
                  ) <= Self.dragTolerance,
                  isToolbarBackground(at: event.locationInWindow, in: window)
            else { return event }

            perform(TitlebarDoubleClickAction(preference: readPreference()), on: window)
            return nil

        default:
            return event
        }
    }

    /// Whether `point` is over the toolbar and not over one of its items.
    private func isToolbarBackground(at point: NSPoint, in window: NSWindow) -> Bool {
        // The toolbar is a sibling of the content view under the frame view, and Electron
        // may wrap the content in another container, so hit-test from the top.
        guard let frameView = topmostView(startingAt: window.contentView) else { return false }
        // `hitTest` takes a point in the receiver's superview coordinate system.
        let hitPoint = frameView.superview?.convert(point, from: nil) ?? point
        let hit = frameView.hitTest(hitPoint)

        if let hit, let toolbarView = ancestor(of: hit, named: Self.toolbarViewClassName) {
            return !isToolbarItem(hit, in: toolbarView)
        }

        // A renamed toolbar class should not take the gesture with it, so fall back to the
        // titlebar geometry, still leaving controls alone.
        guard point.y >= window.contentLayoutRect.maxY else { return false }
        guard let hit else { return true }
        return ancestor(of: hit, matching: { $0 is NSControl }) == nil
    }

    /// Whether the hit is a real item rather than the toolbar's background.
    ///
    /// macOS 26's glass container is a direct child of the toolbar and holds every item,
    /// so it cannot stand in for one. A real item's viewer contains a control. The
    /// flexible and fixed spaces' viewers contain only a spacer view.
    private func isToolbarItem(_ hit: NSView, in toolbarView: NSView) -> Bool {
        var view: NSView? = hit
        while let current = view, current !== toolbarView {
            if current is NSControl {
                return true
            }
            if String(describing: type(of: current)) == Self.toolbarItemViewerClassName {
                return containsControl(current)
            }
            view = current.superview
        }
        return false
    }

    private func topmostView(startingAt view: NSView?) -> NSView? {
        var current = view
        while let superview = current?.superview {
            current = superview
        }
        return current
    }

    private func ancestor(of view: NSView, named className: String) -> NSView? {
        ancestor(of: view) { String(describing: type(of: $0)) == className }
    }

    private func ancestor(of view: NSView, matching predicate: (NSView) -> Bool) -> NSView? {
        var current: NSView? = view
        while let candidate = current {
            if predicate(candidate) {
                return candidate
            }
            current = candidate.superview
        }
        return nil
    }

    private func containsControl(_ view: NSView) -> Bool {
        if view is NSControl {
            return true
        }
        return view.subviews.contains(where: containsControl)
    }

    private func perform(_ action: TitlebarDoubleClickAction, on window: NSWindow) {
        switch action {
        case .fill:
            fill(window)
        case .zoom:
            window.performZoom(nil)
        case .minimize:
            window.performMiniaturize(nil)
        case .doNothing:
            break
        }
    }

    /// Fills through AppKit's own action when the window answers it, so the tiling margin
    /// and animation stay the OS's. A window that no longer answers the selector falls back
    /// to the visible frame, which fills the screen where `performZoom` does not.
    private func fill(_ window: NSWindow) {
        guard !window.styleMask.contains(.fullScreen) else { return }
        if window.responds(to: Self.fillSelector) {
            _ = window.perform(Self.fillSelector, with: nil)
            return
        }
        guard let screen = window.screen ?? NSScreen.main else { return }
        let target = window.constrainFrameRect(screen.visibleFrame, to: screen)
        window.setFrame(target, display: true, animate: true)
    }
}
