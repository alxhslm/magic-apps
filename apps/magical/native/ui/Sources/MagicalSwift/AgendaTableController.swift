import AppKit
import AppRPC
import AppUI
import Foundation
import QuartzCore

/// Scroll view that reports pointer and bounds changes to the agenda coordinator.
///
/// The AppKit agenda draws cards itself instead of hosting SwiftUI views per row. One tracking
/// area on the scroll view covers every card and the date gutter, the way Itsycal's table does,
/// so hovering costs one callback rather than a view per card.
final class AgendaScrollView: NSScrollView {
    var onLayout: (() -> Void)?
    var onMouseMoved: ((NSPoint) -> Void)?
    var onMouseExited: (() -> Void)?
    var onWindowChanged: ((Bool) -> Void)?

    private var trackingArea: NSTrackingArea?

    override func layout() {
        super.layout()
        onLayout?()
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let trackingArea {
            removeTrackingArea(trackingArea)
        }
        let frame = contentView.frame
        let area = NSTrackingArea(
            rect: frame,
            options: [.mouseMoved, .mouseEnteredAndExited, .activeAlways],
            owner: self,
            userInfo: nil
        )
        addTrackingArea(area)
        trackingArea = area
    }

    override func mouseMoved(with event: NSEvent) {
        onMouseMoved?(event.locationInWindow)
    }

    override func mouseExited(with _: NSEvent) {
        onMouseExited?()
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        onWindowChanged?(window != nil)
    }
}

private final class AgendaMenuClosure: NSObject {
    let run: () -> Void

    init(_ run: @escaping () -> Void) {
        self.run = run
    }
}

@MainActor
final class AgendaTableCoordinator: NSObject, NSTableViewDataSource, NSTableViewDelegate {
    private weak var scrollView: AgendaScrollView?
    private let table = NSTableView()
    private let stickyGutterView = AgendaDayGutterView()
    private var stickyGutterRow: Int?
    private var rows: [TrayModel.ScheduleFeedItem] = []
    private var contentHeights: [CGFloat] = []
    private var rowLayouts: [AgendaDayLayout?] = []
    private var rowHeights: [CGFloat] = []
    private var totalHeight: CGFloat = 0
    private var tableWidth: CGFloat = 0
    private var layoutNow = Date()

    var selectedDate: Date = .init()
    var requestedScrollDate: Date?
    var scrollRequestToken = 0
    var source = "Agenda"
    var feedRevision = 0
    var isExplainedElsewhere = false

    var onSelectEvent: ((TrayEvent) -> Void)?
    var onJoinCall: ((String, String) -> Void)?
    var onOpenUrl: ((String, String) -> Void)?
    var onRsvp: ((TrayEvent, String) -> Void)?
    var onDeleteEvent: ((TrayEvent) -> Void)?
    var onCompleteTask: ((TrayEvent, Bool) -> Void)?
    var onPopOut: ((TrayEvent) -> Void)?
    var onDayScrolledIntoView: ((Date) -> Void)?
    var onHoverDate: ((Date?) -> Void)?
    var onScrolledNearStart: ((Date) -> Void)?
    var onScrolledNearEnd: ((Date) -> Void)?

    private var seenFeedSignature = ""
    private var lastScrollToken: Int?
    private var needsScrollRequest = false
    private var hasInitialScrolled = false
    private var initialScrollStarted = false
    private var isSuppressing = false
    private var suppressionToken = 0
    private var pendingScrollDate: Date?

    private var topmostKey = ""
    private var lastSelectionUpdate: TimeInterval = 0
    private var pendingSelectionDate: Date?
    private var selectionWorkItem: DispatchWorkItem?
    private var hoverWorkItem: DispatchWorkItem?

    private var hoveredRowIndex: Int?
    private var hoveredEventID: String?
    private var hoveredButton: AgendaButtonTarget?
    private var hoveredDay: Date?
    private var wasFirstVisible = false
    private var wasLastVisible = false
    private var boundsObserver: NSObjectProtocol?
    private var clockTimer: Timer?

    private static let keyFormatter: DateFormatter = {
        let df = DateFormatter()
        df.dateFormat = "yyyy-MM-dd"
        df.timeZone = .current
        return df
    }()

    private static let hoverDelay: TimeInterval = 0.12
    private static let selectionUpdateInterval: TimeInterval = 0.12
    private static let scrollSuppressionDelay: TimeInterval = 0.3
    private static let scrollAnimationDuration: TimeInterval = 0.25

