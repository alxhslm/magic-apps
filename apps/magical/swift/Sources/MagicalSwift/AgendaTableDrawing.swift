import AppKit
import AppUI
import Foundation

enum AgendaButtonTarget {
    case location
    case conference
}

@MainActor
enum AgendaDrawing {
    static func text(
        _ string: String,
        in rect: CGRect,
        font: NSFont,
        color: NSColor,
        alignment: NSTextAlignment = .left,
        lineBreak: NSLineBreakMode = .byTruncatingTail,
        wraps: Bool = false,
        strikethrough: Bool = false,
        tracking: CGFloat = 0
    ) {
        guard !string.isEmpty, rect.width > 0.5, rect.height > 0.5 else { return }
        let paragraph = NSMutableParagraphStyle()
        paragraph.alignment = alignment
        paragraph.lineBreakMode = lineBreak
        if wraps {
            paragraph.lineSpacing = 0
        }
        var attributes: [NSAttributedString.Key: Any] = [
            .font: font,
            .foregroundColor: color,
            .paragraphStyle: paragraph,
        ]
        if tracking != 0 {
            attributes[.kern] = tracking
        }
        if strikethrough {
            attributes[.strikethroughStyle] = NSUnderlineStyle.single.rawValue
            attributes[.strikethroughColor] = color
        }
        let attributed = NSAttributedString(string: string, attributes: attributes)
        attributed.draw(
            with: rect,
            options: [.usesLineFragmentOrigin, .usesFontLeading, .truncatesLastVisibleLine]
        )
    }

    static func symbol(
        _ layout: AgendaSymbolLayout,
        color: NSColor
    ) {
        guard let image = AgendaMetrics.symbolImage(
            layout.name,
            pointSize: layout.pointSize,
            weight: layout.weight,
            color: color
        ) else { return }
        let frame = layout.frame
        let size = image.size
        guard size.width > 0, size.height > 0 else { return }
        let scale = min(frame.width / size.width, frame.height / size.height)
        let drawSize = CGSize(width: size.width * scale, height: size.height * scale)
        let drawRect = CGRect(
            x: frame.midX - drawSize.width / 2,
            y: frame.midY - drawSize.height / 2,
            width: drawSize.width,
            height: drawSize.height
        )
        image.draw(
            in: drawRect,
            from: .zero,
            operation: .sourceOver,
            fraction: 1,
            respectFlipped: true,
            hints: nil
        )
    }

    static func cardSurface(
        rect: CGRect,
        cornerRadius: CGFloat,
        event: TrayEvent,
        kind: AgendaCardKind,
        highlighted: Bool
    ) {
        let path = NSBezierPath(roundedRect: rect, xRadius: cornerRadius, yRadius: cornerRadius)
        if kind == .allDay {
            // The all-day line is a single 20pt strip; clipping its rounding keeps the
            // pill and accent inside the capsule when a card is narrow.
            path.addClip()
        }
        NSColor.controlBackgroundColor.withAlphaComponent(0.85).setFill()
        path.fill()

        let color = NSColor(hex: event.colorHex)
        let borderWidth = kind.borderWidth
        let stripeSpacing = kind.stripeSpacing

        switch event.responseState {
        case .accepted:
            color.withAlphaComponent(highlighted ? 0.24 : 0.18).setFill()
            path.fill()
            color.withAlphaComponent(highlighted ? 0.6 : 0.5).setStroke()
            path.lineWidth = borderWidth
            path.stroke()
        case .tentative:
            color.withAlphaComponent(highlighted ? 0.1 : 0.06).setFill()
            path.fill()
            NSGraphicsContext.saveGraphicsState()
            path.addClip()
            let stripes = NSBezierPath()
            let step = max(stripeSpacing, 1)
            var x = rect.minX - rect.height
            while x < rect.maxX {
                stripes.move(to: CGPoint(x: x, y: rect.maxY))
                stripes.line(to: CGPoint(x: x + rect.height, y: rect.minY))
                x += step
            }
            stripes.lineWidth = 1
            color.withAlphaComponent(highlighted ? 0.38 : 0.3).setStroke()
            stripes.stroke()
            NSGraphicsContext.restoreGraphicsState()
            color.withAlphaComponent(highlighted ? 0.6 : 0.5).setStroke()
            path.lineWidth = borderWidth
            path.stroke()
        case .needsReply:
            color.withAlphaComponent(highlighted ? 0.9 : 0.75).setStroke()
            path.lineWidth = borderWidth
            let dash: [CGFloat] = [2, 2]
            dash.withUnsafeBufferPointer { buffer in
                path.setLineDash(buffer.baseAddress, count: 2, phase: 0)
            }
            path.stroke()
        case .declined:
            color.withAlphaComponent(highlighted ? 0.12 : 0.06).setFill()
            path.fill()
            color.withAlphaComponent(highlighted ? 0.35 : 0.22).setStroke()
            path.lineWidth = borderWidth
            path.stroke()
        }
    }

