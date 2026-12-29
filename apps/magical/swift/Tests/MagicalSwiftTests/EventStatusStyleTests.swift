@testable import MagicalSwift
import SwiftUI
import Testing

struct EventStatusStyleTests {
    @Test func mapsGoogleResponseCodesToTheDrawnStates() {
        #expect(EventResponseState(myResponseStatus: 0) == .needsReply)
        #expect(EventResponseState(myResponseStatus: 1) == .declined)
        #expect(EventResponseState(myResponseStatus: 2) == .tentative)
        #expect(EventResponseState(myResponseStatus: 3) == .accepted)
        #expect(EventResponseState(myResponseStatus: -1) == .accepted)
    }

    @Test func eachStateDrawsADistinctSurface() {
        func style(_ state: EventResponseState) -> EventStatusStyle {
            EventStatusStyle(state: state, calendarColor: .blue, borderWidth: 1, stripeSpacing: 5)
        }

        let accepted = style(.accepted)
        let tentative = style(.tentative)
        let needsReply = style(.needsReply)
        let declined = style(.declined)

        #expect(accepted.fill != tentative.fill)
        #expect(accepted.fill != needsReply.fill)
        #expect(tentative.fill != needsReply.fill)
        #expect(accepted.fill != declined.fill)
        #expect(accepted.border != needsReply.border)
        #expect(accepted.border != declined.border)
        #expect(needsReply.borderStyle.dash != accepted.borderStyle.dash)
    }

    @Test func cachedEventWithoutStatusReadsAsAccepted() {
        let event = CachedEvent(
            eventId: "e1",
            accountId: "a1",
            calendarIds: ["work"],
            title: "Design review",
            start: 0,
            end: 1
        )

        #expect(event.responseState == .accepted)
    }

    @Test func cachedEventResponseStatusSurvivesSnapshotRoundTrip() throws {
        let event = CachedEvent(
            eventId: "e1",
            accountId: "a1",
            calendarIds: ["work"],
            title: "Design review",
            start: 0,
            end: 1,
            myResponseStatus: 1
        )

        let data = try JSONEncoder().encode(event)
        let decoded = try JSONDecoder().decode(CachedEvent.self, from: data)

        #expect(decoded.myResponseStatus == 1)
        #expect(decoded.responseState == .declined)
    }
}
