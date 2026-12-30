import AppRPC
import SwiftUI

public struct ScheduleAgendaView: View {
    public let feedItems: [TrayModel.ScheduleFeedItem]
    public let selectedDate: Date
    public let requestedScrollDate: Date?
    /// Changes on every scroll request, so asking for the same date twice still scrolls.
    public let scrollRequestToken: Int
    /// Bumped by the model when the feed content changes; compared by `Equatable` to skip
    /// rebuilding rows for selection-only updates.
    public let feedRevision: Int
    /// Which surface owns this agenda (`Tray` or `Sidebar`), so its log lines can be told apart.
    public let source: String
    public let onSelectEvent: (TrayEvent) -> Void
    public let onJoinCall: (String, String) -> Void
    public let onOpenUrl: ((String, String) -> Void)?
    public let onRsvp: (TrayEvent, String) -> Void
    public let onDeleteEvent: ((TrayEvent) -> Void)?
    public let onCompleteTask: ((TrayEvent, Bool) -> Void)?
    public let onPopOut: ((TrayEvent) -> Void)?
    public let onDayScrolledIntoView: ((Date) -> Void)?
    public let onHoverDate: ((Date?) -> Void)?
    public let onScrolledNearStart: ((Date) -> Void)?
    public let onScrolledNearEnd: ((Date) -> Void)?

    /// Whether a banner above is already explaining why the agenda is empty.
    ///
    /// "No events scheduled" is a claim about the calendar, and it must not be made when
    /// the calendar cannot be read: offline with nothing cached, a clear day and a dead
    /// network look identical from here, and only one of them means the user is free.
    /// Magimail withholds "All caught up" on the same condition, and for the same reason.
    public let isExplainedElsewhere: Bool

    /// Callback-shared scroll state. A reference holder stays live in escaping callbacks
    /// without invalidating the agenda's body on every day crossing the top edge.
    @StateObject private var scrollState = AgendaScrollState()
    /// Current frames of rows the lazy stack holds while a programmatic scroll runs,
    /// kept in a reference so measuring does not invalidate the view on every pass.
    @State private var visibleRows = ScrollRowFrames()
    /// Row frames are only needed to settle programmatic jumps. Measuring every visible
    /// row during ordinary scrolling adds work to every scroll frame.
    @State private var tracksRowFrames = false

    private static let keyFormatter: DateFormatter = {
        let df = DateFormatter()
        df.dateFormat = "yyyy-MM-dd"
        df.timeZone = .current
        return df
    }()

    /// Named coordinate space for scroll-position measurement.
    private let scrollSpace = "scheduleScroll"

    /// Scroll target for the red rule marking where the day has got to. Only one is ever on
    /// screen: the rule renders either between two of today's events or after the last of them,
    /// and those two cases are mutually exclusive.
    private static let nowAnchorId = "nowRule"

    /// Duration of the programmatic scroll animation.
    private static let scrollAnimationDuration: TimeInterval = 0.25

    /// How long to suppress scroll-tracking after a programmatic jump or feed item update,
    /// covering the animation and the layout pass that follows it.
    private static let scrollSuppressionDelay: TimeInterval = 0.3

    /// How long the pointer must rest over a day before the mini month follows it. Without
    /// this, days crossing under a stationary pointer during a scroll re-render the popover
    /// on every row.
    private static let hoverDelay: TimeInterval = 0.12

    /// Minimum gap between selection updates while scrolling. Fast scrolls cross several days
    /// per frame; the parent popover and mini month only need to follow about this often.
    private static let selectionUpdateInterval: TimeInterval = 0.12

    /// Time between passes while walking a lazy stack towards a row it has not realised yet.
    private static let scrollRetryDelay: TimeInterval = 0.03

    /// Upper bound on those passes. Each pass realises rows closer to the target, so a jump
    /// across several months normally settles in two or three.
    private static let maxScrollAttempts: Int = 12
    /// Animated corrections are slower, so they get fewer passes before settling for the last
    /// known position.
    private static let maxAnimatedScrollAttempts: Int = 4