    static func card(
        _ layout: AgendaEventCardLayout,
        highlighted: Bool,
        hoveredButton: AgendaButtonTarget?
    ) {
        cardSurface(
            rect: layout.frame,
            cornerRadius: layout.kind.cornerRadius,
            event: layout.event,
            kind: layout.kind,
            highlighted: highlighted
        )
        cardContent(layout, hoveredButton: hoveredButton)
    }

    /// The accent, labels and buttons inside a card. Hover only repaints the surface behind
    /// them, so this content stays cached in its own layer while the pointer crosses cards.
    static func cardContent(
        _ layout: AgendaEventCardLayout,
        hoveredButton: AgendaButtonTarget?
    ) {
        let accentColor = NSColor(hex: layout.event.colorHex)
        accentColor.setFill()
        let accentRadius = layout.accentFrame.width / 2
        NSBezierPath(
            roundedRect: layout.accentFrame,
            xRadius: accentRadius,
            yRadius: accentRadius
        ).fill()

        if let badge = layout.badge {
            symbol(badge, color: .secondaryLabelColor)
        }

        let titleColor: NSColor = layout.event.isCompleted || layout.event.isDeclined
            ? .secondaryLabelColor
            : .labelColor
        if layout.titleWraps {
            text(
                layout.event.summary,
                in: layout.titleRect,
                font: layout.titleFont,
                color: titleColor,
                lineBreak: .byWordWrapping,
                wraps: true,
                strikethrough: layout.event.isDeclined
            )
        } else {
            text(
                layout.event.summary,
                in: layout.titleRect,
                font: layout.titleFont,
                color: titleColor,
                strikethrough: layout.event.isDeclined
            )
        }

        if let status = layout.statusText, let rect = layout.statusRect {
            let color: NSColor = layout.event.responseState == .needsReply
                ? .secondaryLabelColor
                : .tertiaryLabelColor
            text(status, in: rect, font: AgendaMetrics.cardStatusFont, color: color)
        }

        if let conference = layout.conference {
            button(
                conference,
                hovered: hoveredButton == .conference,
                iconColor: hoveredButton == .conference ? .labelColor : .secondaryLabelColor
            )
        }

        switch layout.kind {
        case .agenda:
            text(layout.timeText, in: layout.timeRect, font: AgendaMetrics.cardMetaFont, color: .secondaryLabelColor)
            if let dotRect = layout.calendarDotRect {
                text("·", in: dotRect, font: AgendaMetrics.cardSmallFont, color: .tertiaryLabelColor)
            }
            if let calendar = layout.calendarText, let rect = layout.calendarRect {
                text(calendar, in: rect, font: AgendaMetrics.cardCalendarFont, color: .tertiaryLabelColor)
            }
            if let dotRect = layout.locationDotRect {
                text("·", in: dotRect, font: AgendaMetrics.cardSmallFont, color: .tertiaryLabelColor)
            }
            if let location = layout.location {
                button(
                    location,
                    hovered: hoveredButton == .location,
                    iconColor: hoveredButton == .location ? .labelColor : .secondaryLabelColor
                )
            }
        case .compact:
            text(layout.timeText, in: layout.timeRect, font: AgendaMetrics.compactTimeFont, color: .secondaryLabelColor)
            if let calendar = layout.calendarText, let rect = layout.calendarRect {
                text(calendar, in: rect, font: AgendaMetrics.compactCalendarFont, color: .tertiaryLabelColor)
            }
        case .allDay:
            if let rect = layout.calendarRect, let calendar = layout.calendarText {
                text(calendar, in: rect, font: AgendaMetrics.allDayCalendarFont, color: .tertiaryLabelColor)
            }
            if let location = layout.location {
                button(
                    location,
                    hovered: hoveredButton == .location,
                    iconColor: hoveredButton == .location ? .labelColor : .secondaryLabelColor
                )
            }
            if let conference = layout.conference {
                button(
                    conference,
                    hovered: hoveredButton == .conference,
                    iconColor: hoveredButton == .conference ? .labelColor : .secondaryLabelColor
                )
            }
            if let pill = layout.allDayPillRect, let textRect = layout.allDayPillTextRect {
                NSColor.labelColor.withAlphaComponent(0.06).setFill()
                NSBezierPath(
                    roundedRect: pill,
                    xRadius: pill.height / 2,
                    yRadius: pill.height / 2
                ).fill()
                text(
                    String(localized: "All day"),
                    in: textRect,
                    font: AgendaMetrics.allDayPillFont,
                    color: .secondaryLabelColor
                )
            }
        }
    }

