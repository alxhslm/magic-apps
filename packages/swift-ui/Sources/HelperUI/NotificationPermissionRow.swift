import SwiftUI

/// The line shown when macOS has refused notification permission.
///
/// The app cannot ask again, so the row points at the only place the setting can be changed.
public struct NotificationPermissionRow: View {
    private let status: String

    public init(status: String) {
        self.status = status
    }

    public var body: some View {
        if status == "denied" {
            Section("Permission") {
                Text(
                    "Notifications are turned off. [Open System Settings](x-apple.systempreferences:com.apple.Notifications-Settings.extension)"
                )
            }
        }
    }
}
