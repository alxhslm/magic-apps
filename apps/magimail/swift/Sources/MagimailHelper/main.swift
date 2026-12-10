import AppKit
import HelperRPC
import MagimailHelperLib

// MagimailHelper — standalone Swift process for native UI.
// Communicates with Electron over stdin/stdout JSON-RPC.

let app = NSApplication.shared
let transport = StdioTransport()

// MARK: - Quitting

/// Forwards a quit aimed at this process to the main process, which owns the
/// shutdown.
///
/// Both processes register under the same bundle id, so a quit addressed to the
/// application by name may be delivered to either. The reverse needs no
/// handling: Electron signals the child directly, which never runs this path.
/// See `docs/shared/process-model-and-ipc.md#process-roles`.
final class HelperAppDelegate: NSObject, NSApplicationDelegate {
    private let transport: StdioTransport

    init(transport: StdioTransport) {
        self.transport = transport
    }

    func applicationShouldTerminate(_: NSApplication) -> NSApplication.TerminateReply {
        // Written synchronously, so it is on the pipe before this process goes.
        transport.sendEvent(method: "app.quit")
        return .terminateNow
    }
}

let appDelegate = HelperAppDelegate(transport: transport)
app.delegate = appDelegate

HelperLog.info("Lifecycle", "MagimailHelper started")

transport.onMessage { request in
    switch request.method {
    case "settings.show":
        // Update model with current state
        var pane: String?
        if let params = request.params?.dict {
            if let targetPane = params["pane"] as? String {
                pane = targetPane
            }
            if let settings = params["settings"] as? [String: Any] {
                SettingsModel.shared.update(from: settings)
            }
            if let accounts = params["accounts"] as? [[String: Any]] {
                SettingsModel.shared.accounts = accounts
            }
            if let browserProfiles = params["browserProfiles"] as? [String: [[String: String]]] {
                SettingsModel.shared.browserProfiles = browserProfiles
            }
            if let browsers = params["browsers"] as? [[String: Any]] {
                SettingsModel.shared.browsers = browsers
            }
            if let defaultBrowser = params["defaultBrowser"] as? [String: Any] {
                SettingsModel.shared.defaultBrowser = defaultBrowser
            }
            if let version = params["appVersion"] as? String {
                SettingsModel.shared.appVersion = version
            }
            if let focusFilter = params["focusFilter"] as? [String: Any] {
                SettingsModel.shared.updateFocusFilter(focusFilter)
            }
        }
        HelperLog.info("Settings", "Showing settings window, pane=\(pane ?? "default")")
        SettingsWindow.show(transport: transport, pane: pane)
        if let id = request.id {
            transport.sendResponse(id: id, result: "ok")
        }

    case "settings.update":
        HelperLog.info("Settings", "Settings updated")
        if let settings = request.params?.dict?["settings"] as? [String: Any] {
            SettingsModel.shared.update(from: settings)
        }
        if let focusFilter = request.params?.dict?["focusFilter"] as? [String: Any] {
            SettingsModel.shared.updateFocusFilter(focusFilter)
        }
        if let id = request.id {
            transport.sendResponse(id: id, result: "ok")
        }

    case "accounts.update":
        let accounts = request.params?.dict?["accounts"] as? [[String: Any]] ?? []
        HelperLog.info("Accounts", "Accounts updated: \(accounts.count) account(s)")
        SettingsModel.shared.accounts = accounts
        if let browserProfiles = request.params?.dict?["browserProfiles"] as? [String: [[String: String]]] {
            SettingsModel.shared.browserProfiles = browserProfiles
        }
        if let id = request.id {
            transport.sendResponse(id: id, result: "ok")
        }

    default:
        HelperLog.warn("RPC", "Unknown method: \(request.method)")
        if let id = request.id {
            transport.sendResponse(id: id, error: "Unknown method: \(request.method)")
        }
    }
}

transport.startReading()

// Run the AppKit event loop (required for windows)
app.setActivationPolicy(.accessory)
app.run()
