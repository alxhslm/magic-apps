import AppKit
import AppUI
import Foundation

/// Fonts, measurements and hit-target rects for the AppKit agenda.
///
/// The agenda uses an `NSTableView` because SwiftUI's per-card view graph made scrolling
/// expensive. The card measurements follow `EventCardView` so the two surfaces keep the same
/// density and typography.
@MainActor
enum AgendaMetrics {
    static let outerLeading: CGFloat = 2
    static let outerTrailing: CGFloat = 12
    static let gutterWidth: CGFloat = 32
    static let gutterHeight: CGFloat = 38
    static let gutterTopInset: CGFloat = 4
    static let columnSpacing: CGFloat = 10
    static let dayMinHeight: CGFloat = 42
    static let rowSpacing: CGFloat = 12
    static let verticalPadding: CGFloat = 8
    static let stickyInset: CGFloat = 2
    static let nowAnchorOffset: CGFloat = 12

    static let agendaBarWidth = EventCardMetrics.barWidth(.agenda)
    static let agendaLeading = EventCardMetrics.leadingInset(.agenda)
    static let agendaTrailing = EventCardMetrics.trailingInset(.agenda)
    static let agendaStackSpacing = EventCardMetrics.stackSpacing(.agenda)
    static let agendaVerticalInset = EventCardMetrics.verticalInset(.agenda)
    static let agendaContentSpacing = EventCardMetrics.contentSpacing(.agenda)

    static let compactBarWidth = EventCardMetrics.barWidth(.compact)
    static let compactLeading = EventCardMetrics.leadingInset(.compact)
    static let compactTrailing = EventCardMetrics.trailingInset(.compact)
    static let compactStackSpacing = EventCardMetrics.stackSpacing(.compact)
    static let compactVerticalInset = EventCardMetrics.verticalInset(.compact)
    static let compactContentSpacing = EventCardMetrics.contentSpacing(.compact)

    static let cardTitleFont = NSFont.systemFont(ofSize: 12, weight: .semibold)
    static let cardMetaFont = roundedMonospaced(size: 11)
    static let cardStatusFont = NSFont.systemFont(ofSize: 9.5, weight: .medium)
    static let cardCalendarFont = NSFont.systemFont(ofSize: 10.5)
    static let cardSmallFont = NSFont.systemFont(ofSize: 10)
    static let cardLocationFont = NSFont.systemFont(ofSize: 10.5)

    static let compactTitleFont = NSFont.systemFont(ofSize: 11, weight: .semibold)
    static let compactTimeFont = roundedMonospaced(size: 9.5)
    static let compactCalendarFont = NSFont.systemFont(ofSize: 9)

    static let allDayTitleFont = NSFont.systemFont(ofSize: 10.5, weight: .semibold)
    static let allDayCalendarFont = NSFont.systemFont(ofSize: 8.5)
    static let allDayBadgeFont = NSFont.systemFont(ofSize: 8, weight: .medium)
    static let allDayPillFont = NSFont.systemFont(ofSize: 8, weight: .medium)

    static let dayLabelFont = NSFont.systemFont(ofSize: 9.5, weight: .bold)
    static let dayNumberFont = roundedMonospaced(size: 18, weight: .bold)
    static let gapTextFont = rounded(size: 10, weight: .medium)
    static let monthTitleFont = NSFont.systemFont(ofSize: 11.5, weight: .bold)
    static let nowFont = roundedMonospaced(size: 9.5, weight: .semibold)

    static func lineHeight(_ font: NSFont) -> CGFloat {
        ceil(font.ascender - font.descender + font.leading)
    }

    static func rounded(size: CGFloat, weight: NSFont.Weight = .regular) -> NSFont {
        let base = NSFont.systemFont(ofSize: size, weight: weight)
        guard let descriptor = base.fontDescriptor.withDesign(.rounded),
              let font = NSFont(descriptor: descriptor, size: size)
        else { return base }
        return font
    }

    static func roundedMonospaced(size: CGFloat, weight: NSFont.Weight = .regular) -> NSFont {
        let base = NSFont.monospacedDigitSystemFont(ofSize: size, weight: weight)
        guard let descriptor = base.fontDescriptor.withDesign(.rounded),
              let font = NSFont(descriptor: descriptor, size: size)
        else { return base }
        return font
    }

    static func textWidth(_ string: String, font: NSFont, tracking: CGFloat = 0) -> CGFloat {
        guard !string.isEmpty else { return 0 }
        var width = (string as NSString).size(withAttributes: [.font: font]).width
        if tracking != 0 {
            width += CGFloat(max(0, string.count - 1)) * tracking
        }
        return ceil(width)
    }

