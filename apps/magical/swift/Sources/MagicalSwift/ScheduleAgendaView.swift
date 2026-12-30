import AppKit
import SwiftUI

/// The continuous agenda shared by the menu bar popover and the companion sidebar.
///
/// Rows are drawn by an AppKit `NSTableView` with native cells. SwiftUI's `LazyVStack` paid a
/// per-card view-graph and layout cost while scrolling, which the AppKit table avoids by reusing
/// a small pool of row views. The table still reports the same scroll, hover and selection
/// callbacks, so both hosts keep their existing models and scroll rules.
public struct ScheduleAgendaView: View {
    public let feedItems: [TrayModel.ScheduleFeedItem]
    public let selectedDate: Date
    public let requestedScrollDate: Date?
    /// Changes on every scroll request, so asking for the same date twice still scrolls.
    public let scrollRequestToken: Int
    /// Bumped by the model when the feed content changes, compared with the row identity so
    /// selection-only updates do not reload the table.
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
    public let isExplainedElsewhere: Bool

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
        if feedItems.isEmpty {
            if isExplainedElsewhere {
                Color.clear.frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                VStack(spacing: 6) {
                    Image(systemName: "calendar")
                        .font(.system(size: 24))
                        .foregroundStyle(.tertiary)
                    Text("No events scheduled")
                        .font(.system(size: 12))
                        .foregroundStyle(.tertiary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
                .padding(.top, 40)
            }
        } else {
            AgendaTableRepresentable(
                feedItems: feedItems,
                selectedDate: selectedDate,
                requestedScrollDate: requestedScrollDate,
                scrollRequestToken: scrollRequestToken,
                feedRevision: feedRevision,
                source: source,
                isExplainedElsewhere: isExplainedElsewhere,
                onSelectEvent: onSelectEvent,
                onJoinCall: onJoinCall,
                onOpenUrl: onOpenUrl,
                onRsvp: onRsvp,
                onDeleteEvent: onDeleteEvent,
                onCompleteTask: onCompleteTask,
                onPopOut: onPopOut,
                onDayScrolledIntoView: onDayScrolledIntoView,
                onHoverDate: onHoverDate,
                onScrolledNearStart: onScrolledNearStart,
                onScrolledNearEnd: onScrolledNearEnd
            )
        }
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

private struct AgendaTableRepresentable: NSViewRepresentable {
    let feedItems: [TrayModel.ScheduleFeedItem]
    let selectedDate: Date
    let requestedScrollDate: Date?
    let scrollRequestToken: Int
    let feedRevision: Int
    let source: String
    let isExplainedElsewhere: Bool
    let onSelectEvent: (TrayEvent) -> Void
    let onJoinCall: (String, String) -> Void
    let onOpenUrl: ((String, String) -> Void)?
    let onRsvp: (TrayEvent, String) -> Void
    let onDeleteEvent: ((TrayEvent) -> Void)?
    let onCompleteTask: ((TrayEvent, Bool) -> Void)?
    let onPopOut: ((TrayEvent) -> Void)?
    let onDayScrolledIntoView: ((Date) -> Void)?
    let onHoverDate: ((Date?) -> Void)?
    let onScrolledNearStart: ((Date) -> Void)?
    let onScrolledNearEnd: ((Date) -> Void)?

    func makeCoordinator() -> AgendaTableCoordinator {
        AgendaTableCoordinator()
    }

    func makeNSView(context: Context) -> AgendaScrollView {
        let scroll = AgendaScrollView()
        context.coordinator.attach(to: scroll)
        context.coordinator.update(
            feedItems: feedItems,
            selectedDate: selectedDate,
            requestedScrollDate: requestedScrollDate,
            scrollRequestToken: scrollRequestToken,
            feedRevision: feedRevision,
            source: source,
            isExplainedElsewhere: isExplainedElsewhere,
            onSelectEvent: onSelectEvent,
            onJoinCall: onJoinCall,
            onOpenUrl: onOpenUrl,
            onRsvp: onRsvp,
            onDeleteEvent: onDeleteEvent,
            onCompleteTask: onCompleteTask,
            onPopOut: onPopOut,
            onDayScrolledIntoView: onDayScrolledIntoView,
            onHoverDate: onHoverDate,
            onScrolledNearStart: onScrolledNearStart,
            onScrolledNearEnd: onScrolledNearEnd
        )
        return scroll
    }

    func updateNSView(_: AgendaScrollView, context: Context) {
        context.coordinator.update(
            feedItems: feedItems,
            selectedDate: selectedDate,
            requestedScrollDate: requestedScrollDate,
            scrollRequestToken: scrollRequestToken,
            feedRevision: feedRevision,
            source: source,
            isExplainedElsewhere: isExplainedElsewhere,
            onSelectEvent: onSelectEvent,
            onJoinCall: onJoinCall,
            onOpenUrl: onOpenUrl,
            onRsvp: onRsvp,
            onDeleteEvent: onDeleteEvent,
            onCompleteTask: onCompleteTask,
            onPopOut: onPopOut,
            onDayScrolledIntoView: onDayScrolledIntoView,
            onHoverDate: onHoverDate,
            onScrolledNearStart: onScrolledNearStart,
            onScrolledNearEnd: onScrolledNearEnd
        )
    }

    func sizeThatFits(_ proposal: ProposedViewSize, nsView _: AgendaScrollView, context _: Context) -> CGSize? {
        CGSize(width: proposal.width ?? 340, height: proposal.height ?? 400)
    }
}
