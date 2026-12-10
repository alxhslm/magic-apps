import Foundation
import HelperRPC

// MARK: - C-callable bridge for the Node addon

@_cdecl("focus_set_callback")
public func focusSetCallback(_ cb: @escaping FocusChangedCallback) {
    FocusNotificationBridge.setCallback(cb)
}

/// Starts watching the distributed notification the App Intents extension posts.
///
/// The name is passed in rather than held here so the two apps share one observer; each
/// names its own notification because each has its own extension.
@_cdecl("focus_watch")
public func focusWatch(_ name: UnsafePointer<CChar>) {
    FocusNotificationBridge.watch(String(cString: name))
}

@_cdecl("focus_unwatch")
public func focusUnwatch() {
    FocusNotificationBridge.unwatch()
}
