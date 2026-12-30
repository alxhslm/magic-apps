import AppRPC
import AppUI
import Foundation
import SwiftUI

// MARK: - Tray Models

public struct TrayAccount: Identifiable, Equatable {
    public let id: String
    public let name: String
    public let color: String
    public let unreadCount: Int
    public let email: String
    public let needsAuth: Bool

    public init?(from dict: [String: Any]) {
        guard let id = dict["id"] as? String, !id.isEmpty else { return nil }
        self.id = id
        name = dict["name"] as? String ?? String(localized: "Unknown")
        color = dict["color"] as? String ?? "#039be5"
        unreadCount = dict["unreadCount"] as? Int ?? (dict["pendingRsvpCount"] as? Int ?? 0)
        email = dict["email"] as? String ?? ""
        needsAuth = dict["needsAuth"] as? Bool ?? false
    }

    public init(id: String, name: String, color: String, unreadCount: Int = 0, email: String = "", needsAuth: Bool = false) {
        self.id = id
        self.name = name
        self.color = color
        self.unreadCount = unreadCount
        self.email = email
        self.needsAuth = needsAuth
    }
}

enum TrayFormatters {
    static let dateFormatter: DateFormatter = {
        let df = DateFormatter()
        df.dateFormat = "yyyy-MM-dd"
        df.timeZone = .current
        return df
    }()

    static let monthYearFormatter = TimeDisplay.dateFormatter(template: "yMMMM")

    static let dayOfWeekFormatter: DateFormatter = {
        let df = DateFormatter()
        df.dateFormat = "EEE"
        df.timeZone = .current
        return df
    }()

    static let dayNumberFormatter: DateFormatter = {
        let df = DateFormatter()
        df.dateFormat = "d"
        df.timeZone = .current
        return df
    }()

    static let monthNameFormatter: DateFormatter = {
        let df = DateFormatter()
        df.dateFormat = "MMMM"
        df.timeZone = .current
        return df
    }()
}

public struct TrayCalendarItem: Identifiable, Equatable {
    public let id: String
    public let accountId: String
    public let name: String
    public let colorHex: String

    public init(id: String, accountId: String, name: String, colorHex: String) {
        self.id = id
        self.accountId = accountId
        self.name = name
        self.colorHex = colorHex
    }

    public init?(from dict: [String: Any]) {
        guard let id = dict["id"] as? String, !id.isEmpty,
              let accountId = dict["accountId"] as? String, !accountId.isEmpty
        else { return nil }
        self.id = id
        self.accountId = accountId
        name = dict["name"] as? String ?? String(localized: "Calendar")
        colorHex = dict["colorHex"] as? String ?? "#039be5"
    }
}

/// The answers `tray.rsvp` carries.
///
/// Spelled out rather than numbered. Nothing downstream is numeric — the main process turns
/// the value straight back into a string and clicks Google's own Yes, No or Maybe button —
/// so a number was only ever an encoding to get wrong, and it was: the numbering collided
/// with the `myResponseStatus` codes the poller reports, where `2` means tentative rather
/// than declined.
public enum RsvpReply {
    public static let yes = "yes"
    public static let maybe = "maybe"
    public static let no = "no"
}

/// What kind of entry an event is, as the poller reports it.
///
/// Mirrors `EVENT_TYPE` in `calendar-decoder.ts`, which reads it off the wire. Only the
/// kinds something here draws differently are named.
public enum TrayEventKind {
    public static let focusTime = 7
    public static let task = 9
    public static let workingLocation = 10
    public static let workingLocationOneOff = 11
    public static let birthday = 13
}

public struct TrayEvent: Identifiable, Equatable {
    /// Google's id for the event. It is shared by every account holding the same meeting, so it
    /// is not the row identity; `id` joins it to the account.
    public let eventId: String
    public let accountId: String
    /// Every calendar of the account's that holds this event.
    ///
    /// Plural because an event sits on several at once: an interview is on the recruiting
    /// calendar that created it and on the calendar of everyone attending. The filter drops
    /// the event only when it hides all of them.
    public let calendarIds: [String]
    public let calendarName: String?
    public let summary: String
    public let startTime: Date
    public let endTime: Date
    public let isAllDay: Bool
    public let eventType: Int
    public let colorHex: String
    public let conferenceUrl: String?
    public let location: String?
    public let myResponseStatus: Int
    public let organizerEmail: String?
    public let webUrl: String?
    public let isCompleted: Bool

    public init?(from dict: [String: Any]) {
        guard let accountId = dict["accountId"] as? String, !accountId.isEmpty else { return nil }
        self.accountId = accountId
        eventId = dict["id"] as? String ?? UUID().uuidString
        calendarIds = dict["calendarIds"] as? [String] ?? []
        calendarName = dict["calendarName"] as? String
        summary = dict["summary"] as? String ?? String(localized: "Untitled Event")

        if let startMs = dict["startTime"] as? Double {
            startTime = Date(timeIntervalSince1970: startMs / 1000)
        } else if let startMs = dict["startTime"] as? Int {
            startTime = Date(timeIntervalSince1970: Double(startMs) / 1000)
        } else if let startIso = dict["startTime"] as? String, let parsed = ISO8601DateFormatter().date(from: startIso) {
            startTime = parsed
        } else {
            startTime = Date()
        }

        if let endMs = dict["endTime"] as? Double {
            endTime = Date(timeIntervalSince1970: endMs / 1000)
        } else if let endMs = dict["endTime"] as? Int {
            endTime = Date(timeIntervalSince1970: Double(endMs) / 1000)
        } else if let endIso = dict["endTime"] as? String, let parsed = ISO8601DateFormatter().date(from: endIso) {
            endTime = parsed
        } else {
            endTime = startTime.addingTimeInterval(3600)
        }

        isAllDay = dict["isAllDay"] as? Bool ?? false
        eventType = dict["eventType"] as? Int ?? 0
        colorHex = dict["colorHex"] as? String ?? (dict["color"] as? String ?? "#039be5")
        conferenceUrl = dict["conferenceUrl"] as? String
        location = dict["location"] as? String
        myResponseStatus = dict["myResponseStatus"] as? Int ?? -1
        organizerEmail = dict["organizerEmail"] as? String
        webUrl = dict["webUrl"] as? String
        isCompleted = dict["isCompleted"] as? Bool ?? false
    }

