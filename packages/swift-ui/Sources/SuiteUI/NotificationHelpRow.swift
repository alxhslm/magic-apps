import AppKit
import SwiftUI

/// Points at the app's own page in System Settings.
public struct NotificationHelpRow: View {
    private let bundleId: String

    public init(bundleId: String) {
        self.bundleId = bundleId
    }

    public var body: some View {
        Section("Permissions") {
            Text("Notifications are configured in System Settings.")
                .font(.caption)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)

            Button("Open Notification Settings…") {
                guard let url = URL(
                    string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=\(bundleId)"
                ) else { return }
                NSWorkspace.shared.open(url)
            }
        }
    }
}
