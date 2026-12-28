@testable import MagicalSwift
import Testing

struct EventStatusStyleTests {
    @Test func mapsGoogleResponseCodesToTheThreeDrawnStates() {
        #expect(EventResponseState(myResponseStatus: 0) == .needsReply)
        #expect(EventResponseState(myResponseStatus: 2) == .tentative)
        #expect(EventResponseState(myResponseStatus: 3) == .accepted)
        #expect(EventResponseState(myResponseStatus: -1) == .accepted)
        #expect(EventResponseState(myResponseStatus: 1) == .accepted)
    }
}