    /// The glyph that says what kind of entry this is, drawn before the title.
    ///
    /// One glyph, because `eventType` holds one value: an entry is a birthday, or a task,
    /// or a working location, never two at once.
    ///
    /// A birthday and a task each arrive down the primary calendar's feed rather than on a
    /// calendar of their own, so only this separates them from an appointment.
    public var kindGlyph: EventKindGlyph? {
        switch eventType {
        case TrayEventKind.birthday:
            EventKindGlyph(symbol: "birthday.cake", label: String(localized: "Birthday"))
        case TrayEventKind.focusTime:
            EventKindGlyph(symbol: "headphones", label: String(localized: "Focus time"))
        case TrayEventKind.task:
            if isCompleted {
                EventKindGlyph(symbol: "checkmark.circle", label: String(localized: "Completed task"))
            } else {
                EventKindGlyph(symbol: "circle", label: String(localized: "Task"))
            }
        case TrayEventKind.workingLocation, TrayEventKind.workingLocationOneOff:
            workingLocationGlyph(title: summary)
        default:
            nil
        }
    }

    /// Whether this is a Google Task rather than an appointment.
    ///
    /// A task is completed and deleted through controls of its own, and neither the word
    /// "event" nor an editor route applies to it.
    public var isTask: Bool {
        eventType == TrayEventKind.task
    }

    /// Identifies the row across every account.
    ///
    /// Google's event id is not unique across accounts: it serves the holiday and birthday
    /// feeds under one id to every account, and the same meeting can sit on two accounts'
    /// calendars at once. Actions send `eventId`, so a row still names the copy it drew;
    /// `id` keeps one account's copy from taking the other's row in a `ForEach`.
    public var id: String {
        eventRowIdentity(accountId: accountId, eventId: eventId)
    }

    public var responseState: EventResponseState {
        EventResponseState(myResponseStatus: myResponseStatus)
    }

    public var needsRsvp: Bool {
        myResponseStatus == 0
    }

    /// `-1` means the poller found no invitation for this user, which is what an event they
    /// own looks like. Anything from `0` up is an invitation they can answer.
    public var isInvitation: Bool {
        myResponseStatus >= 0
    }

    public var isTentative: Bool {
        myResponseStatus == 2
    }

    public var isDeclined: Bool {
        responseState == .declined
    }

    /// The calendar day this entry is filed under, as local midnight.
    ///
    /// The agenda, the mini month and the density dots all read this through `dateKey`, so an
    /// all-day entry is grouped, labelled and dotted on the date it is on rather than the Mac's
    /// day for the midnight-UTC instant that carries it. A timed entry keeps the Mac's day.
    var scheduleDay: Date {
        allDayCalendarDay(startTime, isAllDay: isAllDay)
    }

    /// The last calendar day this entry covers, as local midnight.
    public var lastCoveredDay: Date {
        if isAllDay {
            let lastDayInstant = endTime.addingTimeInterval(-1)
            return allDayCalendarDay(lastDayInstant, isAllDay: true)
        } else {
            let endEffective = endTime.addingTimeInterval(-1)
            return Calendar.current.startOfDay(for: max(startTime, endEffective))
        }
    }

    /// Whether this event occurs on, or spans across, the given calendar day.
    public func occurs(on date: Date, calendar: Calendar = .current) -> Bool {
        let dayStart = calendar.startOfDay(for: date)
        guard let dayEnd = calendar.date(byAdding: .day, value: 1, to: dayStart) else { return false }

        if isAllDay {
            let startDay = scheduleDay
            let endDay = lastCoveredDay
            return dayStart >= startDay && dayStart <= endDay
        } else {
            return startTime < dayEnd && endTime > dayStart
        }
    }

    public var dateKey: String {
        TrayFormatters.dateFormatter.string(from: scheduleDay)
    }

    public var formattedTime: String {
        if isAllDay {
            return String(localized: "All day")
        }
        let start = TimeDisplay.time.string(from: startTime)
        let end = TimeDisplay.time.string(from: endTime)
        return "\(start) – \(end)"
    }

    /// Formatted time string adjusted for a specific day when an event spans across midnight.
    public func formattedTime(on date: Date, calendar: Calendar = .current) -> String {
        if isAllDay {
            return String(localized: "All day")
        }
        let dayStart = calendar.startOfDay(for: date)
        guard let dayEnd = calendar.date(byAdding: .day, value: 1, to: dayStart) else {
            return formattedTime
        }
        let startsBefore = startTime < dayStart
        let endsAfter = endTime > dayEnd

        let timeDf = TimeDisplay.time
        if startsBefore, endsAfter {
            return String(localized: "All day (multi-day)")
        } else if startsBefore {
            return "→ \(timeDf.string(from: endTime))"
        } else if endsAfter {
            return "\(timeDf.string(from: startTime)) →"
        } else {
            return "\(timeDf.string(from: startTime)) – \(timeDf.string(from: endTime))"
        }
    }