    /// SF Symbols render at a width that varies with the glyph, so measurements reserve a
    /// little extra for the wider ones instead of measuring a new image for every row.
    static func symbolWidth(_ name: String, size: CGFloat) -> CGFloat {
        let factor: CGFloat = switch name {
        case "video.fill": 1.3
        case "mappin.and.ellipse": 1.15
        case "birthday.cake": 1.2
        default: 1.05
        }
        return ceil(size * factor)
    }

    static func symbolImage(
        _ name: String,
        pointSize: CGFloat,
        weight: NSFont.Weight = .regular,
        color: NSColor
    ) -> NSImage? {
        let base = NSImage(systemSymbolName: name, accessibilityDescription: nil)
        let config = NSImage.SymbolConfiguration(pointSize: pointSize, weight: weight)
            .applying(NSImage.SymbolConfiguration(hierarchicalColor: color))
        return base?.withSymbolConfiguration(config)
    }
}

enum AgendaCardKind {
    case agenda
    case compact
    case allDay

    var style: EventCardStyle {
        switch self {
        case .agenda: .agenda
        case .compact: .compact
        case .allDay: .allDay
        }
    }

    var cornerRadius: CGFloat {
        EventCardMetrics.cornerRadius(style)
    }

    var borderWidth: CGFloat {
        EventCardMetrics.statusBorderWidth(style)
    }

    var stripeSpacing: CGFloat {
        EventCardMetrics.stripeSpacing(style)
    }
}

struct AgendaSymbolLayout {
    let name: String
    let frame: CGRect
    let pointSize: CGFloat
    let weight: NSFont.Weight
}

struct AgendaButtonLayout {
    /// The hit target, including any padding around the icon and label.
    let hitRect: CGRect
    let icon: AgendaSymbolLayout
    let text: String?
    let textRect: CGRect?
    let textFont: NSFont?
    let drawsCapsuleBackground: Bool
}

struct AgendaEventCardLayout {
    let event: TrayEvent
    let kind: AgendaCardKind
    let frame: CGRect
    let accentFrame: CGRect
    let badge: AgendaSymbolLayout?
    let titleRect: CGRect
    let titleFont: NSFont
    let titleWraps: Bool
    let statusText: String?
    let statusRect: CGRect?
    let conference: AgendaButtonLayout?
    let location: AgendaButtonLayout?
    let locationDotRect: CGRect?
    let timeText: String
    let timeRect: CGRect
    let calendarText: String?
    let calendarDotRect: CGRect?
    let calendarRect: CGRect?
    let allDayPillRect: CGRect?
    let allDayPillTextRect: CGRect?
}

struct AgendaNowRuleLayout {
    let frame: CGRect
    let circleRect: CGRect
    let lineRect: CGRect
    let textRect: CGRect
    let text: String
}

struct AgendaDayLayout {
    let group: TrayModel.DayScheduleGroup
    let contentHeight: CGFloat
    let columnX: CGFloat
    let columnWidth: CGFloat
    let cards: [AgendaEventCardLayout]
    let nowRule: AgendaNowRuleLayout?
    let nowRuleText: String?

    func card(at point: CGPoint) -> AgendaEventCardLayout? {
        for card in cards.reversed() where card.frame.contains(point) {
            return card
        }
        return nil
    }
}

@MainActor
enum AgendaTableLayout {
    static func columnX() -> CGFloat {
        AgendaMetrics.outerLeading + AgendaMetrics.gutterWidth + AgendaMetrics.columnSpacing
    }

    static func columnWidth(for tableWidth: CGFloat) -> CGFloat {
        max(0, tableWidth - columnX() - AgendaMetrics.outerTrailing)
    }

