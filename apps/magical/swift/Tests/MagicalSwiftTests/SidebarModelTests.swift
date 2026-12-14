import Foundation
@testable import MagicalSwift
import Testing

/// The month title's way back to the start of the range.
///
/// Schedule's feed is one list of days Google built from the anchor forward and then scrolls, so
/// the loaded range is what is on screen. The title returns to today when that range covers it,
/// and to the earliest loaded day otherwise.
@Suite("SidebarModel return to range Tests")
@MainActor
struct SidebarModelReturnToRangeTests {
    /// `viewMode` is what the layout draws; `timeframe` is Google's own name for the view. The
    /// bridge maps week and 4-day to their own modes and month, year and schedule to
    /// `.fantastical`, so the two are passed separately here as they are there.
    private func model(
        timeframe: String,
        anchor: Date,
        viewMode: SidebarViewMode = .fantastical
    ) -> SidebarModel {
        let model = SidebarModel(trayModel: TrayModel())
        model.setViewMode(viewMode, anchor: anchor, timeframe: timeframe)
        return model
    }

    private func day(_ offset: Int) -> Date {
        Calendar.current.date(byAdding: .day, value: offset, to: Calendar.current.startOfDay(for: Date()))!
    }

    @Test func scheduleReturnsToTodayWhenTheRangeCoversIt() {
        let model = model(timeframe: "schedule", anchor: day(-30))
        model.setLoadedRange(start: day(-30), end: day(60))
        model.displayedMonthDate = day(45)

        model.returnToAnchor()

        #expect(Calendar.current.isDateInToday(model.selectedDate))
    }

    @Test func scheduleReturnsToTheEarliestLoadedDayWhenTodayIsBehind() {
        // The user has scrolled to a range Google built from a future anchor, so today is not in
        // it and the title returns to the top of the feed rather than to a day it does not hold.
        let model = model(timeframe: "schedule", anchor: day(120))
        model.setLoadedRange(start: day(120), end: day(300))
        model.displayedMonthDate = day(200)

        model.returnToAnchor()

        #expect(Calendar.current.isDate(model.selectedDate, inSameDayAs: day(120)))
    }

    @Test func scheduleReturnsToTheStartWhenTodayIsPastTheEndOfTheRange() {
        // Google is showing an old range that ends before today. Today is not in the period on
        // screen, so the title returns to the earliest day rather than to a day the feed lacks.
        let model = model(timeframe: "schedule", anchor: day(-300))
        model.setLoadedRange(start: day(-300), end: day(-200))
        model.displayedMonthDate = day(-250)

        model.returnToAnchor()

        #expect(Calendar.current.isDate(model.selectedDate, inSameDayAs: day(-300)))
    }

    @Test func weekReturnsToTodayOnlyWhenTheStripCoversIt() throws {
        // Week's bound is Google's own week. Today is in it only while Google shows this week.
        // Google is showing this week, so today is in the strip and the title goes to today.
        let thisWeek = model(timeframe: "week", anchor: Date(), viewMode: .week)
        thisWeek.recomputeWeekDays()
        thisWeek.selectedDate = Date().addingTimeInterval(-60 * 86400)
        thisWeek.returnToAnchor()
        #expect(Calendar.current.isDateInToday(thisWeek.selectedDate))

        // Google is showing a week a year out, so today is not in the strip and the title goes to
        // the strip's first day instead of to a day the strip does not hold.
        let nextYear = try #require(Calendar.current.date(byAdding: .year, value: 1, to: Date()))
        let other = model(timeframe: "week", anchor: nextYear, viewMode: .week)
        other.recomputeWeekDays()
        let firstDay = try #require(other.currentWeekDays.first?.date)
        other.selectedDate = nextYear.addingTimeInterval(60 * 86400)
        other.returnToAnchor()
        #expect(Calendar.current.isDate(other.selectedDate, inSameDayAs: firstDay))
    }

    @Test func theTitleIsALabelWhenItWouldMoveWithinTheSameMonth() {
        // The range does not include today, so the title targets the earliest loaded day. When
        // the feed is already in that month there is nowhere to go, and a button that moves the
        // view a few days reads as broken.
        let model = model(timeframe: "schedule", anchor: day(120))
        model.setLoadedRange(start: day(120), end: day(300))
        model.displayedMonthDate = day(128)

        #expect(!model.canReturnToAnchor)

        // A month further on does have somewhere to go.
        model.displayedMonthDate = day(200)
        #expect(model.canReturnToAnchor)
    }

    @Test func scheduleSticksToTheLoadedRange() {
        let model = model(timeframe: "schedule", anchor: day(0))
        model.setLoadedRange(start: day(0), end: day(62))
        model.displayedMonthDate = day(0)

        // The earliest day is the floor and the last loaded day is the ceiling.
        #expect(!model.canStepToPreviousMonth)
        model.displayedMonthDate = day(62)
        #expect(!model.canStepToNextMonth)
    }

    @Test func yearReachesTodayOnlyInThisYear() throws {
        let thisYear = model(timeframe: "year", anchor: Date())
        #expect(thisYear.canReturnToAnchor == false)

        let nextYear = try #require(Calendar.current.date(byAdding: .year, value: 1, to: Date()))
        let other = model(timeframe: "year", anchor: nextYear)
        other.displayedMonthDate = nextYear
        #expect(other.canReturnToAnchor)
        other.returnToAnchor()
        // January's first, because that is the earliest day in the year the grid draws.
        let janFirst = try #require(Calendar.current.date(from: Calendar.current.dateComponents([.year], from: nextYear)))
        #expect(Calendar.current.isDate(other.selectedDate, inSameDayAs: janFirst))
    }

    @Test func viewsThatCannotStepHaveNoButton() {
        #expect(!model(timeframe: "month", anchor: Date()).canReturnToAnchor)
        #expect(!model(timeframe: "day", anchor: Date()).canReturnToAnchor)
    }
}
