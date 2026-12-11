import Foundation
import Security

// MARK: - C-callable bridge for the Node addon

/// The one place the local cache key's keychain item is described. This dylib
/// and the Swift surfaces describe the same item; every field here has to
/// match theirs exactly or each side creates a key of its own and neither reads
/// the other's files.
///
/// The item lives in the login keychain, where only this process reaches it, and
/// it deliberately names no access group: the files sealed under it belong to
/// the app alone. The one file the widget extension reads uses
/// `SharedCacheKeyItem` instead.
private enum LocalCacheKeyItem {
    static let service = "com.alexhaslam.magimail.localcache"
    static let account = "v1"
    static let byteCount = 32

    static var query: [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
    }
}

/// The item sealing `widget-cache.json`, the one file an app extension reads.
///
/// It sits in a keychain access group so that the widget extension reaches the
/// same key, and in the data protection keychain because the file-based one has
/// no notion of a group. macOS authorises a group only on a bundle that embeds
/// an Apple-issued provisioning profile; a build without one gets no group here
/// and writes that file plaintext. `SecretFile.swift` describes the same item
/// for the widget, field for field.
private enum SharedCacheKeyItem {
    static let service = "com.alexhaslam.magimail.widgetcache"
    static let account = "v1"
    static let byteCount = 32

    static func query(in group: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecAttrAccessGroup as String: group,
            kSecUseDataProtectionKeychain as String: true,
        ]
    }
}

/// The keychain access group this process carries, or nil when it has none.
///
/// Read from the process's own entitlements rather than passed in: the group is
/// resolved from the signing certificate at build time, so no source file knows
/// it, and a build with no provisioning profile carries no group at all. That
/// absence is the signal for the plaintext fallback.
private func keychainAccessGroup() -> String? {
    guard let task = SecTaskCreateFromSelf(nil),
          let value = SecTaskCopyValueForEntitlement(task, "keychain-access-groups" as CFString, nil),
          let groups = value as? [String]
    else {
        return nil
    }
    return groups.first
}

/// The 32-byte key the local cache files are encrypted under, base64-encoded.
///
/// Creates the key on first use. Node cannot call `SecItem` itself, which is the
/// only reason this crosses the bridge.
///
/// Base64 rather than raw bytes because the result comes back as a C string and
/// a random key contains NUL bytes.
///
/// Returns a malloc'd C string the caller frees, or null when the keychain
/// refuses. An ad-hoc signed build gets null; that is the development case,
/// and it is what sends the files back to plaintext.
@_cdecl("localcache_key")
public func localCacheKey() -> UnsafeMutablePointer<CChar>? {
    keyBase64(in: LocalCacheKeyItem.query, byteCount: LocalCacheKeyItem.byteCount)
}

/// The same 32-byte key for `widget-cache.json`, read from the access group the
/// widget extension also belongs to.
///
/// Null when this build carries no group, which is every build without a
/// provisioning profile; the app then writes that one file plaintext.
@_cdecl("localcache_shared_key")
public func localCacheSharedKey() -> UnsafeMutablePointer<CChar>? {
    guard let group = keychainAccessGroup() else { return nil }
    return keyBase64(
        in: SharedCacheKeyItem.query(in: group),
        byteCount: SharedCacheKeyItem.byteCount
    )
}

/// Whether this build carries a keychain access group.
///
/// Asked before the first write, so the plaintext fallback is a decision taken
/// once and logged, rather than a keychain call that fails on every poll.
@_cdecl("localcache_shared_key_available")
public func localCacheSharedKeyAvailable() -> Int32 {
    keychainAccessGroup() == nil ? 0 : 1
}

/// The base64 of the item's key, creating it on first use.
private func keyBase64(in query: [String: Any], byteCount: Int) -> UnsafeMutablePointer<CChar>? {
    if let existing = storedKey(in: query, byteCount: byteCount) {
        return strdup(existing.base64EncodedString())
    }

    var fresh = Data(count: byteCount)
    let generated = fresh.withUnsafeMutableBytes { buffer -> Int32 in
        guard let base = buffer.baseAddress else { return errSecAllocate }
        return SecRandomCopyBytes(kSecRandomDefault, byteCount, base)
    }
    guard generated == errSecSuccess else { return nil }

    var attributes = query
    attributes[kSecValueData as String] = fresh

    switch SecItemAdd(attributes as CFDictionary, nil) {
    case errSecSuccess:
        return strdup(fresh.base64EncodedString())
    case errSecDuplicateItem:
        // Another process created the key between the read above and this add.
        // Theirs is the one on disk, so take it rather than the one just made.
        guard let existing = storedKey(in: query, byteCount: byteCount) else { return nil }
        return strdup(existing.base64EncodedString())
    default:
        return nil
    }
}

/// The stored key, or nil when there is none and when the keychain refuses.
private func storedKey(in query: [String: Any], byteCount: Int) -> Data? {
    var lookup = query
    lookup[kSecReturnData as String] = true
    lookup[kSecMatchLimit as String] = kSecMatchLimitOne

    var item: CFTypeRef?
    guard SecItemCopyMatching(lookup as CFDictionary, &item) == errSecSuccess,
          let data = item as? Data,
          data.count == byteCount
    else {
        return nil
    }
    return data
}
