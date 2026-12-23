import AppKit
import AppRPC
import Foundation
import MagimailSwift

// MARK: - C-callable bridge for the Node addon

@_cdecl("tray_set_callback")
public func traySetCallback(_ cb: @escaping EventCallback) {
    EventBridge.setTrayCallback(cb)
}

/// Creates the status item in this process.
///
/// The controller is `@MainActor`, and the addon calls in from the JavaScript thread.
/// In Electron that is the main thread, but the hop through `DispatchQueue.main` keeps
/// the requirement explicit rather than relying on it.
@_cdecl("tray_create")
public func trayCreate() {
    let transport = EventBridge.trayTransport()
    DispatchQueue.main.async {
        MainActor.assumeIsolated {
            MenuBarController.shared.create(transport: transport)
        }
    }
}

/// Pushes the state the item and popover render from, as JSON text.
@_cdecl("tray_update")
public func trayUpdate(_ json: UnsafePointer<CChar>) {
    let text = String(cString: json)
    DispatchQueue.main.async {
        MainActor.assumeIsolated {
            guard let params = decodeEventParams(text) else { return }
            MenuBarController.shared.updateData(params: params)
        }
    }
}

/// The messages the popover lists for one account. `MenuBarController` asks for them over
/// the transport when the popover opens, so this answers a request the item raised.
@_cdecl("tray_messages")
public func trayMessages(_ json: UnsafePointer<CChar>) {
    let text = String(cString: json)
    DispatchQueue.main.async {
        MainActor.assumeIsolated {
            guard let params = decodeEventParams(text),
                  let messages = params["messages"] as? [[String: Any]]
            else { return }
            guard let accountId = params["accountId"] as? String, !accountId.isEmpty else {
                AppLog.warn("Tray", "Dropped \(messages.count) message row(s) with no account id")
                return
            }
            MenuBarController.shared.updateMessages(accountId: accountId, messages: messages)
        }
    }
}

@_cdecl("tray_verification_code")
public func trayVerificationCode(_ json: UnsafePointer<CChar>) {
    let text = String(cString: json)
    DispatchQueue.main.async {
        MainActor.assumeIsolated {
            MenuBarController.shared.updateVerificationCode(params: decodeEventParams(text))
        }
    }
}

/// Runs `body` on the main actor and does not return until it has.
///
/// The addon calls in from JavaScript, which in Electron is the main thread; this keeps that
/// from being an assumption. Teardown uses it so the line the controller logs is in the log
/// sink before Main closes the sink on quit.
private func onMainActorNow(_ body: @MainActor () -> Void) {
    if Thread.isMainThread {
        MainActor.assumeIsolated { body() }
    } else {
        DispatchQueue.main.sync { MainActor.assumeIsolated { body() } }
    }
}

/// Removes the status item, before returning.
///
/// Synchronous because it is the first thing a quit does: the line it logs has to be queued
/// while the sink is still open, or the log that a bug report carries ends without saying the
/// item went away.
@_cdecl("tray_destroy")
public func trayDestroy() {
    onMainActorNow {
        MenuBarController.shared.destroy()
    }
}
