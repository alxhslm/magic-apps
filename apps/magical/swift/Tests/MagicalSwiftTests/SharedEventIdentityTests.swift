import Foundation
@testable import MagicalSwift
import Testing

/// Cross-account identity for one Google event held by two signed-in accounts.
///
/// Google gives the same event id to every account holding the meeting, so `eventId` is not
/// unique in a list drawn from every account. Both `TrayEvent.id` and `CachedEvent.id` join the
/// account to it, while actions and deep links keep sending `eventId`.
@Suite("Shared event identity Tests")
struct SharedEventIdentityTests {
    private func makeEvent(
        id: String,
        accountId: String,
        start: Date,
        end: Date,
        isAllDay: Bool = false
    ) -> TrayEvent {
        requireTrayEvent([
            "id": id,
            "accountId": accountId,
            "summary": "Shared meeting",
            "startTime": start.timeIntervalSince1970 * 1000,
            "endTime": end.timeIntervalSince1970 * 1000,
            "isAllDay": isAllDay,
            "calendarIds": ["cal_1"],
        ])
    }

    private func cachedEvent(
        id: String,
        accountId: String,
        start: Date,
        end: Date,
        isAllDay: Bool = false,
        joinUrl: String? = nil
    ) -> CachedEvent {
        CachedEvent(
            eventId: id,
            accountId: accountId,
            calendarIds: ["cal_1"],
            title: "Shared meeting",
            start: start.timeIntervalSince1970 * 1000,
            end: end.timeIntervalSince1970 * 1000,
            isAllDay: isAllDay,
            joinUrl: joinUrl
        )
    }

    private func instant(_ iso: String) throws -> Date {
        try #require(ISO8601DateFormatter().date(from: iso))
    }

