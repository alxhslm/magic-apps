import SwiftUI

/// Points at the only place notification permission can be changed.
public struct NotificationHelpRow: View {
    private let appName: String

    public init(appName: String) {
        self.appName = appName
    }

    public var body: some View {
        Section("Permission") {
            Text(
                "If notifications do not appear, enable \(appName) in System Settings > Notifications. [Open System Settings](x-apple.systempreferences:com.apple.Notifications-Settings.extension)"
            )
        }
    }
}
