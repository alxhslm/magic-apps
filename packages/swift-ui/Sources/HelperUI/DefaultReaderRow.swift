import SwiftUI

/// The one association the app can claim, and whether it holds it.
///
/// The state arrives from Electron's `isDefaultProtocolClient`, so the row says only whether
/// this app holds the type. Naming the app that holds it instead would need LaunchServices,
/// and that read is the reason the row cannot live here.
///
/// A button rather than a switch: macOS offers no way to stop being a handler, so the only way
/// back is another app claiming the type.
public struct DefaultReaderRow: View {
    public let appName: String
    /// What the association is, in the user's terms, e.g. "Email links (mailto:)".
    public let summary: String
    public let isDefault: Bool
    public let claim: () -> Void

    public init(
        appName: String,
        summary: String,
        isDefault: Bool,
        claim: @escaping () -> Void
    ) {
        self.appName = appName
        self.summary = summary
        self.isDefault = isDefault
        self.claim = claim
    }

    public var body: some View {
        Section("Default Reader") {
            HStack(alignment: .firstTextBaseline) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(summary)
                    Text(isDefault ? "\(appName) is the default reader" : "\(appName) is not the default reader")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }

                Spacer()

                if !isDefault {
                    Button("Use \(appName)", action: claim)
                }
            }
        }
    }
}
