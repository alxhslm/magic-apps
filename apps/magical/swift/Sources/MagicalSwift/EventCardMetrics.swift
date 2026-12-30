import CoreGraphics

/// The spacing and size rules shared by the SwiftUI event cards and the AppKit agenda cards.
///
/// The agenda draws its own cards for scroll performance; keeping the geometry here means the
/// agenda, day grid and widgets cannot slowly drift apart.
enum EventCardMetrics {
    static func cornerRadius(_ style: EventCardStyle) -> CGFloat {
        switch style {
        case .agenda: 8
        case .compact: 7
        case .grid: 6
        case .allDay: 5
        }
    }

    static func barWidth(_ style: EventCardStyle) -> CGFloat {
        style == .agenda ? 3.5 : 3
    }

    static func barInset(_ style: EventCardStyle) -> CGFloat {
        style == .agenda ? 2 : (style == .grid ? 3 : 2)
    }

    static func stackSpacing(_ style: EventCardStyle) -> CGFloat {
        style == .agenda ? 8 : (style == .grid ? 4 : 5)
    }

    static func contentSpacing(_ style: EventCardStyle) -> CGFloat {
        style == .agenda ? 3 : (style == .grid ? 1 : 2)
    }

    static func leadingInset(_ style: EventCardStyle) -> CGFloat {
        style == .agenda ? 6 : (style == .grid ? 4 : 5)
    }

    static func trailingInset(_ style: EventCardStyle) -> CGFloat {
        style == .agenda ? 8 : (style == .grid ? 3 : 4)
    }

    static func verticalInset(_ style: EventCardStyle) -> CGFloat {
        style == .agenda ? 7 : (style == .grid ? 3 : 5)
    }

    static func stripeSpacing(_ style: EventCardStyle) -> CGFloat {
        switch style {
        case .agenda: 6
        case .compact, .grid: 5
        case .allDay: 4
        }
    }

    static func statusBorderWidth(_ style: EventCardStyle) -> CGFloat {
        style == .allDay ? 0.9 : 1
    }
}
