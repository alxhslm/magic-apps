import SwiftUI

/// Points at the app's own page in System Settings.
public struct NotificationHelpRow: View {
    private let bundleId: String

    public init(bundleId: String) {
        self.bundleId = bundleId
    }

    public var body: some View {
        Section("Permissions") {
            Text(
                "Notifications are configured in [System Settings](x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=\(bundleId))."
            )
        }
    }
}