    static func button(
        _ layout: AgendaButtonLayout,
        hovered: Bool,
        iconColor: NSColor
    ) {
        if layout.drawsCapsuleBackground, hovered {
            NSColor.labelColor.withAlphaComponent(0.08).setFill()
            let radius = layout.hitRect.height / 2
            NSBezierPath(
                roundedRect: layout.hitRect,
                xRadius: radius,
                yRadius: radius
            ).fill()
        }
        symbol(layout.icon, color: iconColor)
        if let textString = layout.text, let textRect = layout.textRect, let font = layout.textFont {
            text(
                textString,
                in: textRect,
                font: font,
                color: hovered ? .labelColor : .secondaryLabelColor
            )
        }
    }

    static func nowRule(_ layout: AgendaNowRuleLayout) {
        NSColor.systemRed.setFill()
        NSBezierPath(ovalIn: layout.circleRect).fill()
        NSBezierPath(rect: layout.lineRect).fill()
        text(layout.text, in: layout.textRect, font: AgendaMetrics.nowFont, color: .systemRed)
    }

    static func gapDivider(textString: String, width: CGFloat) {
        let font = AgendaMetrics.gapTextFont
        let textWidth = AgendaMetrics.textWidth(textString, font: font)
        let lineH = AgendaMetrics.lineHeight(font)
        let totalWidth = width - AgendaMetrics.outerLeading - AgendaMetrics.outerTrailing - 8
        let left = AgendaMetrics.outerLeading + 4
        let right = left + totalWidth
        let mid = (left + right) / 2
        let textRect = CGRect(
            x: mid - textWidth / 2,
            y: (20 - lineH) / 2,
            width: textWidth,
            height: lineH
        )
        NSColor.labelColor.withAlphaComponent(0.08).setFill()
        let lineY: CGFloat = 9.5
        NSBezierPath(rect: CGRect(x: left, y: lineY, width: max(0, textRect.minX - 8 - left), height: 1)).fill()
        NSBezierPath(rect: CGRect(x: textRect.maxX + 8, y: lineY, width: max(0, right - textRect.maxX - 8), height: 1)).fill()
        text(textString, in: textRect, font: font, color: .tertiaryLabelColor)
    }

    static func monthHeader(title: String, width: CGFloat) {
        let font = AgendaMetrics.monthTitleFont
        let titleWidth = AgendaMetrics.textWidth(title, font: font)
        let lineH = AgendaMetrics.lineHeight(font)
        let x = AgendaMetrics.outerLeading + 4
        let right = width - AgendaMetrics.outerTrailing - 4
        let titleRect = CGRect(x: x, y: 8, width: titleWidth, height: lineH)
        let lineRect = CGRect(
            x: titleRect.maxX + 8,
            y: 8 + (lineH - 1) / 2,
            width: max(0, right - titleRect.maxX - 8),
            height: 1
        )
        text(title, in: titleRect, font: font, color: .secondaryLabelColor)
        NSColor.labelColor.withAlphaComponent(0.12).setFill()
        NSBezierPath(rect: lineRect).fill()
    }
}

final class AgendaDayGutterView: NSView {
    var dayLabel = ""
    var dateNumber = ""

    override var isFlipped: Bool {
        true
    }

    func configure(group: TrayModel.DayScheduleGroup) {
        dayLabel = group.dayLabel
        dateNumber = group.dateNumber
        needsDisplay = true
    }

