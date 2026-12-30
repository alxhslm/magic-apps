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

/// The alpha values, stripe spacing and line style an RSVP state uses.
///
/// Both the SwiftUI cards and the AppKit agenda read these so the two renderers cannot
/// drift apart on what each state looks like.
public struct EventStatusAppearance: Equatable, Sendable {
    public let fillAlpha: CGFloat?
    public let stripeAlpha: CGFloat?
    public let stripeSpacing: CGFloat
    public let borderAlpha: CGFloat
    public let borderWidth: CGFloat
    public let dashed: Bool

    public init(
        state: EventResponseState,
        borderWidth: CGFloat,
        stripeSpacing: CGFloat,
        highlighted: Bool = false
    ) {
        self.borderWidth = borderWidth
        self.stripeSpacing = stripeSpacing
        switch state {
        case .accepted:
            fillAlpha = highlighted ? 0.24 : 0.18
            stripeAlpha = nil
            borderAlpha = highlighted ? 0.6 : 0.5
            dashed = false
        case .tentative:
            fillAlpha = highlighted ? 0.1 : 0.06
            stripeAlpha = highlighted ? 0.38 : 0.3
            borderAlpha = highlighted ? 0.6 : 0.5
            dashed = false
        case .needsReply:
            fillAlpha = nil
            stripeAlpha = nil
            borderAlpha = highlighted ? 0.9 : 0.75
            dashed = true
        case .declined:
            fillAlpha = highlighted ? 0.12 : 0.06
            stripeAlpha = nil
            borderAlpha = highlighted ? 0.35 : 0.22
            dashed = false
        }
    }
}

/// The SwiftUI card's fill and border for a state.
///
/// Every card style uses this, built from the shared `EventStatusAppearance` values so the
/// SwiftUI and AppKit renderers stay in step.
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
        let appearance = EventStatusAppearance(
            state: state,
            borderWidth: borderWidth,
            stripeSpacing: stripeSpacing,
            highlighted: highlighted
        )
        if let fillAlpha = appearance.fillAlpha, let stripeAlpha = appearance.stripeAlpha {
            fill = .striped(
                base: calendarColor.opacity(fillAlpha),
                stripe: calendarColor.opacity(stripeAlpha),
                spacing: appearance.stripeSpacing
            )
        } else if let fillAlpha = appearance.fillAlpha {
            fill = .solid(calendarColor.opacity(fillAlpha))
        } else {
            fill = .none
        }
        border = calendarColor.opacity(appearance.borderAlpha)
        borderStyle = StrokeStyle(
            lineWidth: appearance.borderWidth,
            dash: appearance.dashed ? [2, 2] : []
        )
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