    public init(
        feedItems: [TrayModel.ScheduleFeedItem],
        selectedDate: Date,
        requestedScrollDate: Date? = nil,
        scrollRequestToken: Int = 0,
        feedRevision: Int = 0,
        source: String = "Agenda",
        onSelectEvent: @escaping (TrayEvent) -> Void,
        onJoinCall: @escaping (String, String) -> Void,
        onOpenUrl: ((String, String) -> Void)? = nil,
        onRsvp: @escaping (TrayEvent, String) -> Void,
        onDeleteEvent: ((TrayEvent) -> Void)? = nil,
        onCompleteTask: ((TrayEvent, Bool) -> Void)? = nil,
        onPopOut: ((TrayEvent) -> Void)? = nil,
        onDayScrolledIntoView: ((Date) -> Void)? = nil,
        onHoverDate: ((Date?) -> Void)? = nil,
        onScrolledNearStart: ((Date) -> Void)? = nil,
        onScrolledNearEnd: ((Date) -> Void)? = nil,
        isExplainedElsewhere: Bool = false
    ) {
        self.feedItems = feedItems
        self.selectedDate = selectedDate
        self.requestedScrollDate = requestedScrollDate
        self.scrollRequestToken = scrollRequestToken
        self.feedRevision = feedRevision
        self.source = source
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
        self.isExplainedElsewhere = isExplainedElsewhere
    }

