import SwiftUI

/// What the mini month derives from the week's first day.
///
/// Both answers are the whole reason this is not arithmetic inside the view: the sidebar
/// begins on the day Google Calendar begins its weeks, the popover on the Mac's, and a test has
/// to be able to ask each one the same question.
public enum MiniMonthLayout {
    /// The locale's own short weekday letters, rotated so the week's first day leads.
    ///
    /// The letters are not ours to spell out: a locale that starts its week on Sunday, or
    /// does not use Latin letters, would be shown the wrong seven either way.
    public static func weekdaySymbols(firstWeekday: Int, locale: Locale = .current) -> [String] {
        let symbols = calendar(firstWeekday: firstWeekday, locale: locale).veryShortWeekdaySymbols
        let offset = (firstWeekday - 1) % symbols.count
        return Array(symbols[offset...] + symbols[..<offset])
    }

    /// How many days of the previous month fill the first row before the 1st.
    public static func leadDays(of date: Date, firstWeekday: Int, locale: Locale = .current) -> Int {
        let calendar = calendar(firstWeekday: firstWeekday, locale: locale)
        let weekday = calendar.component(.weekday, from: date)
        return (weekday - firstWeekday + 7) % 7
    }

    static func calendar(firstWeekday: Int, locale: Locale) -> Calendar {
        var calendar = Calendar.current
        calendar.firstWeekday = (1 ... 7).contains(firstWeekday)
            ? firstWeekday
            : Calendar.current.firstWeekday
        calendar.locale = locale
        return calendar
    }
}

public struct MiniMonthGridView: View {
    public let displayedMonth: Date
    public let selectedDate: Date
    public let densityDots: [String: [Color]]
    /// The day this grid's weeks start on: Google Calendar's for the sidebar, the Mac's
    /// region for the popover.
    public let firstWeekday: Int
    public let onSelectDate: (Date) -> Void

    @StateObject private var cache = MiniMonthGridCache()

    private var calendar: Calendar {
        MiniMonthLayout.calendar(firstWeekday: firstWeekday, locale: .current)
    }

    private var weekdaySymbols: [String] {
        if cache.weekdayKey != firstWeekday {
            cache.weekdayKey = firstWeekday
            cache.weekdaySymbols = MiniMonthLayout.weekdaySymbols(firstWeekday: firstWeekday)
        }
        return cache.weekdaySymbols
    }

    public init(
        displayedMonth: Date,
        selectedDate: Date,
        densityDots: [String: [Color]],
        firstWeekday: Int,
        onSelectDate: @escaping (Date) -> Void
    ) {
        self.displayedMonth = displayedMonth
        self.selectedDate = selectedDate
        self.densityDots = densityDots
        self.firstWeekday = firstWeekday
        self.onSelectDate = onSelectDate
    }

    public var body: some View {
        VStack(spacing: 6) {
            // Weekday symbols header row
            HStack(spacing: 0) {
                ForEach(0 ..< 7, id: \.self) { index in
                    Text(weekdaySymbols[index])
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(.tertiary)
                        .frame(maxWidth: .infinity)
                }
            }

            // Month days grid
            let days = daysInMonthGrid()
            let rows = days.chunked(into: 7)

            VStack(spacing: 4) {
                ForEach(0 ..< rows.count, id: \.self) { rowIndex in
                    HStack(spacing: 0) {
                        ForEach(rows[rowIndex], id: \.date) { item in
                            MiniMonthDayCell(
                                item: item,
                                dots: densityDots[item.dateKey] ?? [],
                                onSelect: { onSelectDate(item.date) }
                            )
                            .equatable()
                            .frame(maxWidth: .infinity)
                        }
                    }
                }
            }
        }
        .padding(.horizontal, 4)
    }

    fileprivate struct DayGridItem: Equatable {
        let date: Date
        let isCurrentMonth: Bool
        let isToday: Bool
        let isSelected: Bool
        let dateKey: String
        let dayNumber: String
    }

    private func daysInMonthGrid() -> [DayGridItem] {
        let calendar = calendar
        let parts = calendar.dateComponents([.year, .month], from: displayedMonth)
        let key = "\(parts.year ?? 0)-\(parts.month ?? 0)-\(firstWeekday)-\(calendar.firstWeekday)"
        if cache.monthKey != key {
            cache.monthKey = key
            cache.baseDays = makeBaseDays(calendar: calendar)
        }
        let today = calendar.startOfDay(for: Date())
        let selected = calendar.startOfDay(for: selectedDate)
        return cache.baseDays.map { base in
            DayGridItem(
                date: base.date,
                isCurrentMonth: base.isCurrentMonth,
                isToday: base.date == today,
                isSelected: base.date == selected,
                dateKey: base.dateKey,
                dayNumber: base.dayNumber
            )
        }
    }

