import AppRPC
import AppUI
import Foundation
import SwiftUI

/// Observable model for settings state. Sends events to Electron when values change.
@MainActor
public final class SettingsModel: ObservableObject {
    public static let shared = SettingsModel()

    public var transport: EventTransport?

    // MARK: - General

    @Published public var theme: String = "system" {
        didSet { emit("theme", theme) }
    }

    @Published public var pollIntervalSeconds: Int = 60 {
        didSet { emit("pollIntervalSeconds", pollIntervalSeconds) }
    }

    @Published public var pollIntervalBatterySeconds: Int = 180 {
        didSet { emit("pollIntervalBatterySeconds", pollIntervalBatterySeconds) }
    }

    /// Minutes an account may sit inactive before its web view is released. 0 means never.
    @Published public var inactiveAccountSuspendMinutes: Int = 5 {
        didSet { emit("inactiveAccountSuspendMinutes", inactiveAccountSuspendMinutes) }
    }

    @Published public var launchAtLogin: Bool = false {
        didSet { emit("launchAtLogin", launchAtLogin) }
    }

    @Published public var composeAccountPicker: String = "active" {
        didSet { emit("composeAccountPicker", composeAccountPicker) }
    }

    /// Browser id for links that leave the app, or `system` to let macOS choose.
    @Published public var openLinksIn: String = "system" {
        didSet { emit("openLinksIn", openLinksIn) }
    }

    /// Keep meeting links in the browser even when Zoom or Teams is installed.
    @Published public var alwaysJoinInBrowser: Bool = false {
        didSet { emit("alwaysJoinInBrowser", alwaysJoinInBrowser) }
    }

    /// Electron accelerator for the system-wide quick compose chord, or "off".
    @Published public var quickComposeHotkey: String = "Alt+Command+C" {
        didSet { emit("quickComposeHotkey", quickComposeHotkey) }
    }

    // MARK: - Dock & Menu Bar

    /// What the dock badge counts: "allUnread", "newArrivals" or "off".
    ///
    /// A string rather than an enum because the bridge carries one JSON object per
    /// event, and every other choice on it — theme, compose picker, hotkey — is
    /// already spelled the same way.
    @Published public var dockBadgeMode: String = "allUnread" {
        didSet { emit("dockBadgeMode", dockBadgeMode) }
    }

    @Published public var showMenuBarTray: Bool = true {
        didSet { emit("showMenuBarTray", showMenuBarTray) }
    }

    /// "nothing", "dots" or "numbers": what the status item draws per account.
    @Published public var menuBarUnreadDisplay: String = "numbers" {
        didSet { emit("menuBarUnreadDisplay", menuBarUnreadDisplay) }
    }

    @Published public var menuBarUnreadOnly: Bool = false {
        didSet { emit("menuBarUnreadOnly", menuBarUnreadOnly) }
    }

    @Published public var menuBarVerificationCodes: Bool = true {
        didSet { emit("menuBarVerificationCodes", menuBarVerificationCodes) }
    }

    @Published public var verificationCodeDurationMinutes: Int = 15 {
        didSet { emit("verificationCodeDurationMinutes", verificationCodeDurationMinutes) }
    }

    // MARK: - Appearance

    @Published public var hidePromotionAds: Bool = true {
        didSet { emit("hidePromotionAds", hidePromotionAds) }
    }

    @Published public var hideSidebar: Bool = false {
        didSet { emit("hideSidebar", hideSidebar) }
    }

    @Published public var transparentBackground: Bool = true {
        didSet { emit("transparentBackground", transparentBackground) }
    }

    // MARK: - Notifications

    @Published public var notifPrimary: String = "loud" {
        didSet { emitNotif("primary", notifPrimary) }
    }

    @Published public var notifUpdates: String = "silent" {
        didSet { emitNotif("updates", notifUpdates) }
    }

    @Published public var notifPromotions: String = "badge" {
        didSet { emitNotif("promotions", notifPromotions) }
    }

    @Published public var notifSocial: String = "badge" {
        didSet { emitNotif("social", notifSocial) }
    }

    @Published public var notifForums: String = "off" {
        didSet { emitNotif("forums", notifForums) }
    }

    // MARK: - Focus Filter

    /// Read aloud in Settings → Notifications, from the counts the app pushed.
    ///
    /// The app reads `focus-filter.json` and owns the filter, so the counts arrive over the
    /// bridge and only the wording is decided here. The strings stay in the String Catalog
    /// rather than being sent across the bridge as English.
    @Published public var focusFilterStatus = String(localized: "Inactive (All accounts active)")

    /// Re-renders the status from what the app last reported.
    public func updateFocusFilter(_ json: [String: Any]) {
        let isActive = json["isActive"] as? Bool ?? false
        let accountCount = json["accountCount"] as? Int ?? 0
        let preventAccess = json["preventAccess"] as? Bool ?? false

        if !isActive {
            focusFilterStatus = String(localized: "Inactive (All accounts active)")
        } else if preventAccess {
            focusFilterStatus =
                String(localized: "Active: \(accountCount) accounts visible (others hidden)")
        } else {
            focusFilterStatus =
                String(localized: "Active: \(accountCount) accounts active (others silenced)")
        }
    }

    // MARK: - State pushes

