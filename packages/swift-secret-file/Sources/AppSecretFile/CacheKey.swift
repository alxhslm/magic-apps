import CryptoKit
import Foundation
import Security

/// The 32-byte keys the cache files are sealed under, and where they live.
public enum CacheKey {
    static let byteCount = 32

    private static let lock = NSLock()
    private static var memoised: [CacheKeyItem: SymmetricKey] = [:]

    /// The key for `item`, created on first use and held for the life of the
    /// process.
    ///
    /// Held rather than refetched because the call crosses into `securityd`, a
    /// settings write happens on every keystroke in the settings window, and
    /// WidgetKit gives a timeline provider a few seconds in total.
    public static func key(for item: CacheKeyItem) throws -> SymmetricKey {
        lock.lock()
        defer { lock.unlock() }

        if let existing = memoised[item] {
            return existing
        }
        let key = try fetchOrCreate(item)
        memoised[item] = key
        return key
    }

    /// The key for `item` as a malloc'd base64 C string, or nil when the keychain
    /// refuses.
    ///
    /// Base64 because a random key contains NUL bytes and a C string stops at the
    /// first one. The caller frees the result.
    ///
    /// Here rather than in each app because it is the same work in both: what the
    /// apps keep is the item names and a one-line `@_cdecl` per symbol, which is
    /// the whole of what has to differ.
    public static func base64CString(for item: CacheKeyItem) -> UnsafeMutablePointer<CChar>? {
        guard let key = try? key(for: item) else { return nil }
        return strdup(key.withUnsafeBytes { Data($0) }.base64EncodedString())
    }

    /// The keychain access group this process carries, or nil when it has none.
    ///
    /// Read from the process's own entitlements: the group is resolved from the
    /// signing certificate at build time, so no source file knows it, and a build
    /// with no provisioning profile carries no group at all. That absence is what
    /// sends the extension-read files to plaintext.
    public static func accessGroup() -> String? {
        guard let task = SecTaskCreateFromSelf(nil),
              let value = SecTaskCopyValueForEntitlement(
                  task,
                  "keychain-access-groups" as CFString,
                  nil
              ),
              let groups = value as? [String]
        else {
            return nil
        }
        return groups.first
    }

    private static func fetchOrCreate(_ item: CacheKeyItem) throws -> SymmetricKey {
        if let existing = stored(item) {
            return existing
        }

        let fresh = SymmetricKey(size: .bits256)
        var attributes = item.query
        attributes[kSecValueData as String] = fresh.withUnsafeBytes { Data($0) }

        let status = SecItemAdd(attributes as CFDictionary, nil)
        switch status {
        case errSecSuccess:
            return fresh
        case errSecDuplicateItem:
            // Another process created the key between the read above and this
            // add. Theirs is the one on disk, so take it rather than the one
            // just made.
            guard let existing = stored(item) else { throw SecretFileError.keyUnavailable(status) }
            return existing
        default:
            throw SecretFileError.keyUnavailable(status)
        }
    }

    /// The stored key, or nil when there is none and when the keychain refuses.
    ///
    /// An ad-hoc signed build gets nil here, then fails to add and reports
    /// `keyUnavailable`.
    private static func stored(_ item: CacheKeyItem) -> SymmetricKey? {
        var query = item.query
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne

        var result: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
              let data = result as? Data,
              data.count == byteCount
        else {
            return nil
        }
        return SymmetricKey(data: data)
    }
}