    private func makeBaseDays(calendar: Calendar) -> [MiniMonthBaseDay] {
        guard let monthInterval = calendar.dateInterval(of: .month, for: displayedMonth) else {
            return []
        }

        let firstDayOfMonth = monthInterval.start
        let leadDays = MiniMonthLayout.leadDays(of: firstDayOfMonth, firstWeekday: firstWeekday)
        let df = TrayFormatters.dateFormatter
        var items: [MiniMonthBaseDay] = []

        if leadDays > 0 {
            for offset in (1 ... leadDays).reversed() {
                if let prevDate = calendar.date(byAdding: .day, value: -offset, to: firstDayOfMonth) {
                    items.append(MiniMonthBaseDay(
                        date: prevDate,
                        isCurrentMonth: false,
                        dateKey: df.string(from: prevDate),
                        dayNumber: "\(calendar.component(.day, from: prevDate))"
                    ))
                }
            }
        }

        let dayCount = calendar.range(of: .day, in: .month, for: displayedMonth)?.count ?? 30
        for day in 0 ..< dayCount {
            if let date = calendar.date(byAdding: .day, value: day, to: firstDayOfMonth) {
                items.append(MiniMonthBaseDay(
                    date: date,
                    isCurrentMonth: true,
                    dateKey: df.string(from: date),
                    dayNumber: "\(calendar.component(.day, from: date))"
                ))
            }
        }

        let remaining = (7 - (items.count % 7)) % 7
        if remaining > 0, let lastDate = items.last?.date {
            for offset in 1 ... remaining {
                if let nextDate = calendar.date(byAdding: .day, value: offset, to: lastDate) {
                    items.append(MiniMonthBaseDay(
                        date: nextDate,
                        isCurrentMonth: false,
                        dateKey: df.string(from: nextDate),
                        dayNumber: "\(calendar.component(.day, from: nextDate))"
                    ))
                }
            }
        }

        return items
    }
}

private struct MiniMonthBaseDay {
    let date: Date
    let isCurrentMonth: Bool
    let dateKey: String
    let dayNumber: String
}

private final class MiniMonthGridCache: ObservableObject {
    var weekdayKey: Int = -1
    var weekdaySymbols: [String] = []
    var monthKey: String = ""
    var baseDays: [MiniMonthBaseDay] = []
}

private struct MiniMonthDayCell: View, Equatable {
    let item: MiniMonthGridView.DayGridItem
    let dots: [Color]
    let onSelect: () -> Void

    static func == (lhs: MiniMonthDayCell, rhs: MiniMonthDayCell) -> Bool {
        lhs.item == rhs.item && lhs.dots == rhs.dots
    }

    var body: some View {
        Button(action: onSelect) {
            VStack(spacing: 2) {
                ZStack {
                    // Today is always the solid disc; the ring only ever marks the selection.
                    // The two compose, so the day that is both wears the disc inside the ring.
                    if item.isToday {
                        Circle()
                            .fill(Color.blue)
                            .frame(width: 20, height: 20)
                    } else if item.isSelected {
                        Circle()
                            .fill(Color.blue.opacity(0.15))
                            .frame(width: 20, height: 20)
                    }

                    if item.isSelected {
                        Circle()
                            .strokeBorder(Color.blue, lineWidth: 1.2)
                            .frame(width: 24, height: 24)
                    }

                    Text(item.dayNumber)
                        .font(.system(size: 11.5, weight: item.isToday || item.isSelected ? .bold : .medium, design: .rounded).monospacedDigit())
                        .foregroundStyle(
                            item.isToday
                                ? Color.white
                                : (item.isSelected
                                    ? Color.blue
                                    : (item.isCurrentMonth ? Color.primary : Color.secondary.opacity(0.4)))
                        )
                }
                .frame(width: 26, height: 24)

                HStack(spacing: 2) {
                    if dots.isEmpty {
                        Circle()
                            .fill(Color.clear)
                            .frame(width: 3.5, height: 3.5)
                    } else {
                        ForEach(0 ..< min(dots.count, 4), id: \.self) { i in
                            Circle()
                                .fill(dots[i])
                                .frame(width: 3.5, height: 3.5)
                        }
                    }
                }
                .frame(height: 4)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

private extension Array {
    func chunked(into size: Int) -> [[Element]] {
        stride(from: 0, to: count, by: size).map {
            Array(self[$0 ..< Swift.min($0 + size, count)])
        }
    }
}