    static func dayLayout(
        group: TrayModel.DayScheduleGroup,
        tableWidth: CGFloat,
        now: Date
    ) -> AgendaDayLayout {
        let x = columnX()
        let width = columnWidth(for: tableWidth)
        var cards: [AgendaEventCardLayout] = []
        var y: CGFloat = 0
        var hasChild = false

        func appendSpacing() {
            if hasChild {
                y += 6
            }
        }

        let allDayEvents = group.events.filter(\.isAllDay)
        let timedEvents = group.events.filter { !$0.isAllDay }
        let isToday = Calendar.current.isDateInToday(group.date)
        let clusters = TimedEventCluster.cluster(timedEvents: timedEvents)
        let nowClusterIndex = clusters.firstIndex { $0.startTime > now } ?? clusters.count
        let nowText = TimeDisplay.time.string(from: now)
        var nowRule: AgendaNowRuleLayout?

        func appendNowRule() {
            let textWidth = AgendaMetrics.textWidth(nowText, font: AgendaMetrics.nowFont)
            let lineH = AgendaMetrics.lineHeight(AgendaMetrics.nowFont)
            let height = max(6, lineH) + 2
            let frame = CGRect(x: x, y: y, width: width, height: height)
            let circle = CGRect(x: frame.minX, y: frame.midY - 3, width: 6, height: 6)
            let textRect = CGRect(
                x: frame.maxX - textWidth,
                y: frame.minY + (height - lineH) / 2,
                width: textWidth,
                height: lineH
            )
            let lineX = circle.maxX + 6
            let lineRect = CGRect(
                x: lineX,
                y: frame.midY - 0.5,
                width: max(0, textRect.minX - 6 - lineX),
                height: 1
            )
            nowRule = AgendaNowRuleLayout(
                frame: frame,
                circleRect: circle,
                lineRect: lineRect,
                textRect: textRect,
                text: nowText
            )
        }

        func append(agendaCard event: TrayEvent) {
            appendSpacing()
            let height = agendaCardHeight()
            let frame = CGRect(x: x, y: y, width: width, height: height)
            cards.append(AgendaCardFactory.agendaCard(event: event, frame: frame, date: group.date))
            y += height
            hasChild = true
        }

        for event in allDayEvents {
            appendSpacing()
            let frame = CGRect(x: x, y: y, width: width, height: 20)
            cards.append(AgendaCardFactory.allDayCard(event: event, frame: frame, date: group.date))
            y += 20
            hasChild = true
        }

        for (index, cluster) in clusters.enumerated() {
            if isToday, index == nowClusterIndex {
                appendSpacing()
                appendNowRule()
                y += nowRule?.frame.height ?? 0
                hasChild = true
            }

            if cluster.events.count == 2 {
                appendSpacing()
                let spacing: CGFloat = 6
                let cardWidth = max(0, (width - spacing) / 2)
                let firstHeight = AgendaCardFactory.compactCardHeight(
                    event: cluster.events[0],
                    width: cardWidth
                )
                let secondHeight = AgendaCardFactory.compactCardHeight(
                    event: cluster.events[1],
                    width: cardWidth
                )
                let offsets = [cluster.topOffset(for: 0), cluster.topOffset(for: 1)]
                let rowHeight = max(firstHeight + offsets[0], secondHeight + offsets[1])
                let firstFrame = CGRect(x: x, y: y + offsets[0], width: cardWidth, height: firstHeight)
                let secondFrame = CGRect(
                    x: x + cardWidth + spacing,
                    y: y + offsets[1],
                    width: cardWidth,
                    height: secondHeight
                )
                cards.append(
                    AgendaCardFactory.compactCard(event: cluster.events[0], frame: firstFrame, date: group.date)
                )
                cards.append(
                    AgendaCardFactory.compactCard(event: cluster.events[1], frame: secondFrame, date: group.date)
                )
                y += rowHeight
                hasChild = true
            } else if cluster.events.count == 1 {
                append(agendaCard: cluster.events[0])
            } else {
                for event in cluster.events {
                    append(agendaCard: event)
                }
            }
        }

        if isToday, nowClusterIndex == clusters.count, !timedEvents.isEmpty || !allDayEvents.isEmpty {
            appendSpacing()
            appendNowRule()
            y += nowRule?.frame.height ?? 0
            hasChild = true
        }

        let contentHeight = max(AgendaMetrics.dayMinHeight, y)
        return AgendaDayLayout(
            group: group,
            contentHeight: contentHeight,
            columnX: x,
            columnWidth: width,
            cards: cards,
            nowRule: nowRule,
            nowRuleText: nowRule == nil ? nil : nowText
        )
    }

    static func agendaCardHeight() -> CGFloat {
        14 + AgendaMetrics.lineHeight(AgendaMetrics.cardTitleFont)
            + AgendaMetrics.agendaContentSpacing
            + AgendaMetrics.lineHeight(AgendaMetrics.cardMetaFont)
    }

    static func contentHeight(for item: TrayModel.ScheduleFeedItem, tableWidth: CGFloat, now: Date) -> CGFloat {
        switch item {
        case let .day(group):
            dayLayout(group: group, tableWidth: tableWidth, now: now).contentHeight
        case .emptyPeriod:
            20
        case .monthHeader:
            24
        }
    }

    static func rowTopInset(row: Int) -> CGFloat {
        row == 0 ? AgendaMetrics.verticalPadding : 0
    }

    static func rowBottomInset(row: Int, count: Int) -> CGFloat {
        row == count - 1 ? AgendaMetrics.verticalPadding : 0
    }

    static func rowGap(row: Int, count: Int) -> CGFloat {
        row == count - 1 ? 0 : AgendaMetrics.rowSpacing
    }
}

