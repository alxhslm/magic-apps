import AppSecretFile

// MARK: - C-callable bridge for the Node addon

/// The two keychain items this app's cache files are sealed under.
///
/// The names are the only part of the sealing that differs between Magimail and
/// Magical, which is why they live here. The widget extension names the same
/// shared item in `Widgets/WidgetCache.swift`, and it has to match this one or
/// each side creates a key of its own and neither reads the other's files.
private let appItem = CacheKeyItem(service: "com.alexhaslam.magimail.localcache")

/// The item sealing `widget-cache.json`, the one file an app extension reads.
/// Nil on a build with no keychain access group, which is every build without a
/// provisioning profile; the snapshot is written plaintext in that case.
private let sharedItem = CacheKeyItem.shared(service: "com.alexhaslam.magimail.widgetcache")

/// Node cannot call `SecItem` itself, which is the only reason these cross the
/// bridge. A null return is the keychain refusing, which an ad-hoc build does and
/// a build with no access group does by construction.
@_cdecl("localcache_key")
public func localCacheKey() -> UnsafeMutablePointer<CChar>? {
    CacheKey.base64CString(for: appItem)
}

@_cdecl("localcache_shared_key")
public func localCacheSharedKey() -> UnsafeMutablePointer<CChar>? {
    sharedItem.flatMap(CacheKey.base64CString(for:))
}

/// Asked before the first write, so the plaintext fallback is a decision taken
/// once and logged rather than a keychain call that fails on every poll.
@_cdecl("localcache_shared_key_available")
public func localCacheSharedKeyAvailable() -> Int32 {
    sharedItem == nil ? 0 : 1
}
