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
    /// `.monthAgenda`, so the two are passed separately here as they are there.
    private func model(
        timeframe: String,
        anchor: Date,
        viewMode: SidebarViewMode = .monthAgenda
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

    @Test func weekOffersTodayOnlyWhileTheStripCoversIt() throws {
        // Week draws Google's own week, so today is selectable only while that week is this one.
        let thisWeek = model(timeframe: "week", anchor: Date(), viewMode: .week)
        thisWeek.recomputeWeekDays()
        #expect(thisWeek.todayInStrip != nil)

        // A week a year out does not hold today, so the title has nowhere to go.
        let nextYear = try #require(Calendar.current.date(byAdding: .year, value: 1, to: Date()))
        let other = model(timeframe: "week", anchor: nextYear, viewMode: .week)
        other.recomputeWeekDays()
        #expect(other.todayInStrip == nil)
    }

    @Test func fourDayOffersTodayOnlyWhileItsStripCoversIt() throws {
        let thisStrip = model(timeframe: "customday", anchor: Date(), viewMode: .fourDay)
        thisStrip.recomputeWeekDays()
        #expect(thisStrip.todayInStrip != nil)

        let nextYear = try #require(Calendar.current.date(byAdding: .year, value: 1, to: Date()))
        let other = model(timeframe: "customday", anchor: nextYear, viewMode: .fourDay)
        other.recomputeWeekDays()
        #expect(other.todayInStrip == nil)
    }

    @Test func monthNeverOffersTheTitleAsAButton() throws {
        // Month follows Google Calendar. Its target when today is off the grid is a lead day of
        // the previous month, so a button there would move the mini-month off the month on screen.
        let nextYear = try #require(Calendar.current.date(byAdding: .year, value: 1, to: Date()))
        let other = model(timeframe: "month", anchor: nextYear)
        other.displayedMonthDate = nextYear
        #expect(!other.canReturnToAnchor)

        // The month containing today is a label too: there is nothing to travel back from.
        let thisMonth = model(timeframe: "month", anchor: Date())
        #expect(!thisMonth.canReturnToAnchor)
    }

    @Test func monthAndDayHaveNoStrip() {
        #expect(model(timeframe: "month", anchor: Date()).todayInStrip == nil)
        #expect(model(timeframe: "day", anchor: Date(), viewMode: .day).todayInStrip == nil)
    }

    @Test func theTitleIsALabelWhenItWouldMoveWithinTheSameMonth() throws {
        // The range does not include today, so the title targets the earliest loaded day. When
        // the feed is already in that month there is nowhere to go, and a button that moves the
        // view a few days reads as broken.
        let anchor = day(120)
        let monthStart = try #require(Calendar.current.date(
            from: Calendar.current.dateComponents([.year, .month], from: anchor)
        ))
        let model = model(timeframe: "schedule", anchor: anchor)
        model.setLoadedRange(start: anchor, end: day(300))
        model.displayedMonthDate = try #require(Calendar.current.date(byAdding: .day, value: 1, to: monthStart))

        #expect(!model.canReturnToAnchor)

        // A month further on does have somewhere to go.
        model.displayedMonthDate = try #require(Calendar.current.date(byAdding: .month, value: 1, to: monthStart))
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

    @Test func boundedViewsIgnoreScrollEndPaging() {
        var asks: [Date] = []
        let year = model(timeframe: "year", anchor: Date())
        year.onEnsureRange = { asks.append($0) }
        year.requestPageAtScrollEnd(around: Date(), days: -90)
        year.requestPageAtScrollEnd(around: Date(), days: 90)

        let month = model(timeframe: "month", anchor: Date())
        month.onEnsureRange = { asks.append($0) }
        month.requestPageAtScrollEnd(around: Date(), days: -90)
        month.requestPageAtScrollEnd(around: Date(), days: 90)
        #expect(asks.isEmpty)

        let schedule = model(timeframe: "schedule", anchor: Date())
        schedule.onEnsureRange = { asks.append($0) }
        schedule.requestPageAtScrollEnd(around: Date(), days: 90)
        schedule.requestPageAtScrollEnd(around: Date(), days: -90)
        #expect(asks.count == 2)
    }

    @Test func viewsThatCannotStepHaveNoButton() {
        #expect(!model(timeframe: "month", anchor: Date()).canReturnToAnchor)
        #expect(!model(timeframe: "day", anchor: Date()).canReturnToAnchor)
    }
}
