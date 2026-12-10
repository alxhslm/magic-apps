import Foundation

/// An event raised by an in-process SwiftUI surface, as the JSON-RPC method and its
/// params serialised to JSON text.
public typealias EventCallback = @convention(c) (UnsafePointer<CChar>, UnsafePointer<CChar>) -> Void

/// Hands an in-process surface's events to Electron without a pipe.
///
/// The status item and the Settings window are both drawn in the Electron process, so the
/// controllers behind them have no other process to write to. They post their actions over
/// a `EventTransport` all the same; this builds one that decodes the line it would have
/// written and calls the addon with the method and params. Decoding here keeps the
/// JavaScript side on one `(method, params)` pair per surface, whichever app asked.
///
/// One bridge per surface: each holds one callback, and a shared slot would send the status
/// item's actions to the Settings window's handler.
public enum EventBridge {
    private static var trayCallback: EventCallback?
    private static var settingsCallback: EventCallback?

    /// The status item, whose methods are `tray.*`.
    public static func setTrayCallback(_ callback: @escaping EventCallback) {
        trayCallback = callback
    }

    /// The Settings window, whose methods are `settings.changed` and `account.*`.
    public static func setSettingsCallback(_ callback: @escaping EventCallback) {
        settingsCallback = callback
    }

    public static func trayTransport() -> EventTransport {
        transport { trayCallback }
    }

    public static func settingsTransport() -> EventTransport {
        transport { settingsCallback }
    }

    private static func transport(_ callback: @escaping () -> EventCallback?) -> EventTransport {
        EventTransport { data in
            guard let callback = callback(),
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

/// Decodes the JSON text the addon passes down. Nil on anything that is not an object,
/// which the callers read as "nothing to apply".
public func decodeEventParams(_ text: String) -> [String: Any]? {
    guard let data = text.data(using: .utf8) else { return nil }
    return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
}
