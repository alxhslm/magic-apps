import Foundation
@testable import MagicalSwift
import Testing

@Suite("Widget Event Rows Tests")
struct WidgetEventRowsTests {
    private func timed(
        id: String,
        accountId: String = "acc_1",
        start: Date,
        durationMinutes: Int,
        allDay: Bool = false
    ) -> CachedEvent {
        CachedEvent(
            eventId: id,
            accountId: accountId,
            calendarIds: ["cal_1"],
            title: "Meeting \(id)",
            start: start.timeIntervalSince1970 * 1000,
            end: start.addingTimeInterval(TimeInterval(durationMinutes * 60))
                .timeIntervalSince1970 * 1000,
            isAllDay: allDay
        )
    }

    @Test("Overlapping timed events share one row")
    func overlappingEventsShareARow() {
        let base = Date(timeIntervalSince1970: 1_700_000_000)
        let e1 = timed(id: "e1", start: base, durationMinutes: 60)
        let e2 = timed(id: "e2", start: base.addingTimeInterval(1800), durationMinutes: 60)

        let rows = widgetEventRows(for: [e1, e2])

        #expect(rows.count == 1)
        #expect(rows[0].map(\.eventId) == ["e1", "e2"])
    }

    @Test("Sequential timed events stay separate rows")
    func sequentialEventsStaySeparate() {
        let base = Date(timeIntervalSince1970: 1_700_000_000)
        let e1 = timed(id: "e1", start: base, durationMinutes: 60)
        let e2 = timed(id: "e2", start: base.addingTimeInterval(3600), durationMinutes: 60)

        let rows = widgetEventRows(for: [e1, e2])

        #expect(rows.map { $0.map(\.eventId) } == [["e1"], ["e2"]])
    }

    @Test("All-day entries lead and stay full width")
    func allDayEntriesStaySingletonAndLead() {
        let base = Date(timeIntervalSince1970: 1_700_000_000)
        let timedEvent = timed(id: "timed", start: base, durationMinutes: 60)
        let holiday = timed(id: "holiday", start: base, durationMinutes: 1440, allDay: true)

        let rows = widgetEventRows(for: [timedEvent, holiday])

        #expect(rows.map { $0.map(\.eventId) } == [["holiday"], ["timed"]])
    }

    @Test("Three overlapping events form one cluster")
    func threeOverlappingEventsFormOneCluster() {
        let base = Date(timeIntervalSince1970: 1_700_000_000)
        let events = [
            timed(id: "e1", start: base, durationMinutes: 60),
            timed(id: "e2", start: base.addingTimeInterval(600), durationMinutes: 60),
            timed(id: "e3", start: base.addingTimeInterval(1200), durationMinutes: 60),
        ]

        let rows = widgetEventRows(for: events)

        #expect(rows.count == 1)
        #expect(rows[0].map(\.eventId) == ["e1", "e2", "e3"])
    }

    @Test("The event limit keeps a concurrent pair together")
    func limitKeepsConcurrentPairTogether() {
        let base = Date(timeIntervalSince1970: 1_700_000_000)
        let e1 = timed(id: "e1", start: base, durationMinutes: 60)
        let e2 = timed(id: "e2", start: base.addingTimeInterval(1800), durationMinutes: 60)
        let e3 = timed(id: "e3", start: base.addingTimeInterval(7200), durationMinutes: 60)

        let rows = widgetEventRows(for: [e1, e2, e3], limit: 2)

        #expect(rows.count == 1)
        #expect(rows[0].map(\.eventId) == ["e1", "e2"])
    }

    @Test("Both accounts' copies of a shared event sit side by side")
    func sharedEventCopiesClusterTogether() {
        let base = Date(timeIntervalSince1970: 1_700_000_000)
        let invited = timed(id: "shared", accountId: "acc_a", start: base, durationMinutes: 60)
        let host = timed(id: "shared", accountId: "acc_b", start: base, durationMinutes: 60)

        let rows = widgetEventRows(for: [invited, host])

        #expect(rows.count == 1)
        #expect(rows[0].count == 2)
        #expect(rows[0].map(\.eventId) == ["shared", "shared"])
        #expect(Set(rows[0].map(\.id)).count == 2)
    }
}
