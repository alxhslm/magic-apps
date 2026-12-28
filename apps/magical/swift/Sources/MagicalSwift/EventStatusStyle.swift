import SwiftUI

/// How the user answered an invitation, as every event card draws it.
///
/// `myResponseStatus` comes from Google as `0` needs action, `1` declined, `2` tentative
/// and `3` accepted; `-1` is an event with no invitation, which reads as accepted.
public enum EventResponseState: Equatable, Sendable {
    case accepted
    case tentative
    case needsReply
    case declined

    public init(myResponseStatus: Int) {
        switch myResponseStatus {
        case 0: self = .needsReply
        case 1: self = .declined
        case 2: self = .tentative
        default: self = .accepted
        }
    }
}

/// The fill a status paints behind a card.
public enum EventStatusFill: Equatable {
    case none
    case solid(Color)
    case striped(base: Color, stripe: Color, spacing: CGFloat)
}

/// The one place an RSVP state chooses its fill and border.
///
/// Every card style uses this so the pattern never changes with density.
public struct EventStatusStyle: Equatable {
    public let fill: EventStatusFill
    public let border: Color
    public let borderStyle: StrokeStyle

    public init(
        state: EventResponseState,
        calendarColor: Color,
        borderWidth: CGFloat,
        stripeSpacing: CGFloat,
        highlighted: Bool = false
    ) {
        switch state {
        case .accepted:
            fill = .solid(calendarColor.opacity(highlighted ? 0.24 : 0.18))
            border = calendarColor.opacity(highlighted ? 0.6 : 0.5)
            borderStyle = StrokeStyle(lineWidth: borderWidth)
        case .tentative:
            fill = .striped(
                base: calendarColor.opacity(highlighted ? 0.1 : 0.06),
                stripe: calendarColor.opacity(highlighted ? 0.38 : 0.3),
                spacing: stripeSpacing
            )
            border = calendarColor.opacity(highlighted ? 0.6 : 0.5)
            borderStyle = StrokeStyle(lineWidth: borderWidth)
        case .needsReply:
            fill = .none
            border = calendarColor.opacity(highlighted ? 0.9 : 0.75)
            borderStyle = StrokeStyle(lineWidth: borderWidth, dash: [2, 2])
        case .declined:
            fill = .solid(calendarColor.opacity(highlighted ? 0.12 : 0.06))
            border = calendarColor.opacity(highlighted ? 0.35 : 0.22)
            borderStyle = StrokeStyle(lineWidth: borderWidth)
        }
    }
}

/// Paints a card's status fill and outline in one place.
public struct EventStatusSurface<S: InsettableShape>: View {
    public let style: EventStatusStyle
    public let shape: S
    public var stripeWidth: CGFloat = 1

    public init(style: EventStatusStyle, shape: S, stripeWidth: CGFloat = 1) {
        self.style = style
        self.shape = shape
        self.stripeWidth = stripeWidth
    }

    public var body: some View {
        ZStack {
            switch style.fill {
            case .none:
                // A greedy clear shape keeps the overlay's frame when there is no fill.
                shape.fill(Color.clear)
            case let .solid(color):
                shape.fill(color)
            case let .striped(base, stripe, spacing):
                shape.fill(base)
                DiagonalStripes(spacing: spacing)
                    .stroke(stripe, lineWidth: stripeWidth)
                    .clipShape(shape)
            }
        }
        .overlay(shape.strokeBorder(style.border, style: style.borderStyle))
    }
}

/// Diagonal pinstripes for a tentative event.
struct DiagonalStripes: Shape {
    let spacing: CGFloat

    func path(in rect: CGRect) -> Path {
        var path = Path()
        let step = max(spacing, 1)
        var x = rect.minX - rect.height
        while x < rect.maxX {
            path.move(to: CGPoint(x: x, y: rect.maxY))
            path.addLine(to: CGPoint(x: x + rect.height, y: rect.minY))
            x += step
        }
        return path
    }
}
