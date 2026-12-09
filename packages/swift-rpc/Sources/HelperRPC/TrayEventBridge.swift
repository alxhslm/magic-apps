import Foundation

/// A tray event, as the JSON-RPC method and its params serialised to JSON text.
public typealias TrayEventCallback = @convention(c) (UnsafePointer<CChar>, UnsafePointer<CChar>) -> Void

/// Hands the status item's events to Electron without a pipe.
///
/// `MenuBarController` posts every user action over a `StdioTransport`. Both apps draw the
/// item in the Electron process, so there is no other process to write to: the transport
/// decodes the line it would have written and calls the addon with the method and params.
/// Decoding here keeps the JavaScript side on one `(method, params)` pair, whichever app
/// asked.
public enum TrayEventBridge {
    private static var callback: TrayEventCallback?

    public static func setCallback(_ cb: @escaping TrayEventCallback) {
        callback = cb
    }

    public static func transport() -> StdioTransport {
        StdioTransport { data in
            guard let callback,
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
}