    /// Named only where the name earns its place, and worded exactly as
    /// `conferenceLabel` in `notification-manager.ts` words it. One meeting reaching the
    /// user twice, once in a banner and once here, must not read two ways.
    public var conferenceServiceName: String? {
        guard let url = conferenceUrl?.lowercased() else { return nil }
        if url.contains("meet.google.com") {
            return "Google Meet"
        }
        if url.contains("zoom.us") {
            return "Zoom"
        }
        if url.contains("teams.microsoft.com") || url.contains("teams.live.com") {
            return "Microsoft Teams"
        }
        return String(localized: "Video call")
    }

    /// Trimmed non-empty location string, or `nil` when absent or whitespace-only.
    public var trimmedLocation: String? {
        guard let raw = location?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return nil
        }
        return raw
    }

    /// URL that opens the event's location: directly when it is already an `http(s)` URL,
    /// or as a Google Maps search query otherwise.
    public var locationMapsUrl: URL? {
        guard let loc = trimmedLocation else { return nil }
        if let url = URL(string: loc),
           let scheme = url.scheme?.lowercased(),
           scheme == "http" || scheme == "https",
           url.host?.isEmpty == false
        {
            var normalized = URLComponents(url: url, resolvingAgainstBaseURL: false)
            normalized?.scheme = scheme
            return normalized?.url ?? url
        }
        var components = URLComponents()
        components.scheme = "https"
        components.host = "www.google.com"
        components.path = "/maps/search/"
        components.queryItems = [
            URLQueryItem(name: "api", value: "1"),
            URLQueryItem(name: "query", value: loc),
        ]
        return components.url
    }
}

// MARK: - Tray Observable Model

/// Selection state for the popover agenda and mini month.
///
/// Kept apart from `TrayModel` so scrolling the agenda does not publish through the whole
/// popover and redraw its header, search field, hero band and footer.
@MainActor
public final class TrayAgendaState: ObservableObject {
    @Published public var selectedDate: Date = .init()
    /// The day under the pointer in the agenda, drawn as the mini month's selection while set.
    @Published public var hoveredDate: Date? = nil
    @Published public var displayedMonthDate: Date = .init()
    @Published public var requestedScrollDate: Date? = nil
    /// Bumped on every scroll request so asking for the same date twice still fires.
    @Published public var scrollRequestToken: Int = 0

    public var highlightedDate: Date {
        hoveredDate ?? selectedDate
    }
}

@MainActor
public final class TrayModel: ObservableObject {
    public static let shared = TrayModel()

    @Published public var accounts: [TrayAccount] = []
    @Published public var disabledCalendars: Set<CalendarRef> = [] {
        didSet { invalidateCaches() }
    }

    /// What the active Focus filter silences, each keyed by account and calendar.
    ///
    /// The app reads `focus-filter.json` and owns the filter, and the agenda is drawn here in
    /// Swift, so the resolved set arrives in `tray.update` rather than being read here. It is
    /// resolved once, and the same set goes into the widget snapshot.
    @Published public var silencedByFocus: Set<CalendarRef> = [] {
        didSet { invalidateCaches() }
    }

    /// Whether a Focus filter is holding anything back at all.
    ///
    /// Kept apart from the set because a filter can be active and silence nothing this
    /// account has, which is the difference between a filled filter glyph and an empty one.
    @Published public var isFocusActive: Bool = false {
        didSet { invalidateCaches() }
    }

    @Published public var selectedAccountId: String? = nil
    @Published public var events: [TrayEvent] = [] {
        didSet { invalidateCaches() }
    }

    @Published public var isCalendarCollapsed: Bool = false

    public let agenda = TrayAgendaState()

    public var selectedDate: Date {
        get { agenda.selectedDate }
        set { agenda.selectedDate = newValue }
    }

    /// The day under the pointer in the agenda. The mini month draws this as its
    /// selection while it is set, so hovering an event highlights its date without
    /// moving the agenda.
    public var hoveredDate: Date? {
        get { agenda.hoveredDate }
        set { agenda.hoveredDate = newValue }
    }

    public var displayedMonthDate: Date {
        get { agenda.displayedMonthDate }
        set { agenda.displayedMonthDate = newValue }
    }

    public var requestedScrollDate: Date? {
        get { agenda.requestedScrollDate }
        set { agenda.requestedScrollDate = newValue }
    }

    /// Bumped on every scroll request so a repeat of the same date still fires. See the
    /// sidebar's copy for why `onChange` on the date alone is not enough.
    public var scrollRequestToken: Int {
        get { agenda.scrollRequestToken }
        set { agenda.scrollRequestToken = newValue }
    }

    public var highlightedDate: Date {
        agenda.highlightedDate
    }

    @Published public var isOffline: Bool = false
    /// A Workspace administrator is refusing Calendar's own web endpoint for an account.
    ///
    /// Separate from `isOffline` (the network is fine) and from the sign-in state (no
    /// credential the user can enter will lift an organisation policy).
    @Published public var isRestricted: Bool = false
    /// When the calendars that have stopped reading last read successfully.
    ///
    /// The oldest among them, chosen in the main process, so the banner names the worst
    /// case rather than an average nothing experienced. Nil while everything is reading.
    @Published public var lastSyncedAt: Date? = nil
    @Published public var showCountdown: Bool = true
    @Published public var menuBarDisplayMode: String = "iconOnly"

