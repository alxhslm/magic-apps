import Foundation
import SwiftUI

/// Groups concurrent and sequential timed calendar events.
///
/// An event that overlaps with another during the day forms a cluster. When two events
/// overlap, they are displayed side by side using compact tiles; when starting at different
/// times, the later event is vertically offset downwards proportional to its start time difference.
public struct TimedEventCluster: Identifiable, Equatable {
    /// The first event's `TrayEvent.id`, so two accounts' copies of a meeting never share a row
    /// id in a `ForEach`.
    public let id: String
    public let events: [TrayEvent]

    public init(id: String, events: [TrayEvent]) {
        self.id = id
        self.events = events
    }

    public var isConcurrent: Bool {
        events.count > 1
    }

    public var startTime: Date {
        events.first?.startTime ?? Date()
    }

    public var endTime: Date {
        events.map(\.endTime).max() ?? (events.first?.endTime ?? Date())
    }

    /// Vertical top offset in points for the event at the given index within the cluster.
    ///
    /// The offset is proportional to the start-time difference relative to the cluster's
    /// first event (0.75pt per minute difference), capped at 36pt so the tile remains
    /// comfortably within the cluster's visual group.
    public func topOffset(for index: Int) -> CGFloat {
        guard index > 0, index < events.count else { return 0 }
        return concurrentEventTopOffset(
            start: events[index].startTime,
            clusterStart: events[0].startTime
        )
    }

    /// Groups timed events into clusters of overlapping meetings.
    ///
    /// Works across different accounts and within the same calendar alike. Any timed event
    /// starting before the running cluster's maximum end time joins the cluster.
    public static func cluster(timedEvents: [TrayEvent]) -> [TimedEventCluster] {
        clusterTimedEvents(timedEvents, start: { $0.startTime }, end: { $0.endTime })
            .map { TimedEventCluster(id: $0[0].id, events: $0) }
    }
}

/// Renders a cluster of timed events: side by side with start-time offset for concurrent pairs,
/// or standard full-width event cards otherwise.
public struct ClusterEventRowView: View {
    public let cluster: TimedEventCluster
    public let onSelectEvent: (TrayEvent) -> Void
    public let onJoinCall: ((String, String) -> Void)?
    public let onOpenUrl: ((String, String) -> Void)?
    public let onRsvp: ((TrayEvent, String) -> Void)?
    public let onDeleteEvent: ((TrayEvent) -> Void)?
    public let onCompleteTask: ((TrayEvent, Bool) -> Void)?
    public let onPopOut: ((TrayEvent) -> Void)?

    public init(
        cluster: TimedEventCluster,
        onSelectEvent: @escaping (TrayEvent) -> Void,
        onJoinCall: ((String, String) -> Void)? = nil,
        onOpenUrl: ((String, String) -> Void)? = nil,
        onRsvp: ((TrayEvent, String) -> Void)? = nil,
        onDeleteEvent: ((TrayEvent) -> Void)? = nil,
        onCompleteTask: ((TrayEvent, Bool) -> Void)? = nil,
        onPopOut: ((TrayEvent) -> Void)? = nil
    ) {
        self.cluster = cluster
        self.onSelectEvent = onSelectEvent
        self.onJoinCall = onJoinCall
        self.onOpenUrl = onOpenUrl
        self.onRsvp = onRsvp
        self.onDeleteEvent = onDeleteEvent
        self.onCompleteTask = onCompleteTask
        self.onPopOut = onPopOut
    }

    public var body: some View {
        if cluster.events.count == 2 {
            HStack(alignment: .top, spacing: 6) {
                EventCardView(
                    event: cluster.events[0],
                    onSelect: { onSelectEvent(cluster.events[0]) },
                    onJoinCall: onJoinCall,
                    onOpenUrl: onOpenUrl,
                    onRsvp: { status in onRsvp?(cluster.events[0], status) },
                    onDelete: onDeleteEvent,
                    onComplete: onCompleteTask,
                    onPopOut: onPopOut,
                    style: .compact
                )
                .padding(.top, cluster.topOffset(for: 0))

                EventCardView(
                    event: cluster.events[1],
                    onSelect: { onSelectEvent(cluster.events[1]) },
                    onJoinCall: onJoinCall,
                    onOpenUrl: onOpenUrl,
                    onRsvp: { status in onRsvp?(cluster.events[1], status) },
                    onDelete: onDeleteEvent,
                    onComplete: onCompleteTask,
                    onPopOut: onPopOut,
                    style: .compact
                )
                .padding(.top, cluster.topOffset(for: 1))
            }
        } else {
            VStack(spacing: 6) {
                ForEach(cluster.events) { event in
                    EventCardView(
                        event: event,
                        onSelect: { onSelectEvent(event) },
                        onJoinCall: onJoinCall,
                        onOpenUrl: onOpenUrl,
                        onRsvp: { status in onRsvp?(event, status) },
                        onDelete: onDeleteEvent,
                        onComplete: onCompleteTask,
                        onPopOut: onPopOut
                    )
                }
            }
        }
    }
}
