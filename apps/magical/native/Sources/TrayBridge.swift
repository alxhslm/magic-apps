import AppKit
import Foundation
import HelperRPC
import MagicalHelperLib

// MARK: - C-callable bridge for the Node addon

@_cdecl("tray_set_callback")
public func traySetCallback(_ cb: @escaping TrayEventCallback) {
    TrayEventBridge.setCallback(cb)
}

/// Creates the status item in this process.
///
/// The controller is `@MainActor`, and the addon calls in from the JavaScript thread.
/// In Electron that is the main thread, but the hop through `DispatchQueue.main` keeps
/// the requirement explicit rather than relying on it.
@_cdecl("tray_create")
public func trayCreate() {
    let transport = TrayEventBridge.transport()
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
            guard let data = text.data(using: .utf8),
                  let params = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
            else { return }
            MenuBarController.shared.updateData(params: params)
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