    @Published public var showMenuBarAccountColor: Bool = true
    @Published public var showCompletedTasks: Bool = true {
        didSet { invalidateCaches() }
    }

    @Published public var showDeclinedEvents: Bool = true {
        didSet { invalidateCaches() }
    }

    @Published public var isRefreshing: Bool = false

    private var cachedFilteredEvents: [TrayEvent]?
    private var cachedDensityDots: [String: [Color]]?
    private var cachedGroupedDays: [DayScheduleGroup]?
    private var cachedFeedItems: [ScheduleFeedItem]?
    /// Changes whenever the derived feed can differ, so SwiftUI can skip rebuilding the
    /// agenda body for selection-only updates.
    public private(set) var feedRevision: Int = 0

    public func invalidateCaches() {
        feedRevision &+= 1
        cachedFilteredEvents = nil
        cachedDensityDots = nil
        cachedGroupedDays = nil
        cachedFeedItems = nil
    }

    /// Callback when collapse state changes so it can be saved in preferences
    public var onCollapseToggled: ((Bool) -> Void)?

    /// Fired when the user hides or shows a calendar. The controller persists the set and
    /// redraws the status item; the title reads `filteredEvents`, so without this it keeps
    /// counting down to a meeting on a calendar that has just been hidden.
    public var onCalendarFilterChanged: (([[String: String]]) -> Void)?

    /// Fired when the user toggles showing completed tasks in the menu bar.
    public var onShowCompletedTasksChanged: ((Bool) -> Void)?

    public func setShowCompletedTasks(_ show: Bool) {
        showCompletedTasks = show
        onShowCompletedTasksChanged?(show)
    }

    public func toggleShowCompletedTasks() {
        setShowCompletedTasks(!showCompletedTasks)
    }

    /// Fired when the user toggles showing declined events in the menu bar.
    public var onShowDeclinedEventsChanged: ((Bool) -> Void)?

    public func setShowDeclinedEvents(_ show: Bool) {
        showDeclinedEvents = show
        onShowDeclinedEventsChanged?(show)
    }

    public func toggleShowDeclinedEvents() {
        setShowDeclinedEvents(!showDeclinedEvents)
    }

    public var hasTasks: Bool {
        events.contains { $0.isTask }
    }

    public init() {}

