import AppKit
import Foundation
import HelperRPC
import MagicalHelperLib

// MARK: - C-callable bridge for the Node addon

/// A tray event, as the JSON-RPC method and its params serialised to JSON text.
public typealias TrayEventCallback = @convention(c) (UnsafePointer<CChar>, UnsafePointer<CChar>) -> Void

private var trayEventCallback: TrayEventCallback?

@_cdecl("tray_set_callback")
public func traySetCallback(_ cb: @escaping TrayEventCallback) {
    trayEventCallback = cb
}

/// A transport whose output goes to the addon's callback rather than a pipe.
///
/// `MenuBarController` posts every user action over a `StdioTransport`, because in the
/// helper that was stdout. Here there is no other process to write to, so the transport
/// decodes the line it would have written and hands Electron the method and params
/// instead. Decoding in Swift keeps the JavaScript side on the same `(method, params)`
/// pair it already handles for a helper event.
private func trayTransport() -> StdioTransport {
    StdioTransport { data in
        guard let callback = trayEventCallback,
              let line = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let method = line["method"] as? String
        else { return }

        let params = (line["params"] as? [String: Any]) ?? [:]
        let paramsData = (try? JSONSerialization.data(withJSONObject: params)) ?? Data("{}".utf8)
        guard let paramsJson = String(data: paramsData, encoding: .utf8) else { return }

        method.withCString { methodPtr in
            paramsJson.withCString { paramsPtr in
                callback(methodPtr, paramsPtr)
            }
        }
    }
}

/// Creates the status item in this process, which is what makes macOS attribute it to
/// the app rather than to a helper binary.
///
/// The controller is `@MainActor`, and the addon calls in from the JavaScript thread.
/// In Electron that is the main thread, but the hop through `DispatchQueue.main` keeps
/// the requirement explicit rather than relying on it.
@_cdecl("tray_create")
public func trayCreate() {
    let transport = trayTransport()
    DispatchQueue.main.async {
        MainActor.assumeIsolated {
            MenuBarController.shared.create(transport: transport)
        }
    }
}

/// Pushes the state the item and popover render from, as the JSON the helper's
/// `tray.update` request used to carry.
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
