import AppKit
import Foundation
import HelperRPC
import MagimailHelperLib

// MARK: - C-callable bridge for the Node addon

@_cdecl("settings_set_callback")
public func settingsSetCallback(_ cb: @escaping EventCallback) {
    EventBridge.setSettingsCallback(cb)
}

/// Shows the Settings window with the state it renders from, as JSON text.
///
/// The window is an `NSWindow` of its own, held by `SettingsWindowController`, so it
/// outlives the main window and survives its close. Nothing here runs a loop: the
/// controller orders the window front and returns.
@_cdecl("settings_show")
public func settingsShow(_ json: UnsafePointer<CChar>) {
    let text = String(cString: json)
    DispatchQueue.main.async {
        MainActor.assumeIsolated {
            guard let params = decodeEventParams(text) else { return }
            SettingsModel.shared.apply(params)
            SettingsWindow.show(
                transport: EventBridge.settingsTransport(),
                pane: params["pane"] as? String
            )
        }
    }
}

/// Pushes state to the Settings window, which holds the last push and nothing else.
@_cdecl("settings_update")
public func settingsUpdate(_ json: UnsafePointer<CChar>) {
    let text = String(cString: json)
    DispatchQueue.main.async {
        MainActor.assumeIsolated {
            guard let params = decodeEventParams(text) else { return }
            SettingsModel.shared.apply(params)
        }
    }
}