    public func update(from params: [String: Any]) {
        isRefreshing = false
        if let rawAccounts = params["accounts"] as? [[String: Any]] {
            let parsed = rawAccounts.compactMap { TrayAccount(from: $0) }
            let dropped = rawAccounts.count - parsed.count
            if dropped > 0 {
                AppLog.warn("Tray", "Dropped \(dropped) account row(s) with no account id")
            }
            if parsed != accounts {
                accounts = parsed
            }
        }
        if let rawCalendars = params["calendars"] as? [[String: Any]] {
            // A calendar names the account it belongs to, so one without an account is dropped
            // rather than drawn against nobody.
            let parsed = rawCalendars.compactMap { TrayCalendarItem(from: $0) }
            let dropped = rawCalendars.count - parsed.count
            if dropped > 0 {
                AppLog.warn("Tray", "Dropped \(dropped) calendar row(s) with no account or calendar id")
            }
            if parsed != explicitCalendars {
                explicitCalendars = parsed
            }
        }
        // The menu bar and the companion sidebar each hold their own copy, and each toggles
        // it at once while the main process persists it. Revision order
        // is what keeps those copies agreeing: a push that is not newer than the last one
        // applied is a payload from before the user's toggle and must not undo it, while a
        // newer one is the other surface's change and must be applied. A permanent
        // "this session's choice wins" flag cannot do both, and is why a filter set in one
        // surface stayed stale in the other.
        //
        // Logged because the two halves fail identically from the outside: a filter that was
        // never saved and one that was saved and never applied both read as a filter that
        // forgot itself. The saving half goes to `main.log` and this one to OSLog, so
        // comparing the two means reading both.
        if let hidden = params["hiddenCalendars"] as? [[String: Any]] {
            let revision = params["hiddenCalendarsRevision"] as? Int
            let isNewer = revision.map { $0 > lastAppliedFilterRevision } ?? true
            if isNewer {
                if let revision {
                    lastAppliedFilterRevision = revision
                }
                let parsed: Set<CalendarRef> = Set(hidden.compactMap { entry in
                    guard let accountId = entry["accountId"] as? String, !accountId.isEmpty,
                          let calendarId = entry["calendarId"] as? String else { return nil }
                    return CalendarRef(accountId: accountId, calendarId: calendarId)
                })
                let dropped = hidden.count - parsed.count
                if dropped > 0 {
                    AppLog.warn("Tray", "Dropped \(dropped) hidden calendar row(s) with no account or calendar id")
                }
                if parsed != disabledCalendars {
                    disabledCalendars = parsed
                }
                AppLog.info("Tray", "Applied \(hidden.count) stored hidden calendar(s)")
            } else if let revision {
                AppLog.info(
                    "Tray",
                    "Ignored \(hidden.count) hidden calendar(s) at revision \(revision); already at \(lastAppliedFilterRevision)"
                )
            }
        }
        // Absent means this push did not carry the filter, which is the case for the
        // filter-only update that follows a calendar toggle.
        if let focusActive = params["isFocusActive"] as? Bool, focusActive != isFocusActive {
            isFocusActive = focusActive
        }
        if let silenced = params["silencedCalendars"] as? [[String: Any]] {
            let parsed: Set<CalendarRef> = Set(silenced.compactMap { entry in
                guard let accountId = entry["accountId"] as? String, !accountId.isEmpty,
                      let calendarId = entry["calendarId"] as? String else { return nil }
                return CalendarRef(accountId: accountId, calendarId: calendarId)
            })
            let dropped = silenced.count - parsed.count
            if dropped > 0 {
                AppLog.warn("Tray", "Dropped \(dropped) Focus-silenced calendar row(s) with no account or calendar id")
            }
            if parsed != silencedByFocus {
                silencedByFocus = parsed
            }
        }
        if let rawEvents = params["events"] as? [[String: Any]] {
            // Validate timestamps are within the plausible calendar century span (1900–2100)
            let minDate = Date(timeIntervalSince1970: -2_208_988_800) // 1900-01-01
            let maxDate = Date(timeIntervalSince1970: 4_102_444_800) // 2100-01-01
            let withAccount = rawEvents.compactMap { TrayEvent(from: $0) }
            let dropped = rawEvents.count - withAccount.count
            if dropped > 0 {
                AppLog.warn("Tray", "Dropped \(dropped) event row(s) with no account id")
            }
            let parsed = withAccount
                .filter { $0.startTime >= minDate && $0.startTime <= maxDate }
                .sorted { $0.startTime < $1.startTime }
            if parsed != events {
                events = parsed
            }
        }
        if let activeAcc = params["activeAccountId"] as? String, accounts.contains(where: { $0.id == activeAcc }) {
            if selectedAccountId == nil || !accounts.contains(where: { $0.id == selectedAccountId }) {
                selectedAccountId = activeAcc
            }
        } else if let selected = selectedAccountId, !accounts.contains(where: { $0.id == selected }) {
            selectedAccountId = nil
        }
        if let collapsed = params["isCalendarCollapsed"] as? Bool, collapsed != isCalendarCollapsed {
            isCalendarCollapsed = collapsed
        }
        if let offline = params["isOffline"] as? Bool, offline != isOffline {
            isOffline = offline
        }
        if let restricted = params["isRestricted"] as? Bool, restricted != isRestricted {
            isRestricted = restricted
        }
        // Absent means nothing is stalled, so the banner has to clear rather than keep
        // the last age it was told; a stale reading left on screen is the defect this
        // banner exists to prevent, one level up.
        // Both number types, as the event timestamps are read: a whole number of
        // milliseconds arrives from `JSON.stringify` with no decimal point, decodes as
        // `Int`, and `as? Double` alone returns nil for it.
        let parsedSyncedAt: Date? = if let synced = params["lastSyncedAt"] as? Double {
            Date(timeIntervalSince1970: synced / 1000)
        } else if let synced = params["lastSyncedAt"] as? Int {
            Date(timeIntervalSince1970: Double(synced) / 1000)
        } else {
            nil
        }
        if parsedSyncedAt != lastSyncedAt {
            lastSyncedAt = parsedSyncedAt
        }
        if let colored = params["showMenuBarAccountColor"] as? Bool, colored != showMenuBarAccountColor {
            showMenuBarAccountColor = colored
        }
        if let mode = params["menuBarDisplayMode"] as? String, mode != menuBarDisplayMode {
            menuBarDisplayMode = mode
        }
        if let showCompleted = params["showCompletedTasks"] as? Bool, showCompleted != showCompletedTasks {
            showCompletedTasks = showCompleted
        }
        if let showDeclined = params["showDeclinedEvents"] as? Bool, showDeclined != showDeclinedEvents {
            showDeclinedEvents = showDeclined
        }
    }

    @Published public var explicitCalendars: [TrayCalendarItem] = []
    /// The newest `hiddenCalendarsRevision` this model has applied. -1 applies the first
    /// push, including one from an older main process that carried no revision.
    private var lastAppliedFilterRevision: Int = -1

