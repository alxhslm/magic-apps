import AppKit
import Foundation
import HelperRPC
import MagimailHelperLib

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
                  let accountId = params["accountId"] as? String,
                  let messages = params["messages"] as? [[String: Any]]
            else { return }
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

@_cdecl("tray_destroy")
public func trayDestroy() {
    DispatchQueue.main.async {
        MainActor.assumeIsolated {
            MenuBarController.shared.destroy()
        }
    }
}