    public var body: some View {
        ScrollViewReader { proxy in
            ScrollView(.vertical, showsIndicators: true) {
                LazyVStack(alignment: .leading, spacing: 12) {
                    if feedItems.isEmpty {
                        if !isExplainedElsewhere {
                            VStack(spacing: 6) {
                                Image(systemName: "calendar")
                                    .font(.system(size: 24))
                                    .foregroundStyle(.tertiary)
                                Text("No events scheduled")
                                    .font(.system(size: 12))
                                    .foregroundStyle(.tertiary)
                            }
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 32)
                        }
                    } else {
                        ForEach(feedItems) { item in
                            feedItemRow(item)
                                .id(item.id)
                                .background {
                                    if tracksRowFrames {
                                        GeometryReader { geo in
                                            let frame = geo.frame(in: .named(scrollSpace))
                                            Color.clear.preference(
                                                key: RowFramePreferenceKey.self,
                                                value: [item.id: frame]
                                            )
                                        }
                                        .allowsHitTesting(false)
                                    }
                                }
                                .onAppear {
                                    guard scrollState.hasInitialScrolled else { return }
                                    if item.id == feedItems.last?.id {
                                        onScrolledNearEnd?(item.date)
                                    } else if item.id == feedItems.first?.id {
                                        onScrolledNearStart?(item.date)
                                    }
                                }
                        }
                    }
                }
                .padding(.vertical, 8)
                .padding(.leading, 2)
                // Room for the overlay scroller, which AppKit draws on top of the scroll view's
                // trailing edge rather than beside it. Without the gutter it sits over the right
                // edge of every card.
                .padding(.trailing, 12)
            }
            .coordinateSpace(name: scrollSpace)
            .onPreferenceChange(TopmostItemPreferenceKey.self) { candidate in
                updateTopmost(candidate)
            }
            .onPreferenceChange(RowFramePreferenceKey.self) { frames in
                visibleRows.frames = frames
            }
            // Programmatic scrolling requested by user (e.g. clicking a date or the month title)
            .onChange(of: scrollRequestToken) { _, _ in
                guard let newDate = requestedScrollDate else { return }
                scrollState.pendingScrollDate = newDate
                scroll(to: newDate, proxy: proxy, animated: true)
            }
            // Initial scroll to Today on appear
            .onAppear {
                performInitialScroll(proxy: proxy)
            }
            .onChange(of: feedItems) { _, _ in
                holdScrollSuppression(for: Self.scrollSuppressionDelay)
                DispatchQueue.main.asyncAfter(deadline: .now() + Self.scrollSuppressionDelay) {
                    // A step to a month whose events had not arrived landed wherever the feed
                    // happened to end. Now they are here, so try again; `pendingScrollDate` is
                    // cleared once the feed actually contains that month.
                    if let pending = scrollState.pendingScrollDate {
                        scroll(to: pending, proxy: proxy, animated: true)
                    }
                }
            }
            .onChange(of: feedItems.count) { _, count in
                if !scrollState.hasInitialScrolled, count > 0 {
                    performInitialScroll(proxy: proxy)
                }
            }
        }
        .onDisappear {
            // The popover keeps this view alive between openings. Drop the per-appearance
            // state so the next opening scrolls back to today instead of keeping the old
            // scroll position and treating itself as already initialised.
            scrollState.generation &+= 1
            scrollState.suppressionToken &+= 1
            scrollState.hasInitialScrolled = false
            scrollState.isSuppressing = false
            scrollState.pendingScrollDate = nil
            scrollState.topmostKey = ""
            visibleRows.frames.removeAll()
            tracksRowFrames = false
            scrollState.hoverWorkItem?.cancel()
            scrollState.hoverWorkItem = nil
            scrollState.selectionWorkItem?.cancel()
            scrollState.selectionWorkItem = nil
            onHoverDate?(nil)
        }
    }

    /// Feeds the pointer's day to the mini month after the pointer has rested on it.
    private func reportHover(_ date: Date?) {
        guard let onHoverDate else { return }
        let state = scrollState
        state.hoverWorkItem?.cancel()
        let work = DispatchWorkItem { onHoverDate(date) }
        state.hoverWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.hoverDelay, execute: work)
    }

    /// Records a new topmost row and feeds selection changes to the parent as the user scrolls.
    private func updateTopmost(_ candidate: String) {
        guard !candidate.isEmpty, candidate != scrollState.topmostKey else { return }
        scrollState.topmostKey = candidate
        if scrollState.isSuppressing {
            AppLog.info(
                "Agenda",
                "Topmost item: source=\(source) id=\(candidate) suppressed=true"
            )
            return
        }
        guard scrollState.hasInitialScrolled else { return }
        // A request that never landed would otherwise re-run on a poll minutes later and pull
        // the user away from what they had moved on to. Any real scroll retires it.
        scrollState.pendingScrollDate = nil
        guard let item = feedItems.first(where: { $0.id == candidate }) else { return }
        reportSelection(item.date)
    }

    /// Sends selection changes to the parent at a bounded rate, with a trailing update so the
    /// final day under the top edge always wins.
    private func reportSelection(_ date: Date) {
        guard let onDayScrolledIntoView else { return }
        let state = scrollState
        let now = ProcessInfo.processInfo.systemUptime
        let elapsed = now - state.lastSelectionUpdate
        if elapsed >= Self.selectionUpdateInterval {
            state.selectionWorkItem?.cancel()
            state.selectionWorkItem = nil
            state.lastSelectionUpdate = now
            state.pendingSelectionDate = nil
            onDayScrolledIntoView(date)
            return
        }
        state.pendingSelectionDate = date
        guard state.selectionWorkItem == nil else { return }
        let delay = Self.selectionUpdateInterval - elapsed
        let work = DispatchWorkItem {
            state.selectionWorkItem = nil
            state.lastSelectionUpdate = ProcessInfo.processInfo.systemUptime
            guard let pending = state.pendingSelectionDate else { return }
            state.pendingSelectionDate = nil
            onDayScrolledIntoView(pending)
        }
        state.selectionWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    }

    private func performInitialScroll(proxy: ScrollViewProxy) {
        guard !scrollState.hasInitialScrolled, !feedItems.isEmpty else { return }
        // Unanimated: the popover is arriving, and a list that scrolls itself as it appears
        // reads as the view still settling rather than as a deliberate move.
        //
        // The selected date, not today: month view now shows only the days in its grid, so
        // today can be outside the feed entirely and a scroll to it would land at an end.
        // The tray resets the selection to today as it is presented, so it still lands on now.
        scroll(to: selectedDate, proxy: proxy, animated: false)
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.scrollSuppressionDelay) {
            scrollState.hasInitialScrolled = true
        }
    }

    /// Scrolls the agenda to a date, and on today to the moment rather than to the date.
    ///
    /// The top of a day is wherever that day began, so at four in the afternoon it is eight
    /// hours of finished meetings; "today" is not what anyone means by it. Landing on the now
    /// rule puts what has just finished above and what is next below.
    ///
    /// Two passes rather than one. `ScrollViewProxy` can only reach a view the `LazyVStack` has
    /// realised, and today's block may not be until the first pass has put it on screen; the
    /// second runs on the next turn of the run loop, by which time it is there.
    ///
    /// Neither pass animates. Two animated moves read as the agenda scrolling to the top of the
    /// day and then correcting itself downwards, which is what it is doing and precisely what
    /// the user should not have to watch. Unanimated, SwiftUI draws the run loop turn once, so
    /// the intermediate position is never on screen. A jump to any other date is one pass and
    /// keeps its animation.
    private func scroll(to date: Date, proxy: ScrollViewProxy, animated: Bool) {
        guard let targetId = targetItemId(for: date) else { return }
        // Landed: the feed has a row for this month, so a later arrival has nothing to correct.
        if feedItems.contains(where: {
            Calendar.current.isDate($0.date, equalTo: date, toGranularity: .month)
        }) {
            scrollState.pendingScrollDate = nil
        }
        let isToday = Calendar.current.isDateInToday(date)
        let isAnimated = animated && !isToday
        let hasTodayRow = isToday && targetId == Self.keyFormatter.string(from: date)

        AppLog.info(
            "Agenda",
            "Scroll requested: source=\(source) date=\(Self.keyFormatter.string(from: date)) "
                + "target=\(targetId) animated=\(isAnimated) today=\(isToday) "
                + "todayRow=\(hasTodayRow) pending=\(scrollState.pendingScrollDate != nil)"
        )

        let state = scrollState
        state.generation &+= 1
        let generation = state.generation
        let firstDelay = isAnimated ? Self.scrollAnimationDuration : 0
        tracksRowFrames = true
        holdScrollSuppression(for: firstDelay + Self.scrollSuppressionDelay, state: state)

        move(animated: isAnimated) { proxy.scrollTo(targetId, anchor: .top) }

        scheduleScrollCheck(
            targetId: targetId,
            isAnimated: isAnimated,
            isToday: isToday,
            hasTodayRow: hasTodayRow,
            proxy: proxy,
            state: state,
            generation: generation,
            attempt: 0,
            delay: firstDelay
        )
    }

    /// Checks whether the target row exists after a scroll pass and walks towards it when a
    /// lazy jump landed on estimated heights instead of the row itself.
    private func scheduleScrollCheck(
        targetId: String,
        isAnimated: Bool,
        isToday: Bool,
        hasTodayRow: Bool,
        proxy: ScrollViewProxy,
        state: AgendaScrollState,
        generation: Int,
        attempt: Int,
        delay: TimeInterval
    ) {
        let check = {
            guard generation == state.generation else { return }
            let targetMinY = visibleRows.frames[targetId]?.minY
            // A row can stay in the lazy hierarchy after it has scrolled off screen, so
            // presence alone is not enough. It is settled when its top sits at the top of
            // the viewport, or when a clamped end row cannot get there.
            let isTargetSettled = targetMinY.map { $0 >= -8 && $0 <= 40 } ?? false
            let maxAttempts = isAnimated ? Self.maxAnimatedScrollAttempts : Self.maxScrollAttempts
            if attempt < maxAttempts, !isTargetSettled {
                AppLog.info(
                    "Agenda",
                    "Scroll retry: source=\(source) target=\(targetId) "
                        + "attempt=\(attempt + 1) "
                        + "minY=\(targetMinY.map { String(format: "%.1f", $0) } ?? "nil") "
                        + "rows=\(visibleRows.frames.count)"
                )
                let retryDelay = isAnimated ? Self.scrollAnimationDuration : Self.scrollRetryDelay
                holdScrollSuppression(for: retryDelay + Self.scrollSuppressionDelay, state: state)
                // Keep an animated jump animated so a lazy correction reads as part of the
                // same movement rather than a snap after it.
                move(animated: isAnimated) { proxy.scrollTo(targetId, anchor: .top) }
                scheduleScrollCheck(
                    targetId: targetId,
                    isAnimated: isAnimated,
                    isToday: isToday,
                    hasTodayRow: hasTodayRow,
                    proxy: proxy,
                    state: state,
                    generation: generation,
                    attempt: attempt + 1,
                    delay: retryDelay
                )
                return
            }
            AppLog.info(
                "Agenda",
                "Scroll landed: source=\(source) target=\(targetId) attempt=\(attempt) "
                    + "today=\(isToday) todayRow=\(hasTodayRow) minY="
                    + "\(targetMinY.map { String(format: "%.1f", $0) } ?? "nil") "
                    + "topmost=\(state.topmostKey)"
            )
            tracksRowFrames = false
            holdScrollSuppression(for: Self.scrollSuppressionDelay, state: state)
            if !isTargetSettled {
                // Only clamp the final pass when retries ran out without settling.
                move(animated: isAnimated) { proxy.scrollTo(targetId, anchor: .top) }
            }
            guard isToday, hasTodayRow else { return }
            DispatchQueue.main.async {
                guard generation == state.generation else { return }
                proxy.scrollTo(Self.nowAnchorId, anchor: .center)
            }
        }
        if delay <= 0 {
            DispatchQueue.main.async(execute: check)
        } else {
            DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: check)
        }
    }

    @discardableResult
    private func holdScrollSuppression(for duration: TimeInterval, state: AgendaScrollState? = nil) -> Int {
        let target = state ?? scrollState
        target.suppressionToken &+= 1
        let token = target.suppressionToken
        target.isSuppressing = true
        let state = target
        DispatchQueue.main.asyncAfter(deadline: .now() + duration) {
            guard token == state.suppressionToken else { return }
            state.isSuppressing = false
        }
        return token
    }

    private func move(animated: Bool, _ body: () -> Void) {
        if animated {
            withAnimation(.easeInOut(duration: Self.scrollAnimationDuration), body)
        } else {
            body()
        }
    }

    /// Finds the best feed item ID to scroll to for a given date.
    /// Handles exact day match, empty period gap, or nearest upcoming day.
    private func targetItemId(for targetDate: Date) -> String? {
        let calendar = Calendar.current
        let targetStart = calendar.startOfDay(for: targetDate)
        let targetKey = Self.keyFormatter.string(from: targetDate)

        // 1. Exact day match
        if feedItems.contains(where: { $0.id == targetKey }) {
            return targetKey
        }

        // 2. Empty period gap containing targetDate
        for item in feedItems {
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

        // 3. Nearest item on or after targetDate
        if let upcoming = feedItems.first(where: { calendar.startOfDay(for: $0.date) >= targetStart }) {
            return upcoming.id
        }

        // 4. Fallback to nearest item before targetDate (or last item)
        return feedItems.last?.id
    }

    @ViewBuilder
    private func feedItemRow(_ item: TrayModel.ScheduleFeedItem) -> some View {
        switch item {
        case let .day(group):
            daySection(group)
                .onHover { hovering in
                    // The grid highlights the day under the pointer, not only the day at
                    // the top of the feed.
                    reportHover(hovering ? group.date : nil)
                }
        case let .emptyPeriod(_, text, _):
            emptyPeriodSection(text: text)
        case let .monthHeader(_, title, _):
            monthHeaderSection(title: title)
        }
    }

    // MARK: - Day section

    private func daySection(_ group: TrayModel.DayScheduleGroup) -> some View {
        HStack(alignment: .top, spacing: 10) {
            // Left column: day abbreviation (WED) over the date number (9), pinned while the
            // day's cards scroll past it.
            Color.clear
                .frame(width: Self.gutterWidth)
                .overlay(alignment: .top) {
                    GeometryReader { geo in
                        let block = geo.frame(in: .named(scrollSpace))
                        let anchorY: CGFloat = 12
                        let isTopmost = block.minY <= anchorY && block.maxY > anchorY
                        ZStack(alignment: .top) {
                            Color.clear.preference(
                                key: TopmostItemPreferenceKey.self,
                                value: isTopmost ? group.id : ""
                            )
                            dayGutter(group)
                                .offset(y: stickyOffset(blockMinY: block.minY, blockHeight: block.height))
                        }
                    }
                    .allowsHitTesting(false)
                }

            // Right column: Stack of Apple HIG Event Cards and All-Day Banners
            VStack(spacing: 6) {
                let allDayEvents = group.events.filter(\.isAllDay)
                let timedEvents = group.events.filter { !$0.isAllDay }

                // Pinned all-day banners at the top of the day
                ForEach(allDayEvents) { event in
                    EventCardView(
                        event: event,
                        onSelect: { onSelectEvent(event) },
                        onJoinCall: onJoinCall,
                        onOpenUrl: onOpenUrl,
                        onDelete: onDeleteEvent,
                        onComplete: onCompleteTask,
                        onPopOut: onPopOut,
                        style: .allDay
                    )
                }

                let now = Date()
                let isToday = Calendar.current.isDateInToday(group.date)
                let eventClusters = TimedEventCluster.cluster(timedEvents: timedEvents)
                // Before the first timed cluster that has not started. All-day banners are
                // pinned above, so the now rule operates strictly among timed meetings.
                let nowClusterIndex = eventClusters.firstIndex { $0.startTime > now } ?? eventClusters.count

                ForEach(Array(eventClusters.enumerated()), id: \.element.id) { index, cluster in
                    if isToday, index == nowClusterIndex {
                        nowRule(now)
                    }
                    ClusterEventRowView(
                        cluster: cluster,
                        onSelectEvent: onSelectEvent,
                        onJoinCall: onJoinCall,
                        onOpenUrl: onOpenUrl,
                        onRsvp: onRsvp,
                        onDeleteEvent: onDeleteEvent,
                        onCompleteTask: onCompleteTask,
                        onPopOut: onPopOut
                    )
                }

                // The day is done; the rule sits under the last of it.
                if isToday, nowClusterIndex == eventClusters.count, !timedEvents.isEmpty || !allDayEvents.isEmpty {
                    nowRule(now)
                }
            }
            .frame(maxWidth: .infinity)
        }
    }

    // MARK: - Day gutter

    private static let gutterWidth: CGFloat = 32
    private static let gutterHeight: CGFloat = 38
    /// How far below the top of the scroll view the pinned gutter sits.
    private static let stickyInset: CGFloat = 2

    private func dayGutter(_ group: TrayModel.DayScheduleGroup) -> some View {
        VStack(alignment: .center, spacing: 1) {
            Text(group.dayLabel)
                .font(.system(size: 9.5, weight: .bold))
                .foregroundStyle(.secondary)
                .tracking(0.3)

            Text(group.dateNumber)
                .font(.system(size: 18, weight: .bold, design: .rounded).monospacedDigit())
                .foregroundStyle(.primary)
        }
        .frame(width: Self.gutterWidth, height: Self.gutterHeight, alignment: .top)
        .padding(.top, 4)
    }

    /// Holds the date against the top of the scroll view while any of that day's cards are still
    /// on screen, then lets it leave with the last of them.
    ///
    /// A day with eight meetings is taller than the popover, so a gutter fixed to the top of its
    /// block scrolls away and leaves the reader looking at cards belonging to a date they can no
    /// longer see.
    private func stickyOffset(blockMinY: CGFloat, blockHeight: CGFloat) -> CGFloat {
        let pinned = max(0, -blockMinY + Self.stickyInset)
        return min(pinned, max(0, blockHeight - Self.gutterHeight))
    }

    // MARK: - Now rule

    private static let nowFormatter = TimeDisplay.time

    /// Where the day has got to, drawn between what has finished and what has not started.
    ///
    /// Computed as the view renders rather than on a timer. The popover is `.transient`,
    /// so it is on screen for seconds at a time; a minute timer would redraw the whole
    /// agenda to move a line nobody is still looking at.
    private func nowRule(_ now: Date) -> some View {
        HStack(spacing: 6) {
            Circle()
                .fill(Color.red)
                .frame(width: 6, height: 6)

            Rectangle()
                .fill(Color.red)
                .frame(height: 1)

            Text(Self.nowFormatter.string(from: now))
                .font(.system(size: 9.5, weight: .semibold, design: .rounded).monospacedDigit())
                .foregroundStyle(Color.red)
        }
        .padding(.vertical, 1)
        .id(Self.nowAnchorId)
        .accessibilityLabel("Now, \(Self.nowFormatter.string(from: now))")
    }

    // MARK: - Empty period divider ("September 28 – October 4")

    private func emptyPeriodSection(text: String) -> some View {
        HStack(spacing: 8) {
            Rectangle()
                .fill(Color.primary.opacity(0.08))
                .frame(height: 1)
            Text(text)
                .font(.system(size: 10, weight: .medium, design: .rounded))
                .foregroundStyle(.tertiary)
                .lineLimit(1)
            Rectangle()
                .fill(Color.primary.opacity(0.08))
                .frame(height: 1)
        }
        .padding(.vertical, 4)
        .padding(.horizontal, 4)
    }

    // MARK: - Month boundary header ("October 2026")

    private func monthHeaderSection(title: String) -> some View {
        HStack(spacing: 8) {
            Text(title)
                .font(.system(size: 11.5, weight: .bold))
                .foregroundStyle(.secondary)
            Rectangle()
                .fill(Color.primary.opacity(0.12))
                .frame(height: 1)
        }
        .padding(.top, 8)
        .padding(.bottom, 2)
        .padding(.horizontal, 4)
    }
}