    /// Available calendars derived from explicit list or fallback to accounts
    public var availableCalendars: [TrayCalendarItem] {
        if !explicitCalendars.isEmpty {
            return explicitCalendars
        }

        var list: [TrayCalendarItem] = []
        var seen = Set<String>()

        // Fallback: configured accounts only (never meeting organizers from events)
        for account in accounts {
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

    /// Whether anything is being held back, by the user's own filter or by a Focus. Drives
    /// the filled filter glyph, which is the only thing on the popover that says the
    /// agenda is not the whole day.
    public var isFilteringCalendars: Bool {
        !disabledCalendars.isEmpty || isFocusActive
    }

    /// Whether the user's own filter is holding something back, which is the only part
    /// "Show All Calendars" can give back.
    public var isUserFilteringCalendars: Bool {
        !disabledCalendars.isEmpty
    }

    public func toggleCalendar(_ calendar: TrayCalendarItem) {
        let ref = CalendarRef(accountId: calendar.accountId, calendarId: calendar.id)
        if disabledCalendars.contains(ref) {
            disabledCalendars.remove(ref)
        } else {
            disabledCalendars.insert(ref)
        }
        AppLog.info("Tray", "Calendar filter changed; \(disabledCalendars.count) hidden")
        onCalendarFilterChanged?(serialisedFilter())
    }

    public func showAllCalendars() {
        disabledCalendars.removeAll()
        AppLog.info("Tray", "Showing all calendars")
        onCalendarFilterChanged?([])
    }

    /// The filter as the main process stores it, ordered so a rewrite is stable.
    private func serialisedFilter() -> [[String: String]] {
        disabledCalendars
            .sorted { ($0.accountId, $0.calendarId) < ($1.accountId, $1.calendarId) }
            .map { ["accountId": $0.accountId, "calendarId": $0.calendarId] }
    }

    public func isCalendarVisible(_ calendar: TrayCalendarItem) -> Bool {
        !disabledCalendars.contains(CalendarRef(accountId: calendar.accountId, calendarId: calendar.id))
            && !isSilencedByFocus(calendar)
    }

    /// Whether the active Focus filter silences this calendar.
    ///
    /// Takes the row rather than its id, because a calendar id does not identify a calendar
    /// on its own. Google gives Birthdays, Tasks and each locale's holidays the same id in
    /// every account, so an id looked up across the whole list finds whichever account
    /// happens to come first and answers for that one.
    ///
    /// Kept apart from `disabledCalendars` rather than folded into it. That set is the
    /// user's own filter and is persisted by the main process, so a Focus writing into it
    /// would edit a choice the user made and not give it back when the Focus ended.
    public func isSilencedByFocus(_ calendar: TrayCalendarItem) -> Bool {
        silencedByFocus.contains(
            CalendarRef(accountId: calendar.accountId, calendarId: calendar.id)
        )
    }

    /// Whether a Focus silences every calendar the event is on.
    ///
    /// Every rather than any: a Work Focus that quietens a recruiting calendar has not asked
    /// to lose an interview the user is attending on their own calendar.
    private func isSilencedByFocus(_ event: TrayEvent) -> Bool {
        guard !event.calendarIds.isEmpty else { return false }
        return event.calendarIds.allSatisfy {
            silencedByFocus.contains(CalendarRef(accountId: event.accountId, calendarId: $0))
        }
    }

    /// Everything the menu bar draws: the status item title, the agenda, the mini month's
    /// dots, and the hero card.
    ///
    /// One list for all of them, so they cannot contradict each other. A title counting
    /// down to a lunch the agenda does not list reads as a bug whichever half is right, and
    /// a Focus that quietens the popover while leaving the title announcing the same
    /// meeting has not done what was asked of it.
    public var filteredEvents: [TrayEvent] {
        if let cached = cachedFilteredEvents {
            return cached
        }
        let filtered = events.filter { event in
            if !showCompletedTasks, event.isTask, event.isCompleted {
                return false
            }
            if !showDeclinedEvents, event.isDeclined {
                return false
            }
            // The account's own row carries its id as a calendar id, so hiding a whole
            // account is the same shape as hiding one of its calendars.
            if disabledCalendars.contains(CalendarRef(accountId: event.accountId, calendarId: event.accountId)) {
                return false
            }
            // Only when every calendar holding the event is hidden. Hiding one of them says
            // nothing about the others: an interview on a recruiting calendar and on the
            // user's own stays in their day when they hide the recruiting one.
            if !event.calendarIds.isEmpty, event.calendarIds.allSatisfy({
                disabledCalendars.contains(CalendarRef(accountId: event.accountId, calendarId: $0))
            }) {
                return false
            }
            return !isSilencedByFocus(event)
        }
        cachedFilteredEvents = filtered
        return filtered
    }

    /// Pre-computed density dots by local day key "yyyy-MM-dd"
    public var densityDotsByDay: [String: [Color]] {
        if let cached = cachedDensityDots {
            return cached
        }
        var map: [String: [Color]] = [:]
        let calendar = Calendar.current
        let df = TrayFormatters.dateFormatter

        for event in filteredEvents {
            let color = Color(hex: event.colorHex)
            var currentDay = event.scheduleDay
            let lastDay = event.lastCoveredDay
            var dayCount = 0

            while currentDay <= lastDay, dayCount < 60 {
                let key = df.string(from: currentDay)
                var list = map[key] ?? []
                if !list.contains(color), list.count < 4 {
                    list.append(color)
                    map[key] = list
                }
                guard let nextDay = calendar.date(byAdding: .day, value: 1, to: currentDay) else { break }
                currentDay = nextDay
                dayCount += 1
            }
        }
        cachedDensityDots = map
        return map
    }

    public struct DayScheduleGroup: Identifiable, Equatable {
        public let id: String
        public let date: Date
        public let dayLabel: String
        public let dateNumber: String
        public let events: [TrayEvent]
    }

    /// Events grouped by calendar day
    public var groupedScheduleDays: [DayScheduleGroup] {
        if let cached = cachedGroupedDays {
            return cached
        }
        let calendar = Calendar.current
        var groups: [String: [TrayEvent]] = [:]
        var order: [String] = []

        for event in filteredEvents {
            let key = event.dateKey
            if groups[key] == nil {
                groups[key] = []
                order.append(key)
            }
            groups[key]?.append(event)
        }

        // Sorted by the day each group belongs to, not by arrival: the sender's order is by instant,
        // and a still-running all-day entry's midnight-UTC start is the previous evening west of UTC,
        // so left alone it would head the feed with a later date below an earlier one.
        let sortedOrder = order.sorted { a, b in
            (groups[a]?.first?.scheduleDay ?? .distantPast) <
                (groups[b]?.first?.scheduleDay ?? .distantPast)
        }
        let result = sortedOrder.compactMap { key -> DayScheduleGroup? in
            // Sorted here rather than trusted from the sender. `tray.update` happens to
            // arrive in time order, but the agenda is a chronological feed and the now
            // rule is placed by position, so the order has to be this view's own promise.
            guard let groupEvents = groups[key]?.sorted(by: { $0.startTime < $1.startTime }),
                  let first = groupEvents.first
            else { return nil }
            // The group is headed by the day its entries belong to, not by the instant the
            // earliest one carries: an all-day entry's midnight-UTC start is the evening before
            // west of UTC, which would head the group with the wrong date.
            let day = first.scheduleDay
            let dayLabel = TrayFormatters.dayOfWeekFormatter.string(from: day).uppercased()
            let dayNum = TrayFormatters.dayNumberFormatter.string(from: day)
            return DayScheduleGroup(
                id: key,
                date: calendar.startOfDay(for: day),
                dayLabel: dayLabel,
                dateNumber: dayNum,
                events: groupEvents
            )
        }
        cachedGroupedDays = result
        return result
    }

    public enum ScheduleFeedItem: Identifiable, Equatable {
        case day(DayScheduleGroup)
        case emptyPeriod(id: String, text: String, date: Date)
        case monthHeader(id: String, title: String, date: Date)

        public var id: String {
            switch self {
            case let .day(group): group.id
            case let .emptyPeriod(id, _, _): id
            case let .monthHeader(id, _, _): id
            }
        }

        public var date: Date {
            switch self {
            case let .day(group): group.date
            case let .emptyPeriod(_, _, date): date
            case let .monthHeader(_, _, date): date
            }
        }
    }

    /// Complete chronological schedule feed with day groups, empty period dividers,
    /// and month boundary headers matching Google Calendar iOS / Web.
    public var scheduleFeedItems: [ScheduleFeedItem] {
        if let cached = cachedFeedItems {
            return cached
        }
        let days = groupedScheduleDays
        guard !days.isEmpty else { return [] }

        let calendar = Calendar.current
        var items: [ScheduleFeedItem] = []
        var prevDate: Date? = nil

        for group in days {
            let currDate = calendar.startOfDay(for: group.date)

            if let prev = prevDate {
                // 1. Check for gap between events (>= 2 days apart)
                let daysBetween = calendar.dateComponents([.day], from: prev, to: currDate).day ?? 0
                if daysBetween >= 2,
                   let gapStart = calendar.date(byAdding: .day, value: 1, to: prev),
                   let gapEnd = calendar.date(byAdding: .day, value: -1, to: currDate)
                {
                    let startDay = calendar.component(.day, from: gapStart)
                    let endDay = calendar.component(.day, from: gapEnd)
                    let startMonth = TrayFormatters.monthNameFormatter.string(from: gapStart)
                    let endMonth = TrayFormatters.monthNameFormatter.string(from: gapEnd)

                    let gapText: String = if startMonth == endMonth {
                        startDay == endDay
                            ? "\(startMonth) \(startDay)"
                            : "\(startMonth) \(startDay) – \(endDay)"
                    } else {
                        "\(startMonth) \(startDay) – \(endMonth) \(endDay)"
                    }

                    let gapId = "gap_\(TrayFormatters.dateFormatter.string(from: gapStart))_\(TrayFormatters.dateFormatter.string(from: gapEnd))"
                    items.append(.emptyPeriod(id: gapId, text: gapText, date: gapStart))
                }

                // 2. Check for month boundary
                if !calendar.isDate(prev, equalTo: currDate, toGranularity: .month) {
                    let monthTitle = TrayFormatters.monthYearFormatter.string(from: currDate)
                    let headerId = "month_\(TrayFormatters.dateFormatter.string(from: currDate))"
                    items.append(.monthHeader(id: headerId, title: monthTitle, date: currDate))
                }
            }

            items.append(.day(group))
            prevDate = currDate
        }

        cachedFeedItems = items
        return items
    }

    /// The event currently under way, if any.
    ///
    /// If multiple meetings overlap, the one that started most recently wins so back-to-back
    /// and newly started meetings immediately take over the Join action.
    public func activeEvent(now: Date = Date()) -> TrayEvent? {
        let active = filteredEvents.filter { event in
            !event.isAllDay && !event.isCompleted && event.startTime <= now && event.endTime > now
        }
        return active.max(by: { $0.startTime < $1.startTime })
    }

    /// The next event starting later today, if any.
    public func upcomingEvent(
        within minutes: Int? = nil,
        now: Date = Date(),
        calendar: Calendar = .current
    ) -> (event: TrayEvent, minutesUntil: Int)? {
        let endOfToday = calendar.date(bySettingHour: 23, minute: 59, second: 59, of: now) ?? now
        let upcoming = filteredEvents.filter { event in
            !event.isAllDay && !event.isCompleted && event.startTime > now && event.startTime <= endOfToday
        }
        guard let next = upcoming.min(by: { $0.startTime < $1.startTime }) else {
            return nil
        }
        let minsUntil = Int(next.startTime.timeIntervalSince(now) / 60)
        if let minutes, minsUntil > minutes {
            return nil
        }
        return (next, minsUntil)
    }

    /// The meeting under way, or the next one left today — whichever comes first.
    ///
    /// Events from tomorrow are never returned: late in the day, counting down to
    /// tomorrow's stand-up reads as though it were about to start.
    ///
    /// `within` bounds how far ahead to look. The hero card is a "happening now" card and
    /// stops at four hours; the menu bar title takes whatever is left today, because the
    /// alternative is the countdown disappearing mid-afternoon and the date coming back.
    ///
    /// Reads `filteredEvents`, so hiding a calendar in the popover hides it here too, and
    /// so does a Focus silencing one.
    public func nextEvent(
        within minutes: Int?,
        now: Date = Date(),
        calendar: Calendar = .current
    ) -> (event: TrayEvent, minutesUntil: Int)? {
        if let active = activeEvent(now: now) {
            return (active, 0)
        }
        return upcomingEvent(within: minutes, now: now, calendar: calendar)
    }

    /// The next boundary in the schedule of events where an event will start or end.
    ///
    /// The menu bar uses this to advance precisely on schedule rather than waiting for the next poll.
    public func nextScheduleTransitionDate(after now: Date = Date()) -> Date? {
        var nextDate: Date? = nil
        for event in filteredEvents where !event.isAllDay && !event.isCompleted {
            if event.startTime > now {
                if let current = nextDate {
                    if event.startTime < current {
                        nextDate = event.startTime
                    }
                } else {
                    nextDate = event.startTime
                }
            }
            if event.endTime > now {
                if let current = nextDate {
                    if event.endTime < current {
                        nextDate = event.endTime
                    }
                } else {
                    nextDate = event.endTime
                }
            }
        }
        return nextDate
    }

    /// Notifies observers that time has moved or a transition occurred so views such as
    /// the popover hero card refresh without needing data to be re-fetched.
    public func refreshNow() {
        objectWillChange.send()
    }

    /// What the popover's hero card shows.
    public var heroNextEvent: (event: TrayEvent, minutesUntil: Int)? {
        let now = Date()
        let endOfToday = Calendar.current.date(bySettingHour: 23, minute: 59, second: 59, of: now) ?? now
        var active: TrayEvent?
        var upcoming: TrayEvent?
        for event in filteredEvents where !event.isAllDay && !event.isCompleted {
            if event.startTime <= now, event.endTime > now {
                if let current = active {
                    if event.startTime > current.startTime {
                        active = event
                    }
                } else {
                    active = event
                }
            } else if event.startTime > now, event.startTime <= endOfToday {
                if let current = upcoming {
                    if event.startTime < current.startTime {
                        upcoming = event
                    }
                } else {
                    upcoming = event
                }
            }
        }
        if let active {
            return (active, 0)
        }
        guard let upcoming else { return nil }
        let minutesUntil = Int(upcoming.startTime.timeIntervalSince(now) / 60)
        return minutesUntil <= 240 ? (upcoming, minutesUntil) : nil
    }

    /// Next event used for status item countdown text
    public var onEnsureRange: ((Date) -> Void)?
    private var lastEnsuredRangeDate: Date?

    // MARK: - Navigation

    public var displayedMonthTitle: String {
        TrayFormatters.monthYearFormatter.string(from: displayedMonthDate)
    }

    /// Steps the month, and takes the agenda with it.
    ///
    /// Moving the mini-month alone left the agenda where it was, so stepping back through time
    /// changed the title and fetched the month while the feed still showed today onwards. The
    /// first of the month rather than the whole month, because a feed is read from a day.
    public func previousMonth() {
        stepMonth(by: -1)
    }

    public func nextMonth() {
        stepMonth(by: 1)
    }

    private func stepMonth(by months: Int) {
        guard let target = Calendar.current.date(byAdding: .month, value: months, to: displayedMonthDate)
        else { return }
        displayedMonthDate = target
        requestScrollTo(date: Calendar.current.startOfDay(for: target))
        ensureEvents(around: target)
    }

    public func jumpToToday() {
        let today = Date()
        requestScrollTo(date: today)
    }

    /// Asks the agenda to scroll to a date, even if that is the date it was last asked for.
    private func requestScroll(to date: Date) {
        requestedScrollDate = date
        scrollRequestToken &+= 1
    }

    public func requestScrollTo(date: Date) {
        selectedDate = date
        requestScroll(to: date)
        let calendar = Calendar.current
        if !calendar.isDate(date, equalTo: displayedMonthDate, toGranularity: .month) {
            displayedMonthDate = date
            requestMoreEvents(around: date)
        }
    }

    public func toggleCalendarCollapse() {
        isCalendarCollapsed.toggle()
        onCollapseToggled?(isCalendarCollapsed)
    }

    public func selectDate(_ date: Date) {
        selectedDate = date
        let calendar = Calendar.current
        if !calendar.isDate(date, equalTo: displayedMonthDate, toGranularity: .month) {
            displayedMonthDate = date
            requestMoreEvents(around: date)
        }
    }

    /// The pointer is over an agenda day. The grid follows that day's month, which is the
    /// forward movement the top-anchored feed does not show on its own.
    public func hoverScheduleDate(_ date: Date?) {
        hoveredDate = date
        guard let date,
              !Calendar.current.isDate(date, equalTo: displayedMonthDate, toGranularity: .month)
        else { return }
        displayedMonthDate = date
    }

    /// Asks for the events around a date. Deduplicated over 30 days.
    ///
    /// The dedupe exists for the feed's own scroll, which fires near the end on every row and would
    /// otherwise become a request per event. A month step goes through `ensureEvents`, because
    /// February is 28 days from March and a 30-day tolerance swallowed that step.
    public func requestMoreEvents(around date: Date) {
        if let last = lastEnsuredRangeDate, abs(date.timeIntervalSince(last)) < 30 * 86400 {
            return
        }
        ensureEvents(around: date)
    }

    /// Asks for the events around a date, whatever the last request was.
    private func ensureEvents(around date: Date) {
        lastEnsuredRangeDate = date
        onEnsureRange?(date)
    }

    public func prepareForPresentation() {
        let today = Date()
        hoveredDate = nil
        selectedDate = today
        displayedMonthDate = today
        // Always bump the token. The agenda may have been scrolled away from today while
        // the last request still said today, so comparing the requested date skipped the
        // scroll and reopening left the feed where the user had left it.
        requestScroll(to: today)
        AppLog.info("Tray", "Prepared agenda for presentation: scrollToken=\(scrollRequestToken)")
    }
}