@MainActor
enum AgendaCardFactory {
    static func agendaCardHeight() -> CGFloat {
        AgendaTableLayout.agendaCardHeight()
    }

    static func agendaCard(event: TrayEvent, frame: CGRect, date: Date) -> AgendaEventCardLayout {
        let x = frame.minX + AgendaMetrics.agendaLeading
        let contentX = x + AgendaMetrics.agendaBarWidth + AgendaMetrics.agendaStackSpacing
        let contentRight = frame.maxX - AgendaMetrics.agendaTrailing
        let contentWidth = max(0, contentRight - contentX)
        let titleLineH = AgendaMetrics.lineHeight(AgendaMetrics.cardTitleFont)
        let metaLineH = AgendaMetrics.lineHeight(AgendaMetrics.cardMetaFont)
        let titleTop = frame.minY + AgendaMetrics.agendaVerticalInset
        let metaTop = titleTop + titleLineH + AgendaMetrics.agendaContentSpacing

        var badge: AgendaSymbolLayout?
        var badgeWidth: CGFloat = 0
        if let glyph = event.kindGlyph {
            let width = AgendaMetrics.symbolWidth(glyph.symbol, size: 10.5)
            let iconRect = CGRect(
                x: contentX,
                y: titleTop + (titleLineH - 11) / 2,
                width: width,
                height: 11
            )
            badge = AgendaSymbolLayout(name: glyph.symbol, frame: iconRect, pointSize: 10.5, weight: .regular)
            badgeWidth = width + 6
        }

        let statusText: String? = switch event.responseState {
        case .needsReply: String(localized: "Reply needed")
        case .tentative: String(localized: "Tentative")
        case .declined: String(localized: "Declined")
        case .accepted: nil
        }
        let statusWidth = statusText.map {
            AgendaMetrics.textWidth($0, font: AgendaMetrics.cardStatusFont)
        } ?? 0
        let statusReserve = statusText == nil ? 0 : statusWidth + 6

        var conference: AgendaButtonLayout?
        var conferenceWidth: CGFloat = 0
        if let url = event.conferenceUrl, !url.isEmpty {
            let title = event.conferenceServiceName
            let iconSize: CGFloat = 10
            let iconW = AgendaMetrics.symbolWidth("video.fill", size: iconSize)
            let textW = title.map { AgendaMetrics.textWidth($0, font: NSFont.systemFont(ofSize: 10)) } ?? 0
            let height = max(AgendaMetrics.lineHeight(NSFont.systemFont(ofSize: 10)), iconSize + 2) + 4
            let width = 5 + iconW + (title == nil ? 0 : 3 + textW) + 5
            let hit = CGRect(
                x: contentRight - width,
                y: titleTop + (titleLineH - height) / 2,
                width: width,
                height: height
            )
            let iconRect = CGRect(
                x: hit.minX + 5,
                y: hit.midY - (iconSize + 2) / 2,
                width: iconW,
                height: iconSize + 2
            )
            let textRect = title.map { _ in
                CGRect(
                    x: iconRect.maxX + 3,
                    y: hit.midY - AgendaMetrics.lineHeight(NSFont.systemFont(ofSize: 10)) / 2,
                    width: textW,
                    height: AgendaMetrics.lineHeight(NSFont.systemFont(ofSize: 10))
                )
            }
            conference = AgendaButtonLayout(
                hitRect: hit,
                icon: AgendaSymbolLayout(
                    name: "video.fill",
                    frame: iconRect,
                    pointSize: iconSize,
                    weight: .regular
                ),
                text: title,
                textRect: textRect,
                textFont: NSFont.systemFont(ofSize: 10),
                drawsCapsuleBackground: true
            )
            conferenceWidth = width + 4
        }

        let titleWidth = max(0, contentWidth - badgeWidth - statusReserve - conferenceWidth)
        let titleRect = CGRect(x: contentX + badgeWidth, y: titleTop, width: titleWidth, height: titleLineH)
        let statusRect = statusText.map { _ in
            CGRect(
                x: titleRect.maxX + 6,
                y: titleTop + (titleLineH - AgendaMetrics.lineHeight(AgendaMetrics.cardStatusFont)) / 2,
                width: statusWidth,
                height: AgendaMetrics.lineHeight(AgendaMetrics.cardStatusFont)
            )
        }

        let timeText = event.formattedTime(on: date)
        let timeWidth = AgendaMetrics.textWidth(timeText, font: AgendaMetrics.cardMetaFont)
        let timeRect = CGRect(
            x: contentX,
            y: metaTop + (metaLineH - AgendaMetrics.lineHeight(AgendaMetrics.cardMetaFont)) / 2,
            width: timeWidth,
            height: AgendaMetrics.lineHeight(AgendaMetrics.cardMetaFont)
        )

        var cursorX = timeRect.maxX
        let calendarName = event.calendarName?.isEmpty == false ? event.calendarName : nil
        let locationText = event.trimmedLocation
        let hasLocation = locationText != nil && event.locationMapsUrl != nil
        let dotWidth = AgendaMetrics.textWidth("·", font: AgendaMetrics.cardSmallFont)

        var calendarText: String?
        var calendarDotRect: CGRect?
        var calendarRect: CGRect?
        var location: AgendaButtonLayout?
        var locationDotRect: CGRect?

        let availableAfterTime = max(0, contentRight - cursorX)
        let calFixed = calendarName == nil ? 0 : 6 + dotWidth + 6
        let locFixed = hasLocation ? 6 + dotWidth + 3 : 0
        let remainingText = max(0, availableAfterTime - calFixed - locFixed)
        let calIdeal = calendarName.map {
            AgendaMetrics.textWidth($0, font: AgendaMetrics.cardCalendarFont)
        } ?? 0
        let locIconSize: CGFloat = 9.5
        let locIconW = AgendaMetrics.symbolWidth("mappin.and.ellipse", size: locIconSize)
        let locTextIdeal = locationText.map {
            AgendaMetrics.textWidth($0, font: AgendaMetrics.cardLocationFont)
        } ?? 0
        let locIdeal = hasLocation ? locIconW + 3 + locTextIdeal + 4 : 0

        var locAllocated: CGFloat = 0
        var calAllocated: CGFloat = 0
        if calendarName != nil, hasLocation {
            if calIdeal + locIdeal <= remainingText {
                calAllocated = calIdeal
                locAllocated = locIdeal
            } else if locIdeal <= remainingText * 0.45 {
                locAllocated = locIdeal
                calAllocated = max(0, remainingText - locAllocated)
            } else if calIdeal <= remainingText * 0.45 {
                calAllocated = calIdeal
                locAllocated = max(0, remainingText - calAllocated)
            } else {
                calAllocated = remainingText * 0.45
                locAllocated = max(0, remainingText - calAllocated)
            }
        } else if calendarName != nil {
            calAllocated = min(calIdeal, remainingText)
        } else if hasLocation {
            locAllocated = min(locIdeal, remainingText)
        }

        if let calendarName {
            cursorX += 6
            let dotRect = CGRect(
                x: cursorX,
                y: metaTop + (metaLineH - AgendaMetrics.lineHeight(AgendaMetrics.cardSmallFont)) / 2,
                width: dotWidth,
                height: AgendaMetrics.lineHeight(AgendaMetrics.cardSmallFont)
            )
            cursorX += dotWidth + 6
            let nameRect = CGRect(
                x: cursorX,
                y: metaTop + (metaLineH - AgendaMetrics.lineHeight(AgendaMetrics.cardCalendarFont)) / 2,
                width: max(0, calAllocated),
                height: AgendaMetrics.lineHeight(AgendaMetrics.cardCalendarFont)
            )
            cursorX = nameRect.maxX
            calendarText = calendarName
            calendarDotRect = dotRect
            calendarRect = nameRect
        }

        if hasLocation, let locationText {
            cursorX += 6
            let dotRect = CGRect(
                x: cursorX,
                y: metaTop + (metaLineH - AgendaMetrics.lineHeight(AgendaMetrics.cardSmallFont)) / 2,
                width: dotWidth,
                height: AgendaMetrics.lineHeight(AgendaMetrics.cardSmallFont)
            )
            cursorX += dotWidth
            // The dot belongs to the meta row, not the button; the button shows the pin and
            // its label, with a little horizontal padding like the SwiftUI button.
            let buttonX = cursorX
            let iconRect = CGRect(
                x: buttonX,
                y: metaTop + (metaLineH - (locIconSize + 2)) / 2,
                width: locIconW,
                height: locIconSize + 2
            )
            let textWidth = max(0, locAllocated - locIconW - 3)
            let textRect = CGRect(
                x: iconRect.maxX + 3,
                y: metaTop + (metaLineH - AgendaMetrics.lineHeight(AgendaMetrics.cardLocationFont)) / 2,
                width: textWidth,
                height: AgendaMetrics.lineHeight(AgendaMetrics.cardLocationFont)
            )
            let hitRect = CGRect(
                x: buttonX,
                y: metaTop - 1,
                width: locAllocated,
                height: metaLineH + 2
            )
            location = AgendaButtonLayout(
                hitRect: hitRect,
                icon: AgendaSymbolLayout(
                    name: "mappin.and.ellipse",
                    frame: iconRect,
                    pointSize: locIconSize,
                    weight: .regular
                ),
                text: locationText,
                textRect: textRect,
                textFont: AgendaMetrics.cardLocationFont,
                drawsCapsuleBackground: false
            )
            locationDotRect = dotRect
        }

        let accentFrame = CGRect(
            x: x,
            y: titleTop + 2,
            width: AgendaMetrics.agendaBarWidth,
            height: max(0, frame.height - AgendaMetrics.agendaVerticalInset * 2 - 4)
        )
        return AgendaEventCardLayout(
            event: event,
            kind: .agenda,
            frame: frame,
            accentFrame: accentFrame,
            badge: badge,
            titleRect: titleRect,
            titleFont: AgendaMetrics.cardTitleFont,
            titleWraps: false,
            statusText: statusText,
            statusRect: statusRect,
            conference: conference,
            location: location,
            locationDotRect: locationDotRect,
            timeText: timeText,
            timeRect: timeRect,
            calendarText: calendarText,
            calendarDotRect: calendarDotRect,
            calendarRect: calendarRect,
            allDayPillRect: nil,
            allDayPillTextRect: nil
        )
    }