    /// Applies one state push from Electron.
    ///
    /// `settings.show` carries everything the window renders from and a later push carries
    /// whichever part changed, so every key is optional and an absent one leaves the last
    /// value alone.
    public func apply(_ params: [String: Any]) {
        if let settings = params["settings"] as? [String: Any] {
            update(from: settings)
        }
        if let focusFilter = params["focusFilter"] as? [String: Any] {
            updateFocusFilter(focusFilter)
        }
        if let accounts = params["accounts"] as? [[String: Any]] {
            let valid = accounts.filter { TrayAccount(from: $0) != nil }
            let dropped = accounts.count - valid.count
            if dropped > 0 {
                AppLog.warn("Settings", "Dropped \(dropped) account row(s) with no account id")
            }
            self.accounts = valid
        }
        if let browserProfiles = params["browserProfiles"] as? [String: [[String: String]]] {
            self.browserProfiles = browserProfiles
        }
        if let browsers = params["browsers"] as? [[String: Any]] {
            self.browsers = browsers
        }
        if let defaultBrowser = params["defaultBrowser"] as? [String: Any] {
            self.defaultBrowser = defaultBrowser
        }
        if let version = params["appVersion"] as? String {
            appVersion = version
        }
    }

    // MARK: - Accounts

    @Published public var accounts: [[String: Any]] = []
    @Published public var browserProfiles: [String: [[String: String]]] = [:]
    /// The browsers the app can open links in, without `system`, as `{ id, name, isChromium }`.
    @Published public var browsers: [[String: Any]] = []
    /// The browser macOS opens `https` links with, as `{ id, name, bundleId, isChromium }`.
    @Published public var defaultBrowser: [String: Any] = [:]

    // MARK: - Info

    @Published public var appVersion: String = ""

    // MARK: - Default reader

    /// Whether Magimail holds the reader claim today, pushed from main.
    ///
    /// Electron answers this with `isDefaultProtocolClient`, so nothing here asks
    /// LaunchServices and the row never names another app: only the boolean crosses.
    @Published public var handlesDefaultReader = false

    /// Asks main to claim, which answers by pushing the new state back.
    public func claimDefaultReader() {
        transport?.sendEvent(method: "settings.changed", params: ["key": "claimDefaultReader", "value": true])
    }

    // MARK: - Suppress events during bulk update

    private var suppressEvents = false

    public func update(from dict: [String: Any]) {
        suppressEvents = true
        defer { suppressEvents = false }

        if let v = dict["handlesDefaultReader"] as? Bool {
            handlesDefaultReader = v
        }
        if let v = dict["theme"] as? String {
            theme = v
        }
        if let v = dict["pollIntervalSeconds"] as? Int {
            pollIntervalSeconds = v
        }
        if let v = dict["pollIntervalBatterySeconds"] as? Int {
            pollIntervalBatterySeconds = v
        }
        if let v = dict["inactiveAccountSuspendMinutes"] as? Int {
            inactiveAccountSuspendMinutes = v
        }
        if let v = dict["launchAtLogin"] as? Bool {
            launchAtLogin = v
        }
        if let v = dict["composeAccountPicker"] as? String {
            composeAccountPicker = v
        }
        if let v = dict["openLinksIn"] as? String {
            openLinksIn = v
        }
        if let v = dict["alwaysJoinInBrowser"] as? Bool {
            alwaysJoinInBrowser = v
        }
        if let v = dict["quickComposeHotkey"] as? String {
            quickComposeHotkey = v
        }
        if let v = dict["dockBadgeMode"] as? String {
            dockBadgeMode = v
        }
        if let v = dict["showMenuBarTray"] as? Bool {
            showMenuBarTray = v
        }
        if let v = dict["menuBarUnreadDisplay"] as? String {
            menuBarUnreadDisplay = v
        }
        if let v = dict["menuBarUnreadOnly"] as? Bool {
            menuBarUnreadOnly = v
        }
        if let v = dict["menuBarVerificationCodes"] as? Bool {
            menuBarVerificationCodes = v
        }
        if let v = dict["verificationCodeDurationMinutes"] as? Int {
            verificationCodeDurationMinutes = v
        }
        if let v = dict["hidePromotionAds"] as? Bool {
            hidePromotionAds = v
        }
        if let v = dict["hideSidebar"] as? Bool {
            hideSidebar = v
        }
        if let v = dict["transparentBackground"] as? Bool {
            transparentBackground = v
        }

        if let notifs = dict["notifications"] as? [String: String] {
            if let v = notifs["primary"] {
                notifPrimary = v
            }
            if let v = notifs["updates"] {
                notifUpdates = v
            }
            if let v = notifs["promotions"] {
                notifPromotions = v
            }
            if let v = notifs["social"] {
                notifSocial = v
            }
            if let v = notifs["forums"] {
                notifForums = v
            }
        }
    }

    private func emit(_ key: String, _ value: Any) {
        guard !suppressEvents else { return }
        transport?.sendEvent(method: "settings.changed", params: ["key": key, "value": value])
    }

    private func emitNotif(_ category: String, _ level: String) {
        guard !suppressEvents else { return }
        // Notifications are nested: send as a special key
        transport?.sendEvent(method: "settings.changed", params: [
            "key": "notifications.\(category)",
            "value": level,
        ])
    }
}

/// The shared account list editor reads the account list and the transport, and
/// nothing else of this model. Everything Magimail-specific stays out of `AppUI`.
extension SettingsModel: AccountListModel {}