    override func draw(_: NSRect) {
        let labelFont = AgendaMetrics.dayLabelFont
        let numberFont = AgendaMetrics.dayNumberFont
        let labelH = AgendaMetrics.lineHeight(labelFont)
        let numberH = AgendaMetrics.lineHeight(numberFont)
        AgendaDrawing.text(
            dayLabel,
            in: CGRect(x: 0, y: 0, width: bounds.width, height: labelH),
            font: labelFont,
            color: .secondaryLabelColor,
            alignment: .center,
            tracking: 0.3
        )
        AgendaDrawing.text(
            dateNumber,
            in: CGRect(x: 0, y: labelH + 1, width: bounds.width, height: numberH),
            font: numberFont,
            color: .labelColor,
            alignment: .center
        )
    }
}

final class AgendaCardContentView: NSView {
    var layout: AgendaEventCardLayout?
    var hoveredButton: AgendaButtonTarget?

    override var isFlipped: Bool {
        true
    }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
    }

    required init?(coder _: NSCoder) {
        nil
    }

    override func draw(_: NSRect) {
        guard let layout, let context = NSGraphicsContext.current?.cgContext else { return }
        context.saveGState()
        context.translateBy(x: -layout.frame.minX, y: -layout.frame.minY)
        AgendaDrawing.cardContent(layout, hoveredButton: hoveredButton)
        context.restoreGState()
    }
}

final class AgendaCardDrawView: NSView {
    private let contentView = AgendaCardContentView()
    private(set) var layout: AgendaEventCardLayout?
    private var highlighted = false

    override var isFlipped: Bool {
        true
    }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        addSubview(contentView)
    }

    required init?(coder _: NSCoder) {
        nil
    }

    func configure(
        layout: AgendaEventCardLayout,
        originY: CGFloat,
        highlighted: Bool,
        hoveredButton: AgendaButtonTarget?
    ) {
        self.layout = layout
        self.highlighted = highlighted
        frame = layout.frame.offsetBy(dx: 0, dy: originY)
        contentView.frame = bounds
        contentView.layout = layout
        contentView.hoveredButton = highlighted ? hoveredButton : nil
        contentView.needsDisplay = true
        needsDisplay = true
    }

    func setHover(highlighted: Bool, button: AgendaButtonTarget?) {
        if self.highlighted != highlighted {
            self.highlighted = highlighted
            needsDisplay = true
        }
        let newButton = highlighted ? button : nil
        if contentView.hoveredButton != newButton {
            contentView.hoveredButton = newButton
            contentView.needsDisplay = true
        }
    }

    override func draw(_: NSRect) {
        guard let layout else { return }
        AgendaDrawing.cardSurface(
            rect: bounds,
            cornerRadius: layout.kind.cornerRadius,
            event: layout.event,
            kind: layout.kind,
            highlighted: highlighted
        )
    }
}

final class AgendaRowCellView: NSTableCellView {
    private let gutterView = AgendaDayGutterView()
    private var cardViews: [AgendaCardDrawView] = []
    private var item: TrayModel.ScheduleFeedItem?
    private var dayLayout: AgendaDayLayout?
    private var contentHeight: CGFloat = 0
    private(set) var contentOriginY: CGFloat = 0
    private(set) var hoveredEventID: String?
    private(set) var hoveredButton: AgendaButtonTarget?

    var onSelectEvent: ((TrayEvent) -> Void)?
    var onLocationClick: ((TrayEvent) -> Void)?
    var onConferenceClick: ((TrayEvent) -> Void)?
    var onMenu: ((TrayEvent) -> NSMenu?)?