    deinit {
        if let boundsObserver {
            NotificationCenter.default.removeObserver(boundsObserver)
        }
        clockTimer?.invalidate()
    }

    func attach(to scrollView: AgendaScrollView) {
        self.scrollView = scrollView
        let column = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("agenda"))
        column.resizingMask = .autoresizingMask
        table.addTableColumn(column)
        table.headerView = nil
        table.style = .plain
        table.intercellSpacing = .zero
        table.backgroundColor = .clear
        table.selectionHighlightStyle = .none
        table.refusesFirstResponder = true
        table.focusRingType = .none
        table.autoresizingMask = [.width]
        table.delegate = self
        table.dataSource = self
        scrollView.wantsLayer = true
        table.wantsLayer = true
        scrollView.documentView = table
        stickyGutterView.wantsLayer = true
        stickyGutterView.isHidden = true
        stickyGutterView.frame = NSRect(
            x: AgendaMetrics.outerLeading,
            y: 0,
            width: AgendaMetrics.gutterWidth,
            height: AgendaMetrics.gutterHeight
        )
        scrollView.addSubview(stickyGutterView)
        scrollView.drawsBackground = false
        scrollView.hasVerticalScroller = true
        scrollView.autohidesScrollers = true
        scrollView.scrollerStyle = .overlay
        scrollView.onLayout = { [weak self] in self?.layoutTable() }
        scrollView.onMouseMoved = { [weak self] point in self?.updateHover(windowPoint: point) }
        scrollView.onMouseExited = { [weak self] in self?.updateHover(windowPoint: nil) }
        scrollView.onWindowChanged = { [weak self] visible in
            if visible {
                self?.refreshLayoutIfNeeded()
                self?.performInitialScrollIfNeeded()
            } else {
                self?.resetForDisappearance()
            }
        }

