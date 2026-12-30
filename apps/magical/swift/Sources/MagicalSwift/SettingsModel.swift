import AppRPC
import AppUI
import Foundation
import SwiftUI

/// Observable settings state, mirrored from the main process and pushed back to
/// it on every change.
///
/// Deliberately narrow: it carries only settings the app actually acts on. A
/// toggle here that nothing reads is worse than a missing one — it reads as a
/// feature and silently does nothing.
@MainActor
public final class SettingsModel: ObservableObject {
    public static let shared = SettingsModel()

    public var transport: EventTransport?

    // MARK: - General

    @Published public var theme: String = "system" {
        didSet { emit("theme", theme) }
    }

    @Published public var launchAtLogin: Bool = false {
        didSet { emit("launchAtLogin", launchAtLogin) }
    }

    @Published public var addEventAccountPicker: String = "active" {
        didSet { emit("addEventAccountPicker", addEventAccountPicker) }
    }

    @Published public var keepAccountsOnSameDate: Bool = false {
        didSet { emit("keepAccountsOnSameDate", keepAccountsOnSameDate) }
    }

    @Published public var inactiveAccountSuspendMinutes: Int = 5 {
        didSet { emit("inactiveAccountSuspendMinutes", inactiveAccountSuspendMinutes) }
    }

    // MARK: - Notifications

    @Published public var meetingAlertsEnabled: Bool = true {
        didSet { emit("meetingAlertsEnabled", meetingAlertsEnabled) }
    }

    @Published public var meetingAlertLeadMinutes: Int = 5 {
        didSet { emit("meetingAlertLeadMinutes", meetingAlertLeadMinutes) }
    }

    @Published public var disabledAlertCalendarIds: [String] = [] {
        didSet { emit("disabledAlertCalendarIds", disabledAlertCalendarIds) }
    }

    /// Browser id for links that leave the app, or `system` to let macOS choose.
    @Published public var openLinksIn: String = "system" {
        didSet { emit("openLinksIn", openLinksIn) }
    }

    @Published public var alwaysJoinInBrowser: Bool = false {
        didSet { emit("alwaysJoinInBrowser", alwaysJoinInBrowser) }
    }

    /// Open Todoist task and project links in the Todoist app, falling back to the browser.
    @Published public var openTodoistLinksInApp: Bool = true {
        didSet { emit("openTodoistLinksInApp", openTodoistLinksInApp) }
    }

    @Published public var showMenuBarIcon: Bool = true {
        didSet { emit("showMenuBarIcon", showMenuBarIcon) }
    }

    @Published public var menuBarDisplayMode: String = "iconOnly" {
        didSet { emit("menuBarDisplayMode", menuBarDisplayMode) }
    }

    @Published public var showMenuBarAccountColor: Bool = true {
        didSet { emit("showMenuBarAccountColor", showMenuBarAccountColor) }
    }

    @Published public var dockBadgeMode: String = "allPending" {
        didSet { emit("dockBadgeMode", dockBadgeMode) }
    }

    // MARK: - Appearance

    @Published public var transparentBackground: Bool = true {
        didSet { emit("transparentBackground", transparentBackground) }
    }

    @Published public var hideSidebar: Bool = false {
        didSet { emit("hideSidebar", hideSidebar) }
    }

    @Published public var hideTasksTab: Bool = false {
        didSet { emit("hideTasksTab", hideTasksTab) }
    }

    @Published public var showCompletedTasks: Bool = true {
        didSet { emit("showCompletedTasks", showCompletedTasks) }
    }

    @Published public var showDeclinedEvents: Bool = true {
        didSet { emit("showDeclinedEvents", showDeclinedEvents) }
    }

    // MARK: - Focus Filter

    /// Read aloud in Settings → Notifications, from the counts the app pushed.
    ///
    /// The app reads `focus-filter.json` and owns the filter, so the counts arrive over the
    /// bridge and only the wording is decided here. The strings stay in the String Catalog
    /// rather than being sent across the bridge as English.
    @Published public var focusFilterStatus = String(localized: "Inactive (All calendars active)")

