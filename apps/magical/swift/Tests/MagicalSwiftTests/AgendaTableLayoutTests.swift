import Foundation
@testable import MagicalSwift
import Testing

/// The pure layout rules the AppKit agenda shares with the card renderer.
@MainActor
@Suite("Agenda table layout Tests")
struct AgendaTableLayoutTests {
    private func event(
        id: String,
        start: Date,
        end: Date,
        summary: String = "Synthetic event"
    ) -> TrayEvent {
        requireTrayEvent([
            "id": id,
            "accountId": "account-1",
            "calendarId": "cal-1",
            "summary": summary,
            "startTime": start.timeIntervalSince1970 * 1000,
            "endTime": end.timeIntervalSince1970 * 1000,
            "colorHex": "#3b82f6",
        ])
    }

    private func at(_ hour: Int, _ minute: Int = 0, on day: Date) -> Date {
        Calendar.current.date(bySettingHour: hour, minute: minute, second: 0, of: day)!
    }

    @Test func todayPlacesTheNowRuleBetweenTheMeetingsBeforeAndAfter() throws {
        let calendar = Calendar.current
        let today = calendar.startOfDay(for: Date())
        let first = event(id: "a", start: at(9, on: today), end: at(10, on: today))
        let second = event(id: "b", start: at(11, on: today), end: at(12, on: today))
        let group = TrayModel.DayScheduleGroup(
            id: "today",
            date: today,
            dayLabel: "MON",
            dateNumber: "1",
            events: [first, second]
        )
        let now = at(10, 30, on: today)

        let layout = AgendaTableLayout.dayLayout(group: group, tableWidth: 340, now: now)
        let rule = try #require(layout.nowRule)
        let ordered = layout.cards.sorted { $0.frame.minY < $1.frame.minY }

        #expect(ordered.count == 2)
        #expect(ordered[0].frame.maxY <= rule.frame.minY)
        #expect(rule.frame.maxY <= ordered[1].frame.minY)
        #expect(rule.text == TimeDisplay.time.string(from: now))
    }

    @Test func aDayThatIsNotTodayHasNoNowRule() throws {
        let calendar = Calendar.current
        let today = calendar.startOfDay(for: Date())
        let tomorrow = try #require(calendar.date(byAdding: .day, value: 1, to: today))
        let event = event(id: "tomorrow", start: at(9, on: tomorrow), end: at(10, on: tomorrow))
        let group = TrayModel.DayScheduleGroup(
            id: "tomorrow",
            date: tomorrow,
            dayLabel: "TUE",
            dateNumber: "2",
            events: [event]
        )

        let layout = AgendaTableLayout.dayLayout(
            group: group,
            tableWidth: 340,
            now: at(10, 30, on: today)
        )

        #expect(layout.nowRule == nil)
    }

    @Test func appKitCardGeometryUsesTheSharedCardRules() {
        #expect(AgendaCardKind.agenda.cornerRadius == EventCardMetrics.cornerRadius(.agenda))
        #expect(AgendaCardKind.compact.cornerRadius == EventCardMetrics.cornerRadius(.compact))
        #expect(AgendaCardKind.allDay.cornerRadius == EventCardMetrics.cornerRadius(.allDay))
        #expect(AgendaCardKind.agenda.borderWidth == EventCardMetrics.statusBorderWidth(.agenda))
        #expect(AgendaCardKind.allDay.stripeSpacing == EventCardMetrics.stripeSpacing(.allDay))
    }
}