    static func compactCardHeight(event: TrayEvent, width: CGFloat) -> CGFloat {
        let insetX = AgendaMetrics.compactLeading + AgendaMetrics.compactBarWidth
            + AgendaMetrics.compactStackSpacing
        let contentWidth = max(0, width - insetX - AgendaMetrics.compactTrailing)
        let titleLineH = AgendaMetrics.lineHeight(AgendaMetrics.compactTitleFont)
        var fixed: CGFloat = 0
        if let glyph = event.kindGlyph {
            fixed += AgendaMetrics.symbolWidth(glyph.symbol, size: 9) + 3
        }
        let locW = event.trimmedLocation != nil && event.locationMapsUrl != nil
            ? AgendaMetrics.symbolWidth("mappin.and.ellipse", size: 8.5) + 4
            : 0
        let confW = event.conferenceUrl?.isEmpty == false
            ? AgendaMetrics.symbolWidth("video.fill", size: 8.5) + 4
            : 0
        if locW > 0 {
            fixed += locW + 3
        }
        if confW > 0 {
            fixed += confW + 3
        }
        if fixed > 0 {
            fixed += 3
        }
        let titleWidth = max(20, contentWidth - fixed)
        let titleHeight: CGFloat
        if titleWidth > 0 {
            let bounding = (event.summary as NSString).boundingRect(
                with: CGSize(width: titleWidth, height: .greatestFiniteMagnitude),
                options: [.usesLineFragmentOrigin, .usesFontLeading],
                attributes: [.font: AgendaMetrics.compactTitleFont]
            )
            titleHeight = min(max(titleLineH, ceil(bounding.height)), titleLineH * 2)
        } else {
            titleHeight = titleLineH
        }
        let timeH = AgendaMetrics.lineHeight(AgendaMetrics.compactTimeFont)
        let hasCalendar = event.calendarName?.isEmpty == false
        let calendarH = AgendaMetrics.lineHeight(AgendaMetrics.compactCalendarFont)
        return AgendaMetrics.compactVerticalInset * 2
            + titleHeight
            + AgendaMetrics.compactContentSpacing
            + timeH
            + (hasCalendar ? AgendaMetrics.compactContentSpacing + calendarH : 0)
    }