extension ScheduleAgendaView: Equatable {
    public static func == (lhs: ScheduleAgendaView, rhs: ScheduleAgendaView) -> Bool {
        lhs.feedRevision == rhs.feedRevision &&
            lhs.feedItems.count == rhs.feedItems.count &&
            lhs.selectedDate == rhs.selectedDate &&
            lhs.requestedScrollDate == rhs.requestedScrollDate &&
            lhs.scrollRequestToken == rhs.scrollRequestToken &&
            lhs.source == rhs.source &&
            lhs.isExplainedElsewhere == rhs.isExplainedElsewhere
    }
}

// MARK: - Preference key for topmost-item coordination

/// Reference holder for the current row frames in the scroll coordinate space. Keeping it
/// out of `@State` means scrolling does not invalidate the agenda on every layout pass.
private final class ScrollRowFrames {
    var frames: [String: CGRect] = [:]
}

/// State shared with escaping scroll callbacks. Reading and writing a reference stays live
/// without making the agenda body depend on it.
private final class AgendaScrollState: ObservableObject {
    var topmostKey: String = ""
    var hasInitialScrolled = false
    var pendingScrollDate: Date?
    var isSuppressing = false
    var generation: Int = 0
    var suppressionToken: Int = 0
    var hoverWorkItem: DispatchWorkItem?
    var lastSelectionUpdate: TimeInterval = 0
    var pendingSelectionDate: Date?
    var selectionWorkItem: DispatchWorkItem?
}

private struct RowFramePreferenceKey: PreferenceKey {
    static var defaultValue: [String: CGRect] = [:]
    static func reduce(value: inout [String: CGRect], nextValue: () -> [String: CGRect]) {
        value.merge(nextValue(), uniquingKeysWith: { _, new in new })
    }
}

private struct TopmostItemPreferenceKey: PreferenceKey {
    static var defaultValue: String = ""
    static func reduce(value: inout String, nextValue: () -> String) {
        let next = nextValue()
        if value.isEmpty, !next.isEmpty {
            value = next
        }
    }
}
