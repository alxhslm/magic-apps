import Foundation
import Security

/// Which keychain item a cache file is sealed under.
///
/// The names are per app, so the app supplies them; nothing else differs. An item
/// with no access group lives in the login keychain, which only the app process
/// reaches. One with a group lives in the data protection keychain, which is the
/// only one that has a notion of a group, and the widget extension reaches it too.
public struct CacheKeyItem: Hashable, Sendable {
    public let service: String
    public let account: String
    public let accessGroup: String?

    public init(service: String, account: String = "v1", accessGroup: String? = nil) {
        self.service = service
        self.account = account
        self.accessGroup = accessGroup
    }

    /// The item for a file the widget extension also reads, in the access group
    /// this process carries.
    ///
    /// Nil when there is no group, which is every build without a provisioning
    /// profile. The caller reads the file without a key in that case, because the
    /// app writes it plaintext for exactly this reason.
    public static func shared(service: String, account: String = "v1") -> CacheKeyItem? {
        guard let group = CacheKey.accessGroup() else { return nil }
        return CacheKeyItem(service: service, account: account, accessGroup: group)
    }

    /// The `SecItem` attributes that name this item.
    var query: [String: Any] {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        if let accessGroup {
            query[kSecAttrAccessGroup as String] = accessGroup
            query[kSecUseDataProtectionKeychain as String] = true
        }
        return query
    }
}