    override var isFlipped: Bool {
        true
    }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        gutterView.wantsLayer = true
        gutterView.isHidden = true
        addSubview(gutterView)
    }

    required init?(coder _: NSCoder) {
        nil
    }

    override func prepareForReuse() {
        super.prepareForReuse()
        hoveredEventID = nil
        hoveredButton = nil
        gutterView.isHidden = true
        item = nil
        dayLayout = nil
        cardViews.forEach { $0.isHidden = true }
    }

    func configure(
        item: TrayModel.ScheduleFeedItem,
        width: CGFloat,
        topInset: CGFloat,
        dayLayout: AgendaDayLayout?
    ) {
        self.item = item
        contentOriginY = topInset
        self.dayLayout = dayLayout
        hoveredEventID = nil
        hoveredButton = nil
        switch item {
        case let .day(group):
            let layout = dayLayout ?? AgendaTableLayout.dayLayout(
                group: group,
                tableWidth: width,
                now: Date()
            )
            self.dayLayout = layout
            contentHeight = layout.contentHeight
            gutterView.isHidden = false
            gutterView.configure(group: group)
            gutterView.frame = CGRect(
                x: AgendaMetrics.outerLeading,
                y: topInset + AgendaMetrics.gutterTopInset,
                width: AgendaMetrics.gutterWidth,
                height: AgendaMetrics.gutterHeight
            )
            configureCards(layout.cards, originY: topInset)
        case .emptyPeriod:
            self.dayLayout = nil
            contentHeight = 20
            gutterView.isHidden = true
            cardViews.forEach { $0.isHidden = true }
        case .monthHeader:
            self.dayLayout = nil
            contentHeight = 24
            gutterView.isHidden = true
            cardViews.forEach { $0.isHidden = true }
        }
        frame.size.width = width
        needsDisplay = true
    }

    private func configureCards(_ cards: [AgendaEventCardLayout], originY: CGFloat) {
        while cardViews.count < cards.count {
            let view = AgendaCardDrawView()
            addSubview(view)
            cardViews.append(view)
        }
        for (index, card) in cards.enumerated() {
            let view = cardViews[index]
            view.isHidden = false
            view.configure(layout: card, originY: originY, highlighted: false, hoveredButton: nil)
        }
        for index in cards.count ..< cardViews.count {
            cardViews[index].isHidden = true
        }
    }

    var rowContentHeight: CGFloat {
        contentHeight
    }

    func setGutterHidden(_ hidden: Bool) {
        if gutterView.isHidden != hidden {
            gutterView.isHidden = hidden
        }
    }

    func resetGutterFrame() {
        let y = contentOriginY + AgendaMetrics.gutterTopInset
        if abs(gutterView.frame.origin.y - y) > 0.01 {
            gutterView.frame.origin.y = y
        }
    }

    func setHover(eventID: String?, button: AgendaButtonTarget?) {
        if hoveredEventID == eventID, hoveredButton == button {
            return
        }
        hoveredEventID = eventID
        hoveredButton = button
        for cardView in cardViews where !cardView.isHidden {
            let matches = cardView.layout?.event.id == eventID
            cardView.setHover(highlighted: matches, button: matches ? button : nil)
        }
    }

    func clearHover() {
        setHover(eventID: nil, button: nil)
    }

    func hit(at point: CGPoint) -> (card: AgendaEventCardLayout, button: AgendaButtonTarget?)? {
        guard let dayLayout else { return nil }
        let contentPoint = CGPoint(x: point.x, y: point.y - contentOriginY)
        guard let card = dayLayout.card(at: contentPoint) else { return nil }
        if let location = card.location, location.hitRect.contains(contentPoint) {
            return (card, .location)
        }
        if let conference = card.conference, conference.hitRect.contains(contentPoint) {
            return (card, .conference)
        }
        return (card, nil)
    }

    override func draw(_: NSRect) {
        guard let item, let context = NSGraphicsContext.current?.cgContext else { return }
        context.saveGState()
        context.translateBy(x: 0, y: contentOriginY)
        switch item {
        case .day:
            if let rule = dayLayout?.nowRule {
                AgendaDrawing.nowRule(rule)
            }
        case let .emptyPeriod(_, text, _):
            AgendaDrawing.gapDivider(textString: text, width: bounds.width)
        case let .monthHeader(_, title, _):
            AgendaDrawing.monthHeader(title: title, width: bounds.width)
        }
        context.restoreGState()
    }

    override func acceptsFirstMouse(for _: NSEvent?) -> Bool {
        true
    }

    override func mouseDown(with event: NSEvent) {
        let point = convert(event.locationInWindow, from: nil)
        guard let hit = hit(at: point) else { return }
        switch hit.button {
        case .location:
            onLocationClick?(hit.card.event)
        case .conference:
            onConferenceClick?(hit.card.event)
        case nil:
            onSelectEvent?(hit.card.event)
        }
    }

    override func menu(for event: NSEvent) -> NSMenu? {
        let point = convert(event.locationInWindow, from: nil)
        guard let hit = hit(at: point) else { return nil }
        return onMenu?(hit.card.event)
    }
}