    /// Re-renders the status from what the app last reported.
    public func updateFocusFilter(_ json: [String: Any]) {
        let isActive = json["isActive"] as? Bool ?? false
        let accountCount = json["accountCount"] as? Int ?? 0
        let preventAccess = json["preventAccess"] as? Bool ?? false

        if !isActive {
            focusFilterStatus = String(localized: "Inactive (All calendars active)")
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
        if let calendars = params["calendars"] as? [[String: Any]] {
            let valid = calendars.compactMap { TrayCalendarItem(from: $0) }
            let dropped = calendars.count - valid.count
            if dropped > 0 {
                AppLog.warn("Settings", "Dropped \(dropped) calendar row(s) with no account or calendar id")
            }
            self.calendars = valid
        }
        if let version = params["appVersion"] as? String {
            appVersion = version
        }
    }

    // MARK: - Accounts & Calendars

    @Published public var accounts: [[String: Any]] = []
    @Published public var browserProfiles: [String: [[String: String]]] = [:]
    /// The browsers the app can open links in, without `system`, as `{ id, name, isChromium }`.
    @Published public var browsers: [[String: Any]] = []
    /// The browser macOS opens `https` links with, as `{ id, name, bundleId, isChromium }`.
    @Published public var defaultBrowser: [String: Any] = [:]

    @Published public var calendars: [TrayCalendarItem] = []

    public var accountsList: [TrayAccount] {
        accounts.compactMap { TrayAccount(from: $0) }
    }

    public var availableCalendars: [TrayCalendarItem] {
        if !calendars.isEmpty {
            return calendars
        }
        var list: [TrayCalendarItem] = []
        var seen = Set<String>()
        for account in accountsList {
            if !seen.contains(account.id) {
                seen.insert(account.id)
                list.append(TrayCalendarItem(
                    id: account.id,
                    accountId: account.id,
                    name: account.name,
                    colorHex: account.color
                ))
            }
        }
        return list
    }

    public func isAlertsEnabled(for calendar: TrayCalendarItem) -> Bool {
        !disabledAlertCalendarIds.contains(Self.alertKey(calendar))
            && !disabledAlertCalendarIds.contains(calendar.id)
    }

    public func setAlertsEnabled(_ enabled: Bool, for calendar: TrayCalendarItem) {
        let key = Self.alertKey(calendar)
        // The bare id is the older shape, which muted the calendar in every account. Taking
        // it out too is what lets this calendar be unmuted without the other account's copy
        // staying quiet.
        if enabled {
            disabledAlertCalendarIds.removeAll { $0 == key || $0 == calendar.id }
        } else if !disabledAlertCalendarIds.contains(key) {
            disabledAlertCalendarIds.append(key)
        }
    }

    /// Whether every calendar on this account raises alerts.
    ///
    /// An account with no calendars reads as enabled: the header checkbox is then the only
    /// thing in the group, and an unticked box over nothing says a mute that is not there.
    public func isAlertsEnabled(forAccount accountId: String) -> Bool {
        availableCalendars
            .filter { $0.accountId == accountId }
            .allSatisfy { isAlertsEnabled(for: $0) }
    }

    /// Mutes or unmutes every calendar on one account at once.
    ///
    /// Written as one change to `disabledAlertCalendarIds` rather than a loop of them: the
    /// property emits to the main process on every set, and a loop would send one message
    /// per calendar and persist an intermediate state on each.
    public func setAlertsEnabled(_ enabled: Bool, forAccount accountId: String) {
        let calendars = availableCalendars.filter { $0.accountId == accountId }
        guard !calendars.isEmpty else { return }

        let keys = Set(calendars.map { Self.alertKey($0) })
        let bare = Set(calendars.map(\.id))
        var next = disabledAlertCalendarIds.filter { !keys.contains($0) && !bare.contains($0) }
        if !enabled {
            next.append(contentsOf: keys.sorted())
        }
        disabledAlertCalendarIds = next
    }

    /// The key one calendar's alert mute is stored under: `accountId|calendarId`.
    ///
    /// The account as well as the calendar, because Google gives Birthdays, Tasks and each
    /// locale's holidays the same id in every account, and muting one account's must not
    /// silence another's.
    private static func alertKey(_ calendar: TrayCalendarItem) -> String {
        "\(calendar.accountId)|\(calendar.id)"
    }

    @Published public var appVersion: String = ""

    // MARK: - Default reader

    /// Whether Magical holds the reader claim today, pushed from main.
    ///
    /// Electron answers this with `isDefaultProtocolClient`, so nothing here asks
    /// LaunchServices and the row never names another app: only the boolean crosses.
    @Published public var handlesDefaultReader = false

    /// Asks main to claim, which answers by pushing the new state back.
    public func claimDefaultReader() {
        transport?.sendEvent(method: "settings.changed", params: ["key": "claimDefaultReader", "value": true])
    }

    /// Set while the main process is writing its own state in, so replaying it
    /// does not echo every value straight back as a user edit.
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
        if let v = dict["launchAtLogin"] as? Bool {
            launchAtLogin = v
        }
        if let v = dict["addEventAccountPicker"] as? String {
            addEventAccountPicker = v
        }
        if let v = dict["keepAccountsOnSameDate"] as? Bool {
            keepAccountsOnSameDate = v
        }
        if let v = dict["inactiveAccountSuspendMinutes"] as? Int {
            inactiveAccountSuspendMinutes = v
        }
        if let v = dict["meetingAlertsEnabled"] as? Bool {
            meetingAlertsEnabled = v
        }
        if let v = dict["meetingAlertLeadMinutes"] as? Int {
            meetingAlertLeadMinutes = v
        }
        if let v = dict["disabledAlertCalendarIds"] as? [String] {
            disabledAlertCalendarIds = v
        }
        if let v = dict["openLinksIn"] as? String {
            openLinksIn = v
        }
        if let v = dict["alwaysJoinInBrowser"] as? Bool {
            alwaysJoinInBrowser = v
        }
        if let v = dict["openTodoistLinksInApp"] as? Bool {
            openTodoistLinksInApp = v
        }
        if let v = dict["showMenuBarIcon"] as? Bool {
            showMenuBarIcon = v
        }
        if let v = dict["menuBarDisplayMode"] as? String {
            menuBarDisplayMode = v
        }
        if let v = dict["showMenuBarAccountColor"] as? Bool {
            showMenuBarAccountColor = v
        }
        if let v = dict["dockBadgeMode"] as? String {
            dockBadgeMode = v
        }
        if let v = dict["transparentBackground"] as? Bool {
            transparentBackground = v
        }
        if let v = dict["hideSidebar"] as? Bool {
            hideSidebar = v
        }
        if let v = dict["hideTasksTab"] as? Bool {
            hideTasksTab = v
        }
        if let v = dict["showCompletedTasks"] as? Bool {
            showCompletedTasks = v
        }
        if let v = dict["showDeclinedEvents"] as? Bool {
            showDeclinedEvents = v
        }
    }

    private func emit(_ key: String, _ value: Any) {
        guard !suppressEvents else { return }
        transport?.sendEvent(method: "settings.changed", params: ["key": key, "value": value])
    }
}

/// The shared account list editor reads the account list and the transport, and
/// nothing else of this model. Everything Magical-specific stays out of `AppUI`.
extension SettingsModel: AccountListModel {}