    static func compactCard(event: TrayEvent, frame: CGRect, date: Date) -> AgendaEventCardLayout {
        let x = frame.minX + AgendaMetrics.compactLeading
        let contentX = x + AgendaMetrics.compactBarWidth + AgendaMetrics.compactStackSpacing
        let contentRight = frame.maxX - AgendaMetrics.compactTrailing
        let contentWidth = max(0, contentRight - contentX)
        let titleTop = frame.minY + AgendaMetrics.compactVerticalInset
        let titleLineH = AgendaMetrics.lineHeight(AgendaMetrics.compactTitleFont)
        let timeH = AgendaMetrics.lineHeight(AgendaMetrics.compactTimeFont)
        let calendarH = AgendaMetrics.lineHeight(AgendaMetrics.compactCalendarFont)

        var badge: AgendaSymbolLayout?
        var badgeWidth: CGFloat = 0
        if let glyph = event.kindGlyph {
            let width = AgendaMetrics.symbolWidth(glyph.symbol, size: 9)
            badge = AgendaSymbolLayout(
                name: glyph.symbol,
                frame: CGRect(x: contentX, y: titleTop + 1.5, width: width, height: 10),
                pointSize: 9,
                weight: .regular
            )
            badgeWidth = width + 3
        }

        var location: AgendaButtonLayout?
        var locationWidth: CGFloat = 0
        if let loc = event.trimmedLocation, let maps = event.locationMapsUrl {
            let iconSize: CGFloat = 8.5
            let iconW = AgendaMetrics.symbolWidth("mappin.and.ellipse", size: iconSize)
            let width = iconW + 4
            let hit = CGRect(x: contentRight - width, y: titleTop - 1, width: width, height: 13)
            location = AgendaButtonLayout(
                hitRect: hit,
                icon: AgendaSymbolLayout(
                    name: "mappin.and.ellipse",
                    frame: CGRect(x: hit.minX + 2, y: hit.midY - 5, width: iconW, height: 10),
                    pointSize: iconSize,
                    weight: .regular
                ),
                text: loc,
                textRect: nil,
                textFont: nil,
                drawsCapsuleBackground: false
            )
            locationWidth = width
            _ = maps
        }

        var conference: AgendaButtonLayout?
        var conferenceWidth: CGFloat = 0
        if let url = event.conferenceUrl, !url.isEmpty {
            let iconSize: CGFloat = 8.5
            let iconW = AgendaMetrics.symbolWidth("video.fill", size: iconSize)
            let width = iconW + 4
            let right = contentRight - (locationWidth > 0 ? locationWidth + 3 : 0)
            let hit = CGRect(x: right - width, y: titleTop - 1, width: width, height: 13)
            conference = AgendaButtonLayout(
                hitRect: hit,
                icon: AgendaSymbolLayout(
                    name: "video.fill",
                    frame: CGRect(x: hit.minX + 2, y: hit.midY - 5, width: iconW, height: 10),
                    pointSize: iconSize,
                    weight: .regular
                ),
                text: nil,
                textRect: nil,
                textFont: nil,
                drawsCapsuleBackground: false
            )
            conferenceWidth = width
            _ = url
        }

        var fixed = badgeWidth
        if locationWidth > 0 {
            fixed += locationWidth + 3
        }
        if conferenceWidth > 0 {
            fixed += conferenceWidth + 3
        }
        if fixed > 0 {
            fixed += 3
        }
        let titleWidth = max(0, contentWidth - fixed)
        let bounding = (event.summary as NSString).boundingRect(
            with: CGSize(width: max(1, titleWidth), height: .greatestFiniteMagnitude),
            options: [.usesLineFragmentOrigin, .usesFontLeading],
            attributes: [.font: AgendaMetrics.compactTitleFont]
        )
        let titleHeight = min(max(titleLineH, ceil(bounding.height)), titleLineH * 2)
        let titleRect = CGRect(
            x: contentX + badgeWidth,
            y: titleTop,
            width: titleWidth,
            height: titleHeight
        )

        let timeText = event.formattedTime(on: date)
        let timeTop = titleTop + titleHeight + AgendaMetrics.compactContentSpacing
        let timeRect = CGRect(x: contentX, y: timeTop, width: contentWidth, height: timeH)
        let hasCalendar = event.calendarName?.isEmpty == false
        let calendarName = hasCalendar ? event.calendarName : nil
        let calendarRect = calendarName.map {
            _ in CGRect(
                x: contentX,
                y: timeTop + timeH + AgendaMetrics.compactContentSpacing,
                width: contentWidth,
                height: calendarH
            )
        }
        let contentHeight = titleHeight + AgendaMetrics.compactContentSpacing + timeH
            + (hasCalendar ? AgendaMetrics.compactContentSpacing + calendarH : 0)
        let accentFrame = CGRect(
            x: x,
            y: titleTop + 2,
            width: AgendaMetrics.compactBarWidth,
            height: max(0, contentHeight - 4)
        )
        return AgendaEventCardLayout(
            event: event,
            kind: .compact,
            frame: frame,
            accentFrame: accentFrame,
            badge: badge,
            titleRect: titleRect,
            titleFont: AgendaMetrics.compactTitleFont,
            titleWraps: true,
            statusText: nil,
            statusRect: nil,
            conference: conference,
            location: location,
            locationDotRect: nil,
            timeText: timeText,
            timeRect: timeRect,
            calendarText: calendarName,
            calendarDotRect: nil,
            calendarRect: calendarRect,
            allDayPillRect: nil,
            allDayPillTextRect: nil
        )
    }