    private func localMoment(
        _ year: Int,
        _ month: Int,
        _ day: Int,
        _ hour: Int
    ) throws -> Date {
        try #require(Calendar.current.date(
            from: DateComponents(year: year, month: month, day: day, hour: hour)
        ))
    }

    @Test func trayEventIdentitySeparatesAccountsSharingAnEventId() {
        let start = Date(timeIntervalSince1970: 1_789_027_200)
        let end = start.addingTimeInterval(3600)
        let work = makeEvent(id: "shared", accountId: "acc_work", start: start, end: end)
        let personal = makeEvent(id: "shared", accountId: "acc_personal", start: start, end: end)

        #expect(work.eventId == "shared")
        #expect(personal.eventId == "shared")
        #expect(work.id == "acc_work\u{1F}shared")
        #expect(personal.id == "acc_personal\u{1F}shared")
        #expect(work.id != personal.id)
    }

    @Test func dayTimeGridLayoutKeepsBothAccountsCopiesOfASharedEvent() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try #require(TimeZone(secondsFromGMT: 0))
        let date = Date(timeIntervalSince1970: 1_789_027_200)
        let start = date.addingTimeInterval(10 * 3600)
        let end = start.addingTimeInterval(3600)
        let work = makeEvent(id: "shared", accountId: "acc_work", start: start, end: end)
        let personal = makeEvent(id: "shared", accountId: "acc_personal", start: start, end: end)

        let layouts = DayTimeGridView.layout(
            events: [work, personal],
            date: date,
            hourHeight: 48,
            calendar: calendar
        )

        #expect(layouts.count == 2)
        #expect(Set(layouts.map(\.id)) == Set([work.id, personal.id]))
        #expect(layouts.allSatisfy { $0.totalColumns == 2 })
        #expect(Set(layouts.map(\.columnIndex)) == [0, 1])
    }

    @Test func cachedEventIdentitySeparatesAccountsSharingAnEventId() {
        let start = Date(timeIntervalSince1970: 1_789_027_200)
        let end = start.addingTimeInterval(3600)
        let work = cachedEvent(id: "shared", accountId: "acc_work", start: start, end: end)
        let personal = cachedEvent(id: "shared", accountId: "acc_personal", start: start, end: end)

        #expect(work.eventId == "shared")
        #expect(work.id == "acc_work\u{1F}shared")
        #expect(personal.id == "acc_personal\u{1F}shared")
        #expect(work.id != personal.id)
    }

    @Test func laterTodayKeepsTheOtherAccountsCopyOfTheHeroEvent() throws {
        let now = try localMoment(2026, 9, 18, 9)
        let start = try localMoment(2026, 9, 18, 10)
        let end = try localMoment(2026, 9, 18, 11)
        let work = cachedEvent(id: "shared", accountId: "acc_work", start: start, end: end)
        let personal = cachedEvent(id: "shared", accountId: "acc_personal", start: start, end: end)
        let cache = WidgetCache(updatedAt: 0, events: [work, personal], densityDots: [:])

        let later = cache.upcoming(from: now, excluding: work)

        #expect(later.map(\.id) == [personal.id])
        #expect(later.map(\.eventId) == ["shared"])
    }

    @Test func monthPanelKeepsTheOtherAccountsTimedCopyOfASharedAllDayEvent() throws {
        let allDayStart = try instant("2026-09-18T00:00:00Z")
        let allDayEnd = try instant("2026-09-19T00:00:00Z")
        let holiday = cachedEvent(
            id: "shared",
            accountId: "acc_work",
            start: allDayStart,
            end: allDayEnd,
            isAllDay: true
        )
        let meeting = try cachedEvent(
            id: "shared",
            accountId: "acc_personal",
            start: localMoment(2026, 9, 18, 10),
            end: localMoment(2026, 9, 18, 11)
        )
        let cache = WidgetCache(updatedAt: 0, events: [holiday, meeting], densityDots: [:])
        let now = try localMoment(2026, 9, 18, 9)

        let panel = cache.todayEvents(from: now)

        #expect(panel.map(\.id) == [holiday.id, meeting.id])
    }

    @Test func monthPanelKeepsBothAccountsCopiesOfASharedAllDayEvent() throws {
        let start = try instant("2026-09-18T00:00:00Z")
        let end = try instant("2026-09-19T00:00:00Z")
        let work = cachedEvent(
            id: "shared",
            accountId: "acc_work",
            start: start,
            end: end,
            isAllDay: true
        )
        let personal = cachedEvent(
            id: "shared",
            accountId: "acc_personal",
            start: start,
            end: end,
            isAllDay: true
        )
        let cache = WidgetCache(updatedAt: 0, events: [work, personal], densityDots: [:])
        let now = try localMoment(2026, 9, 18, 9)

        let panel = cache.todayEvents(from: now)

        #expect(panel.map(\.id) == [work.id, personal.id])
    }

    @Test func cachedEventKeepsGoogleIdAsTheSnapshotIdKey() throws {
        let start = Date(timeIntervalSince1970: 1_789_027_200)
        let personal = cachedEvent(
            id: "shared",
            accountId: "acc_personal",
            start: start,
            end: start.addingTimeInterval(3600)
        )

        let data = try JSONEncoder().encode(personal)
        let object = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        #expect(object["id"] as? String == "shared")

        let decoded = try JSONDecoder().decode(CachedEvent.self, from: data)
        #expect(decoded.eventId == "shared")
        #expect(decoded.id == "acc_personal\u{1F}shared")
    }

    @Test func widgetJoinLinkKeepsTheRawEventId() throws {
        let start = Date(timeIntervalSince1970: 1_789_027_200)
        let personal = cachedEvent(
            id: "shared",
            accountId: "acc_personal",
            start: start,
            end: start.addingTimeInterval(3600),
            joinUrl: "https://meet.google.com/abc-defg-hij"
        )

        let link = try #require(widgetJoinLink(for: personal))
        let queryItems = URLComponents(url: link, resolvingAgainstBaseURL: false)?.queryItems ?? []

        #expect(queryItems.contains(URLQueryItem(name: "account", value: "acc_personal")))
        #expect(queryItems.contains(URLQueryItem(name: "event", value: "shared")))
    }
}