        scrollView.contentView.postsBoundsChangedNotifications = true
        let timer = Timer(timeInterval: 30, repeats: true) { [weak self] _ in
            Task { @MainActor in
                self?.refreshLayoutIfNeeded()
            }
        }
        RunLoop.main.add(timer, forMode: .common)
        clockTimer = timer
        boundsObserver = NotificationCenter.default.addObserver(
            forName: NSView.boundsDidChangeNotification,
            object: scrollView.contentView,
            queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.scrollBoundsChanged()
            }
        }
    }

    func update(
        feedItems: [TrayModel.ScheduleFeedItem],
        selectedDate: Date,
        requestedScrollDate: Date?,
        scrollRequestToken: Int,
        feedRevision: Int,
        source: String,
        isExplainedElsewhere: Bool,
        onSelectEvent: ((TrayEvent) -> Void)?,
        onJoinCall: ((String, String) -> Void)?,
        onOpenUrl: ((String, String) -> Void)?,
        onRsvp: ((TrayEvent, String) -> Void)?,
        onDeleteEvent: ((TrayEvent) -> Void)?,
        onCompleteTask: ((TrayEvent, Bool) -> Void)?,
        onPopOut: ((TrayEvent) -> Void)?,
        onDayScrolledIntoView: ((Date) -> Void)?,
        onHoverDate: ((Date?) -> Void)?,
        onScrolledNearStart: ((Date) -> Void)?,
        onScrolledNearEnd: ((Date) -> Void)?
    ) {
        self.selectedDate = selectedDate
        self.requestedScrollDate = requestedScrollDate
        self.source = source
        self.isExplainedElsewhere = isExplainedElsewhere
        self.onSelectEvent = onSelectEvent
        self.onJoinCall = onJoinCall
        self.onOpenUrl = onOpenUrl
        self.onRsvp = onRsvp
        self.onDeleteEvent = onDeleteEvent
        self.onCompleteTask = onCompleteTask
        self.onPopOut = onPopOut
        self.onDayScrolledIntoView = onDayScrolledIntoView
        self.onHoverDate = onHoverDate
        self.onScrolledNearStart = onScrolledNearStart
        self.onScrolledNearEnd = onScrolledNearEnd

        let signature = feedSignature(feedItems, revision: feedRevision)
        if signature != seenFeedSignature {
            seenFeedSignature = signature
            self.feedRevision = feedRevision
            // A bounded view can receive a push whose events lie outside its range. Comparing
            // the visible rows keeps the table still instead of reloading at the same scroll
            // position on every background poll.
            if feedItems != rows {
                let hadRows = !rows.isEmpty
                rows = feedItems
                layoutNow = Date()
                recomputeHeights()
                stickyGutterRow = nil
                stickyGutterView.isHidden = true
                table.reloadData()
                syncTableFrame()
                if hadRows {
                    holdScrollSuppression(for: Self.scrollSuppressionDelay)
                    DispatchQueue.main.asyncAfter(deadline: .now() + Self.scrollSuppressionDelay) { [weak self] in
                        guard let self, let pending = pendingScrollDate else { return }
                        scroll(to: pending, animated: true)
                    }
                }
                if !rows.isEmpty, !initialScrollStarted {
                    performInitialScrollIfNeeded()
                }
            }
        }

        if let lastScrollToken, lastScrollToken != scrollRequestToken {
            needsScrollRequest = true
            applyScrollRequestIfNeeded()
        }
        lastScrollToken = scrollRequestToken
        if requestedScrollDate != nil, needsScrollRequest {
            applyScrollRequestIfNeeded()
        }
        if tableWidth > 0, !rows.isEmpty, !initialScrollStarted {
            performInitialScrollIfNeeded()
        }
        scrollBoundsChanged()
    }

    private func feedSignature(_ items: [TrayModel.ScheduleFeedItem], revision: Int) -> String {
        "\(revision)|\(items.count)|\(items.first?.id ?? "")|\(items.last?.id ?? "")"
    }

    private func recomputeHeights() {
        let width = max(1, tableWidth)
        rowLayouts = rows.map { item in
            if case let .day(group) = item {
                return AgendaTableLayout.dayLayout(group: group, tableWidth: width, now: layoutNow)
            }
            return nil
        }
        recomputeHeightsFromLayouts()
    }

    private func recomputeHeightsFromLayouts() {
        let width = max(1, tableWidth)
        contentHeights = rows.enumerated().map { row, item in
            if let layout = rowLayouts[row] {
                return layout.contentHeight
            }
            return AgendaTableLayout.contentHeight(for: item, tableWidth: width, now: layoutNow)
        }
        let count = rows.count
        rowHeights = contentHeights.enumerated().map { row, contentHeight in
            AgendaTableLayout.rowTopInset(row: row)
                + contentHeight
                + AgendaTableLayout.rowGap(row: row, count: count)
                + AgendaTableLayout.rowBottomInset(row: row, count: count)
        }
        totalHeight = rowHeights.reduce(0, +)
    }

    private func syncTableFrame() {
        guard let scrollView else { return }
        let width = max(1, scrollView.contentSize.width)
        if abs(width - tableWidth) > 0.5 {
            tableWidth = width
            recomputeHeights()
        }
        table.frame = NSRect(x: 0, y: 0, width: tableWidth, height: totalHeight)
        if let column = table.tableColumns.first {
            column.width = tableWidth
        }
    }

    private func layoutTable() {
        guard scrollView != nil else { return }
        let previousWidth = tableWidth
        let previousHeight = table.frame.height
        syncTableFrame()
        if abs(previousWidth - tableWidth) > 0.5 {
            table.reloadData()
            updateVisibleCells()
        }
        if abs(previousHeight - table.frame.height) > 0.5 {
            table.noteHeightOfRows(withIndexesChanged: IndexSet(integersIn: 0 ..< rows.count))
        }
        if !rows.isEmpty, !initialScrollStarted {
            performInitialScrollIfNeeded()
        }
        applyScrollRequestIfNeeded()
        scrollBoundsChanged()
    }

    private func applyScrollRequestIfNeeded() {
        guard needsScrollRequest, let date = requestedScrollDate, !rows.isEmpty,
              tableWidth > 0, table.frame.height > 0
        else { return }
        needsScrollRequest = false
        scroll(to: date, animated: true)
    }

    // MARK: - Table data

    func numberOfRows(in _: NSTableView) -> Int {
        rows.count
    }

    func tableView(_: NSTableView, heightOfRow row: Int) -> CGFloat {
        guard row >= 0, row < rowHeights.count else { return 0 }
        return rowHeights[row]
    }

    func tableView(_ tableView: NSTableView, viewFor _: NSTableColumn?, row: Int) -> NSView? {
        guard row >= 0, row < rows.count else { return nil }
        let identifier = NSUserInterfaceItemIdentifier("agendaRow")
        let cell = (tableView.makeView(withIdentifier: identifier, owner: self) as? AgendaRowCellView) ?? {
            let view = AgendaRowCellView()
            view.identifier = identifier
            return view
        }()
        cell.frame = NSRect(x: 0, y: 0, width: max(1, tableWidth), height: rowHeights[row])
        cell.onSelectEvent = { [weak self] event in self?.onSelectEvent?(event) }
        cell.onLocationClick = { [weak self] event in self?.handleLocation(event) }
        cell.onConferenceClick = { [weak self] event in self?.handleConference(event) }
        cell.onMenu = { [weak self] event in self?.menu(for: event) }
        cell.configure(
            item: rows[row],
            width: max(1, tableWidth),
            topInset: AgendaTableLayout.rowTopInset(row: row),
            dayLayout: rowLayouts[row]
        )
        cell.setGutterHidden(row == stickyGutterRow)
        return cell
    }

    func tableView(_: NSTableView, shouldSelectRow _: Int) -> Bool {
        false
    }

    // MARK: - Window appearance and scroll

    /// Rebuilds day layouts when the minute or day has moved. Cached layouts place the now
    /// rule and mark today, so they go stale if the popover reopens later or the sidebar stays
    /// open across lunch or midnight.
    private func refreshLayoutIfNeeded() {
        guard let scrollView, scrollView.window != nil else { return }
        let now = Date()
        guard !Calendar.current.isDate(layoutNow, equalTo: now, toGranularity: .minute) else { return }
        let oldLayouts = rowLayouts
        layoutNow = now
        guard !rows.isEmpty, tableWidth > 0 else { return }
        let oldHeights = contentHeights
        let oldOrigin = scrollView.contentView.bounds.origin
        let width = max(1, tableWidth)
        rowLayouts = rows.enumerated().map { row, item in
            guard case let .day(group) = item else { return nil }
            if let old = oldLayouts[row], old.nowRule == nil,
               !Calendar.current.isDate(group.date, inSameDayAs: now)
            {
                return old
            }
            return AgendaTableLayout.dayLayout(group: group, tableWidth: width, now: now)
        }
        recomputeHeightsFromLayouts()
        if oldHeights == contentHeights {
            let range = table.rows(in: table.visibleRect)
            if range.length > 0 {
                for row in range.location ..< min(range.location + range.length, rows.count) {
                    guard let cell = table.view(atColumn: 0, row: row, makeIfNecessary: false) as? AgendaRowCellView
                    else { continue }
                    cell.configure(
                        item: rows[row],
                        width: max(1, tableWidth),
                        topInset: AgendaTableLayout.rowTopInset(row: row),
                        dayLayout: rowLayouts[row]
                    )
                    cell.setGutterHidden(row == stickyGutterRow)
                }
            }
            hoveredRowIndex = nil
            hoveredEventID = nil
            hoveredButton = nil
            if let window = scrollView.window {
                updateHover(windowPoint: window.mouseLocationOutsideOfEventStream)
            }
            updateVisibleCells()
        } else {
            table.reloadData()
            syncTableFrame()
            let clip = scrollView.contentView
            let maxY = max(0, table.frame.height - clip.bounds.height)
            let y = min(max(0, oldOrigin.y), maxY)
            if abs(clip.bounds.origin.y - y) > 0.5 {
                clip.setBoundsOrigin(NSPoint(x: oldOrigin.x, y: y))
                scrollView.reflectScrolledClipView(clip)
            }
            updateVisibleCells()
        }
    }

    private func resetForDisappearance() {
        initialScrollStarted = false
        hasInitialScrolled = false
        isSuppressing = false
        suppressionToken &+= 1
        pendingScrollDate = nil
        topmostKey = ""
        hoverWorkItem?.cancel()
        hoverWorkItem = nil
        selectionWorkItem?.cancel()
        selectionWorkItem = nil
        clearHover()
        stickyGutterView.isHidden = true
        stickyGutterRow = nil
        hoveredDay = nil
        onHoverDate?(nil)
        wasFirstVisible = false
        wasLastVisible = false
    }

    private func performInitialScrollIfNeeded() {
        guard !initialScrollStarted, !rows.isEmpty, tableWidth > 0, table.frame.height > 0 else { return }
        initialScrollStarted = true
        refreshLayoutIfNeeded()
        scroll(to: selectedDate, animated: false)
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.scrollSuppressionDelay) { [weak self] in
            self?.hasInitialScrolled = true
        }
    }

    private func scrollBoundsChanged() {
        updateVisibleCells()
        if let window = scrollView?.window {
            updateHover(windowPoint: window.mouseLocationOutsideOfEventStream)
        }
        if hasInitialScrolled, !isSuppressing {
            updateTopmost()
        }
        updatePagingCallbacks()
    }

    private func updateVisibleCells() {
        guard let scrollView, !rows.isEmpty, table.frame.height > 0 else {
            stickyGutterView.isHidden = true
            stickyGutterRow = nil
            return
        }
        let visible = table.visibleRect
        let range = table.rows(in: visible)
        guard range.length > 0 else {
            stickyGutterView.isHidden = true
            stickyGutterRow = nil
            return
        }

        // The pinned gutter is one overlay view, not a frame update on every visible cell.
        // Moving a cell's subview during scrolling invalidates its whole row layer, so the
        // overlay keeps the row layers cached.
        let anchorY = visible.minY + 1
        let candidateRow = table.row(at: NSPoint(x: AgendaMetrics.outerLeading + 4, y: anchorY))
        var overlayRow: Int?
        var topScreenY: CGFloat = 0
        if candidateRow >= 0, candidateRow < rows.count, rowLayouts[candidateRow] != nil {
            let rowRect = table.rect(ofRow: candidateRow)
            let topInset = AgendaTableLayout.rowTopInset(row: candidateRow)
            let blockTop = rowRect.minY + topInset
            let blockHeight = contentHeights[candidateRow]
            let blockBottom = blockTop + blockHeight
            let blockScreenTop = blockTop - visible.minY
            let blockScreenBottom = blockBottom - visible.minY
            if blockScreenTop < AgendaMetrics.stickyInset, blockScreenBottom > 0 {
                overlayRow = candidateRow
                topScreenY = min(
                    AgendaMetrics.stickyInset + AgendaMetrics.gutterTopInset,
                    blockScreenBottom - AgendaMetrics.gutterHeight + AgendaMetrics.gutterTopInset
                )
            }
        }

        if overlayRow != stickyGutterRow {
            stickyGutterRow = overlayRow
            for row in range.location ..< min(range.location + range.length, rows.count) {
                guard let cell = table.view(atColumn: 0, row: row, makeIfNecessary: false) as? AgendaRowCellView
                else { continue }
                cell.setGutterHidden(row == overlayRow)
                if row != overlayRow {
                    cell.resetGutterFrame()
                }
            }
            if let overlayRow, case let .day(group) = rows[overlayRow] {
                stickyGutterView.configure(group: group)
            }
        }
        if overlayRow != nil {
            stickyGutterView.isHidden = false
            let scrollHeight = scrollView.bounds.height
            let y = scrollView.isFlipped ? topScreenY : scrollHeight - topScreenY - AgendaMetrics.gutterHeight
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            stickyGutterView.frame = NSRect(
                x: AgendaMetrics.outerLeading,
                y: y,
                width: AgendaMetrics.gutterWidth,
                height: AgendaMetrics.gutterHeight
            )
            CATransaction.commit()
        } else {
            stickyGutterView.isHidden = true
        }
    }

    private func updateTopmost() {
        guard !rows.isEmpty else { return }
        let anchorY = table.visibleRect.minY + AgendaMetrics.nowAnchorOffset
        let row = table.row(at: NSPoint(x: AgendaMetrics.outerLeading + 4, y: anchorY))
        guard row >= 0, row < rows.count, case let .day(group) = rows[row] else { return }
        let rowRect = table.rect(ofRow: row)
        let contentTop = rowRect.minY + AgendaTableLayout.rowTopInset(row: row)
        let offset = anchorY - contentTop
        guard offset >= 0, offset < contentHeights[row] else { return }
        let candidate = group.id
        guard candidate != topmostKey else { return }
        topmostKey = candidate
        pendingScrollDate = nil
        reportSelection(group.date)
    }

    private func reportSelection(_ date: Date) {
        guard let onDayScrolledIntoView else { return }
        let now = ProcessInfo.processInfo.systemUptime
        let elapsed = now - lastSelectionUpdate
        if elapsed >= Self.selectionUpdateInterval {
            selectionWorkItem?.cancel()
            selectionWorkItem = nil
            lastSelectionUpdate = now
            pendingSelectionDate = nil
            onDayScrolledIntoView(date)
            return
        }
        pendingSelectionDate = date
        guard selectionWorkItem == nil else { return }
        let delay = Self.selectionUpdateInterval - elapsed
        let work = DispatchWorkItem { [weak self] in
            guard let self else { return }
            selectionWorkItem = nil
            lastSelectionUpdate = ProcessInfo.processInfo.systemUptime
            guard let pending = pendingSelectionDate else { return }
            pendingSelectionDate = nil
            self.onDayScrolledIntoView?(pending)
        }
        selectionWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    }

    private func updatePagingCallbacks() {
        guard hasInitialScrolled, !rows.isEmpty else { return }
        let visible = table.visibleRect
        let range = table.rows(in: visible)
        guard range.length > 0 else { return }
        let firstVisible = range.location <= 0
        let lastVisible = range.location + range.length >= rows.count
        if firstVisible, !wasFirstVisible, let first = rows.first, rows.count > 1 {
            onScrolledNearStart?(first.date)
        }
        if lastVisible, !wasLastVisible, let last = rows.last {
            onScrolledNearEnd?(last.date)
        }
        wasFirstVisible = firstVisible
        wasLastVisible = lastVisible
    }

    // MARK: - Hover

    private func updateHover(windowPoint: NSPoint?) {
        guard let scrollView, let windowPoint, let window = scrollView.window,
              window.occlusionState.contains(.visible)
        else {
            clearHover()
            reportHover(nil)
            return
        }
        let pointInTable = table.convert(windowPoint, from: nil)
        guard table.visibleRect.contains(pointInTable) else {
            clearHover()
            reportHover(nil)
            return
        }
        let row = table.row(at: pointInTable)
        guard row >= 0, row < rows.count,
              let cell = table.view(atColumn: 0, row: row, makeIfNecessary: false) as? AgendaRowCellView
        else {
            clearHover()
            reportHover(nil)
            return
        }
        let pointInCell = cell.convert(pointInTable, from: table)
        let hit = cell.hit(at: pointInCell)
        let dayDate: Date? = if case let .day(group) = rows[row],
                                pointInCell.y >= cell.contentOriginY,
                                pointInCell.y <= cell.contentOriginY + cell.rowContentHeight
        {
            group.date
        } else {
            nil
        }
        let eventID = hit?.card.event.id
        let button = hit?.button
        if hoveredRowIndex != row {
            if let old = hoveredRowIndex,
               let oldCell = table.view(atColumn: 0, row: old, makeIfNecessary: false) as? AgendaRowCellView
            {
                oldCell.clearHover()
            }
            hoveredRowIndex = row
        }
        if hoveredEventID != eventID || hoveredButton != button {
            hoveredEventID = eventID
            hoveredButton = button
            cell.setHover(eventID: eventID, button: button)
        }
        reportHover(dayDate)
    }

    private func clearHover() {
        if let row = hoveredRowIndex,
           let cell = table.view(atColumn: 0, row: row, makeIfNecessary: false) as? AgendaRowCellView
        {
            cell.clearHover()
        }
        hoveredRowIndex = nil
        hoveredEventID = nil
        hoveredButton = nil
    }

    private func reportHover(_ date: Date?) {
        if hoveredDay == date {
            return
        }
        hoveredDay = date
        hoverWorkItem?.cancel()
        hoverWorkItem = nil
        guard onHoverDate != nil else { return }
        let work = DispatchWorkItem { [weak self] in
            self?.hoverWorkItem = nil
            self?.onHoverDate?(date)
        }
        hoverWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.hoverDelay, execute: work)
    }

    // MARK: - Programmatic scrolling

    private func targetItemId(for targetDate: Date) -> String? {
        let calendar = Calendar.current
        let targetStart = calendar.startOfDay(for: targetDate)
        let targetKey = Self.keyFormatter.string(from: targetDate)
        if rows.contains(where: { $0.id == targetKey }) {
            return targetKey
        }
        for item in rows {
            if case let .emptyPeriod(id, _, gapStart) = item {
                let parts = id.components(separatedBy: "_")
                if parts.count == 3, let end = Self.keyFormatter.date(from: parts[2]) {
                    let gapEndStart = calendar.startOfDay(for: end)
                    let gapStartOfDay = calendar.startOfDay(for: gapStart)
                    if targetStart >= gapStartOfDay, targetStart <= gapEndStart {
                        return id
                    }
                }
            }
        }
        if let upcoming = rows.first(where: { calendar.startOfDay(for: $0.date) >= targetStart }) {
            return upcoming.id
        }
        return rows.last?.id
    }

    private func scroll(to date: Date, animated: Bool) {
        refreshLayoutIfNeeded()
        guard let scrollView, let targetId = targetItemId(for: date),
              let row = rows.firstIndex(where: { $0.id == targetId })
        else { return }
        if rows.contains(where: { Calendar.current.isDate($0.date, equalTo: date, toGranularity: .month) }) {
            pendingScrollDate = nil
        } else {
            pendingScrollDate = date
        }
        let calendar = Calendar.current
        let isToday = calendar.isDateInToday(date)
        let hasTodayRow = isToday && targetId == Self.keyFormatter.string(from: date)
        let isAnimated = animated && !isToday
        let displayDate = Self.keyFormatter.string(from: date)
        AppLog.info(
            "Agenda",
            "Scroll requested: source=\(source) date=\(displayDate) target=\(targetId) "
                + "animated=\(isAnimated) today=\(isToday) todayRow=\(hasTodayRow) "
                + "pending=\(pendingScrollDate != nil)"
        )
        holdScrollSuppression(for: (isAnimated ? Self.scrollAnimationDuration : 0) + Self.scrollSuppressionDelay)

        let clipView = scrollView.contentView
        let rowRect = table.rect(ofRow: row)
        let contentTop = rowRect.minY + AgendaTableLayout.rowTopInset(row: row)
        var targetY = contentTop
        if hasTodayRow, let nowRule = rowLayouts[row]?.nowRule {
            targetY = contentTop + nowRule.frame.midY - clipView.bounds.height / 2
        }
        let maxY = max(0, table.frame.height - clipView.bounds.height)
        targetY = min(max(0, targetY), maxY)

        if isAnimated {
            NSAnimationContext.runAnimationGroup { context in
                context.duration = Self.scrollAnimationDuration
                context.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
                clipView.animator().setBoundsOrigin(NSPoint(x: 0, y: targetY))
            }
        } else {
            clipView.setBoundsOrigin(NSPoint(x: 0, y: targetY))
            scrollView.reflectScrolledClipView(clipView)
        }
        // Record where the jump landed so the next scroll tick does not read the fallback
        // scroll as a user move and clear a pending jump to an unloaded month.
        let landedAnchor = table.row(at: NSPoint(
            x: AgendaMetrics.outerLeading + 4,
            y: targetY + AgendaMetrics.nowAnchorOffset
        ))
        if landedAnchor >= 0, landedAnchor < rows.count,
           case let .day(group) = rows[landedAnchor]
        {
            topmostKey = group.id
        }

        let landedDelay = isAnimated ? Self.scrollAnimationDuration : 0
        DispatchQueue.main.asyncAfter(deadline: .now() + landedDelay) { [weak self] in
            guard let self else { return }
            let minY = table.rect(ofRow: row).minY
                + AgendaTableLayout.rowTopInset(row: row)
                - clipView.bounds.origin.y
            AppLog.info(
                "Agenda",
                "Scroll landed: source=\(source) target=\(targetId) "
                    + "today=\(isToday) todayRow=\(hasTodayRow) "
                    + "minY=\(String(format: "%.1f", minY)) topmost=\(topmostKey)"
            )
        }
    }

    @discardableResult
    private func holdScrollSuppression(for duration: TimeInterval) -> Int {
        suppressionToken &+= 1
        let token = suppressionToken
        isSuppressing = true
        DispatchQueue.main.asyncAfter(deadline: .now() + duration) { [weak self] in
            guard let self, token == suppressionToken else { return }
            isSuppressing = false
        }
        return token
    }

    // MARK: - Card actions and menus

    private func handleLocation(_ event: TrayEvent) {
        guard let url = event.locationMapsUrl else { return }
        if let onOpenUrl {
            onOpenUrl(url.absoluteString, event.accountId)
        } else {
            NSWorkspace.shared.open(url)
        }
    }

    private func handleConference(_ event: TrayEvent) {
        guard let url = event.conferenceUrl, !url.isEmpty else { return }
        if let onJoinCall {
            onJoinCall(url, event.accountId)
        } else if let parsed = URL(string: url) {
            NSWorkspace.shared.open(parsed)
        }
    }

    private func addMenu(
        _ menu: NSMenu,
        title: String,
        symbol: String,
        action: @escaping () -> Void
    ) {
        let item = NSMenuItem(
            title: title,
            action: #selector(menuAction(_:)),
            keyEquivalent: ""
        )
        item.image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)
        item.target = self
        item.representedObject = AgendaMenuClosure(action)
        menu.addItem(item)
    }

    /// Mirrors the SwiftUI context menu. **Edit in New Window** and **Copy Event Link** are
    /// withheld from tasks: a task carries the `ttb_` id the grid chip uses, and Google answers
    /// it with an HTTP 500 rather than an editor. The same measured limit applies to the link.
    func menu(for event: TrayEvent) -> NSMenu {
        let menu = NSMenu()
        menu.autoenablesItems = false
        addMenu(menu, title: "Open in Magical", symbol: "arrow.up.forward.app") { [weak self] in
            self?.onSelectEvent?(event)
        }
        if !event.isTask, let onPopOut {
            addMenu(menu, title: "Edit in New Window", symbol: "square.and.pencil") {
                onPopOut(event)
            }
        }
        if event.isTask, let onCompleteTask {
            addMenu(
                menu,
                title: event.isCompleted ? "Mark Incomplete" : "Mark Complete",
                symbol: event.isCompleted ? "arrow.uturn.backward.circle" : "checkmark.circle"
            ) {
                onCompleteTask(event, !event.isCompleted)
            }
        }
        if let conferenceUrl = event.conferenceUrl, let onJoinCall {
            addMenu(menu, title: "Join Meeting", symbol: "video") {
                onJoinCall(conferenceUrl, event.accountId)
            }
        }
        if let mapsUrl = event.locationMapsUrl {
            addMenu(menu, title: "Open in Google Maps", symbol: "mappin.and.ellipse") { [weak self] in
                if let onOpenUrl = self?.onOpenUrl {
                    onOpenUrl(mapsUrl.absoluteString, event.accountId)
                } else {
                    NSWorkspace.shared.open(mapsUrl)
                }
            }
        }
        if !event.isTask, let webUrl = event.webUrl, !webUrl.isEmpty {
            addMenu(menu, title: "Copy Event Link", symbol: "doc.on.doc") {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(webUrl, forType: .string)
            }
        }
        if event.isInvitation, let onRsvp {
            menu.addItem(.separator())
            let rsvpRoot = NSMenuItem(title: "RSVP", action: nil, keyEquivalent: "")
            rsvpRoot.image = NSImage(systemSymbolName: "envelope", accessibilityDescription: nil)
            let submenu = NSMenu()
            let answers: [(String, String, Bool)] = [
                (String(localized: "Yes"), RsvpReply.yes, event.myResponseStatus == 3),
                (String(localized: "Maybe"), RsvpReply.maybe, event.isTentative),
                (String(localized: "No"), RsvpReply.no, event.myResponseStatus == 1),
            ]
            for (title, reply, isAnswer) in answers {
                let item = NSMenuItem(
                    title: title,
                    action: #selector(menuAction(_:)),
                    keyEquivalent: ""
                )
                item.target = self
                item.state = isAnswer ? .on : .off
                item.representedObject = AgendaMenuClosure {
                    onRsvp(event, reply)
                }
                submenu.addItem(item)
            }
            rsvpRoot.submenu = submenu
            menu.addItem(rsvpRoot)
        }
        if let onDeleteEvent {
            menu.addItem(.separator())
            let item = NSMenuItem(
                title: event.isTask ? "Delete Task" : "Delete Event",
                action: #selector(menuAction(_:)),
                keyEquivalent: ""
            )
            item.image = NSImage(systemSymbolName: "trash", accessibilityDescription: nil)
            item.target = self
            item.representedObject = AgendaMenuClosure {
                Self.confirmAndDelete(event: event, onDelete: onDeleteEvent)
            }
            menu.addItem(item)
        }
        return menu
    }

    @objc private func menuAction(_ sender: NSMenuItem) {
        (sender.representedObject as? AgendaMenuClosure)?.run()
    }

    private static func confirmAndDelete(event: TrayEvent, onDelete: @escaping (TrayEvent) -> Void) {
        let alert = NSAlert()
        alert.messageText = String(localized: "Delete “\(event.summary)”?")
        alert.informativeText = event.isTask
            ? String(localized: "Are you sure you want to delete this task from Google Tasks?")
            : String(localized: "Are you sure you want to delete this event from Google Calendar?")
        alert.alertStyle = .warning
        let deleteBtn = alert.addButton(withTitle: String(localized: "Delete"))
        deleteBtn.hasDestructiveAction = true
        alert.addButton(withTitle: String(localized: "Cancel"))
        NSApp.activate(ignoringOtherApps: true)
        if alert.runModal() == .alertFirstButtonReturn {
            onDelete(event)
        }
    }
}
