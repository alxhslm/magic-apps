import Foundation

/// Called on the main thread when the App Intents extension says the filter was rewritten.
public typealias FocusChangedCallback = @convention(c) () -> Void

/// Watches the distributed notification the App Intents extension posts after it writes
/// `focus-filter.json`.
///
/// The extension is sandboxed and cannot call into the app, so the notification is the
/// only signal it can send. It carries no payload, because a sandboxed process cannot
/// deliver a `userInfo` dictionary over `DistributedNotificationCenter`: the name says
/// *when* and the file says *what*, and both halves are needed because a process that has
/// just started has no notification to have missed.
///
/// Node cannot observe that centre at all, so the observation lives here and reaches
/// JavaScript through the addon, which is the same reason `TrayEventBridge` exists.
public enum FocusNotificationBridge {
    private static var observer: NSObjectProtocol?
    private static var callback: FocusChangedCallback?

    public static func setCallback(_ cb: @escaping FocusChangedCallback) {
        callback = cb
    }

    /// Starts watching, replacing any previous observation.
    ///
    /// Delivered on the main queue, which the Electron main process drains. The caller
    /// reads the file in response rather than trusting anything carried here.
    public static func watch(_ name: String) {
        unwatch()
        observer = DistributedNotificationCenter.default().addObserver(
            forName: NSNotification.Name(name),
            object: nil,
            queue: .main
        ) { _ in
            callback?()
        }
    }

    public static func unwatch() {
        if let observer {
            DistributedNotificationCenter.default().removeObserver(observer)
        }
        observer = nil
    }
}
