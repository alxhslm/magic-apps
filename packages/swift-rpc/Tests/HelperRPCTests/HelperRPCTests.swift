import Foundation
@testable import HelperRPC
import Testing

@Suite("HelperLog Tests")
struct HelperLogTests {
    @Test func formatsErrorLineCorrectly() {
        let line = HelperLog.formatRecord("E", "Notifications", "Failed to dispatch: boom")
        #expect(line == "E|Notifications|Failed to dispatch: boom\n")
    }

    @Test func formatsWarnLineCorrectly() {
        let line = HelperLog.formatRecord("W", "Notifications", "Permission denied")
        #expect(line == "W|Notifications|Permission denied\n")
    }

    @Test func formatsInfoLineCorrectly() {
        let line = HelperLog.formatRecord("I", "Settings", "Window shown")
        #expect(line == "I|Settings|Window shown\n")
    }

    @Test func flattensNewlinesIntoSpaces() {
        let multiline = "Line one\nLine two\r\nLine three"
        let line = HelperLog.formatRecord("E", "Test", multiline)
        #expect(line == "E|Test|Line one Line two Line three\n")
    }

    @Test func formatsWithEmptyCategory() {
        let line = HelperLog.formatRecord("E", "", "Something broke")
        #expect(line == "E||Something broke\n")
    }

    @Test func preservesPipeCharactersInMessage() {
        let line = HelperLog.formatRecord("I", "Sync", "status=ok | count=42 | duration=12ms")
        #expect(line == "I|Sync|status=ok | count=42 | duration=12ms\n")
    }
}

@Suite("Protocol Tests")
struct ProtocolTests {
    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()

    @Test func rpcEventRoundTrips() throws {
        let event = RPCEvent(method: "settings.show", params: AnyCodable(["pane": "notifications"]))
        let data = try encoder.encode(event)
        let decoded = try decoder.decode(RPCEvent.self, from: data)

        #expect(decoded.method == "settings.show")
        let params = try #require(decoded.params?.dict)
        #expect(params["pane"] as? String == "notifications")
    }

    @Test func anyCodableSupportsPrimitiveTypes() {
        let stringVal = AnyCodable("test")
        #expect(stringVal.string == "test")

        let intVal = AnyCodable(123)
        #expect(intVal.int == 123)

        let boolVal = AnyCodable(true)
        #expect(boolVal.bool == true)

        let arrayVal = AnyCodable(["a", "b"])
        let array = arrayVal.value as? [String]
        #expect(array == ["a", "b"])
    }
}

@Suite("EventTransport Tests")
struct EventTransportTests {
    @Test func sendEventAppendsNewlineAndEncodesPayload() throws {
        var writtenData: Data?
        let transport = EventTransport(outputWriter: { data in
            writtenData = data
        })

        transport.sendEvent(method: "tray.refresh", params: ["accountId": "acc_xyz"])

        let data = try #require(writtenData)
        #expect(data.last == 0x0A)

        let decoded = try JSONDecoder().decode(RPCEvent.self, from: data)
        #expect(decoded.method == "tray.refresh")
        let params = try #require(decoded.params?.dict)
        #expect(params["accountId"] as? String == "acc_xyz")
    }

    @Test func sendEventWithoutParamsEncodesAnEventWithNone() throws {
        var writtenData: Data?
        let transport = EventTransport(outputWriter: { data in
            writtenData = data
        })

        transport.sendEvent(method: "tray.popoverOpened")

        let data = try #require(writtenData)
        let decoded = try JSONDecoder().decode(RPCEvent.self, from: data)
        #expect(decoded.method == "tray.popoverOpened")
        #expect(decoded.params == nil)
    }
}