    static func allDayCard(event: TrayEvent, frame: CGRect, date: Date) -> AgendaEventCardLayout {
        let contentX = frame.minX + 6
        let contentRight = frame.maxX - 6
        let midY = frame.midY
        let accentFrame = CGRect(x: contentX, y: midY - 6, width: 3, height: 12)
        var cursorX = accentFrame.maxX + 5

        var badge: AgendaSymbolLayout?
        var badgeWidth: CGFloat = 0
        if let glyph = event.kindGlyph {
            let width = AgendaMetrics.symbolWidth(glyph.symbol, size: 9.5)
            badge = AgendaSymbolLayout(
                name: glyph.symbol,
                frame: CGRect(x: cursorX, y: midY - 5.5, width: width, height: 11),
                pointSize: 9.5,
                weight: .regular
            )
            badgeWidth = width + 5
            cursorX += badgeWidth
        }

        let pillText = String(localized: "All day")
        let pillTextWidth = AgendaMetrics.textWidth(pillText, font: AgendaMetrics.allDayPillFont)
        let pillWidth = pillTextWidth + 8
        let pillHeight = AgendaMetrics.lineHeight(AgendaMetrics.allDayPillFont) + 2
        let pillRect = CGRect(x: contentRight - pillWidth, y: midY - pillHeight / 2, width: pillWidth, height: pillHeight)
        let pillTextRect = CGRect(
            x: pillRect.minX + 4,
            y: midY - AgendaMetrics.lineHeight(AgendaMetrics.allDayPillFont) / 2,
            width: pillTextWidth,
            height: AgendaMetrics.lineHeight(AgendaMetrics.allDayPillFont)
        )
        var rightX = pillRect.minX

        var conference: AgendaButtonLayout?
        if let url = event.conferenceUrl, !url.isEmpty {
            let iconSize: CGFloat = 8.5
            let iconW = AgendaMetrics.symbolWidth("video.fill", size: iconSize)
            let width = iconW + 4
            let hit = CGRect(x: rightX - 5 - width, y: midY - 7, width: width, height: 14)
            conference = AgendaButtonLayout(
                hitRect: hit,
                icon: AgendaSymbolLayout(
                    name: "video.fill",
                    frame: CGRect(x: hit.minX + 2, y: hit.midY - 5, width: iconW, height: 10),
                    pointSize: iconSize,
                    weight: .regular
                ),
                text: nil,
                textRect: nil,
                textFont: nil,
                drawsCapsuleBackground: false
            )
            rightX = hit.minX - 5
            _ = url
        }

        var location: AgendaButtonLayout?
        if event.trimmedLocation != nil, let maps = event.locationMapsUrl {
            let iconSize: CGFloat = 8.5
            let iconW = AgendaMetrics.symbolWidth("mappin.and.ellipse", size: iconSize)
            let width = iconW + 4
            let hit = CGRect(x: rightX - width, y: midY - 7, width: width, height: 14)
            location = AgendaButtonLayout(
                hitRect: hit,
                icon: AgendaSymbolLayout(
                    name: "mappin.and.ellipse",
                    frame: CGRect(x: hit.minX + 2, y: hit.midY - 5, width: iconW, height: 10),
                    pointSize: iconSize,
                    weight: .regular
                ),
                text: nil,
                textRect: nil,
                textFont: nil,
                drawsCapsuleBackground: false
            )
            rightX = hit.minX - 5
            _ = maps
        }

        let calendarName = event.calendarName.flatMap { $0.isEmpty ? nil : $0 }
        var calendarRect: CGRect?
        if let calendarName {
            let width = AgendaMetrics.textWidth(calendarName, font: AgendaMetrics.allDayCalendarFont)
            let rect = CGRect(
                x: rightX - width,
                y: midY - AgendaMetrics.lineHeight(AgendaMetrics.allDayCalendarFont) / 2,
                width: width,
                height: AgendaMetrics.lineHeight(AgendaMetrics.allDayCalendarFont)
            )
            calendarRect = rect
            rightX = rect.minX - 5
        }

        let titleX = cursorX
        let titleRight = max(titleX, rightX - 4)
        let titleRect = CGRect(
            x: titleX,
            y: midY - AgendaMetrics.lineHeight(AgendaMetrics.allDayTitleFont) / 2,
            width: titleRight - titleX,
            height: AgendaMetrics.lineHeight(AgendaMetrics.allDayTitleFont)
        )

        return AgendaEventCardLayout(
            event: event,
            kind: .allDay,
            frame: frame,
            accentFrame: accentFrame,
            badge: badge,
            titleRect: titleRect,
            titleFont: AgendaMetrics.allDayTitleFont,
            titleWraps: false,
            statusText: nil,
            statusRect: nil,
            conference: conference,
            location: location,
            locationDotRect: nil,
            timeText: event.formattedTime(on: date),
            timeRect: .zero,
            calendarText: calendarName,
            calendarDotRect: nil,
            calendarRect: calendarRect,
            allDayPillRect: pillRect,
            allDayPillTextRect: pillTextRect
        )
    }
}
