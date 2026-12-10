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

/// Records what `HelperLog` handed the addon.
///
/// The sink is `@convention(c)`, so it cannot capture: the records are file-scope state and
/// the suite is serialised to keep one test's lines out of another's.
private final class HelperLogSinkRecords: @unchecked Sendable {
    static var lines: [(level: String, category: String, message: String)] = []

    static func reset() {
        lines = []
    }
}

private let recordHelperLog: HelperLog.Sink = { level, category, message in
    HelperLogSinkRecords.lines.append(
        (String(cString: level), String(cString: category), String(cString: message))
    )
}

@Suite("HelperLogSink Tests", .serialized)
struct HelperLogSinkTests {
    @Test func handsTheLevelCategoryAndMessageToTheSink() {
        HelperLogSinkRecords.reset()
        HelperLog.setSink(recordHelperLog)
        defer { HelperLog.setSink(nil) }

        HelperLog.warn("Tray", "Popover opened with nothing to show")

        #expect(HelperLogSinkRecords.lines.count == 1)
        #expect(HelperLogSinkRecords.lines.first?.level == "W")
        #expect(HelperLogSinkRecords.lines.first?.category == "Tray")
        #expect(HelperLogSinkRecords.lines.first?.message == "Popover opened with nothing to show")
    }

    /// A message with a newline would arrive in the file as a second line with no level.
    @Test func flattensNewlinesBeforeTheSink() {
        HelperLogSinkRecords.reset()
        HelperLog.setSink(recordHelperLog)
        defer { HelperLog.setSink(nil) }

        HelperLog.error("Settings", "Failed\nretrying")

        #expect(HelperLogSinkRecords.lines.first?.message == "Failed retrying")
    }

    /// The entry point the addon calls, not just `setSink`: a symbol that links and then
    /// does nothing is the failure this test exists to catch.
    @Test func theAddonsEntryPointInstallsTheSink() {
        HelperLogSinkRecords.reset()
        HelperLog.setSink(nil)
        helperLogSetSink(recordHelperLog)
        defer { HelperLog.setSink(nil) }

        HelperLog.info("Settings", "Pane changed")

        #expect(HelperLogSinkRecords.lines.first?.category == "Settings")
    }

    @Test func aSecondSinkReplacesTheFirst() {
        HelperLogSinkRecords.reset()
        HelperLog.setSink(recordHelperLog)
        HelperLog.setSink(recordHelperLog)
        defer { HelperLog.setSink(nil) }

        HelperLog.info("Tray", "One")

        #expect(HelperLogSinkRecords.lines.count == 1)
    }

    /// What the addon calls on quit, before it releases its queue.
    @Test func theAddonsClearEntryPointStopsTheSink() {
        HelperLogSinkRecords.reset()
        helperLogSetSink(recordHelperLog)
        helperLogClearSink()

        HelperLog.info("Tray", "After the close")

        #expect(HelperLogSinkRecords.lines.isEmpty)
    }

    @Test func stopsWritingOnceTheSinkIsCleared() {
        HelperLogSinkRecords.reset()
        HelperLog.setSink(recordHelperLog)
        HelperLog.info("Tray", "One")
        HelperLog.setSink(nil)

        HelperLog.info("Tray", "Two")

        #expect(HelperLogSinkRecords.lines.count == 1)
        #expect(HelperLogSinkRecords.lines.first?.message == "One")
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

/// Records what a surface raised.
///
/// The bridge's callbacks are `@convention(c)`, so they cannot capture: the sink is
/// file-scope state and the suite is serialised to keep one test's records out of another's.
private final class EventSink: @unchecked Sendable {
    static var tray: [(method: String, params: String)] = []
    static var settings: [(method: String, params: String)] = []

    static func reset() {
        tray = []
        settings = []
    }
}

private let recordTray: EventCallback = { method, params in
    EventSink.tray.append((String(cString: method), String(cString: params)))
}

private let recordSettings: EventCallback = { method, params in
    EventSink.settings.append((String(cString: method), String(cString: params)))
}

@Suite("EventBridge Tests", .serialized)
struct EventBridgeTests {
    /// The whole point of two slots: a status item action must never reach the Settings
    /// window's handler, which reads a different set of methods.
    @Test func routesEachSurfaceToItsOwnCallback() {
        EventSink.reset()
        EventBridge.setTrayCallback(recordTray)
        EventBridge.setSettingsCallback(recordSettings)

        EventBridge.trayTransport().sendEvent(method: "tray.refresh", params: ["accountId": "acc_1"])
        EventBridge.settingsTransport().sendEvent(method: "settings.changed", params: ["key": "theme"])

        #expect(EventSink.tray.count == 1)
        #expect(EventSink.tray.first?.method == "tray.refresh")
        #expect(EventSink.settings.count == 1)
        #expect(EventSink.settings.first?.method == "settings.changed")
    }

    /// The addon parses the params as JSON text, so the bridge has to hand it an object
    /// rather than a description of one.
    @Test func handsParamsThroughAsJSONText() throws {
        EventSink.reset()
        EventBridge.setSettingsCallback(recordSettings)

        EventBridge.settingsTransport().sendEvent(
            method: "settings.changed",
            params: ["key": "theme", "value": "dark"]
        )

        let params = try #require(EventSink.settings.first?.params)
        let decoded = try JSONDecoder().decode([String: String].self, from: Data(params.utf8))
        #expect(decoded["key"] == "theme")
        #expect(decoded["value"] == "dark")
    }

    /// An event with no params still arrives, as `{}`: the JavaScript side reads a missing
    /// params as "nothing to apply" and a dropped event as "the surface is dead".
    @Test func sendsAnEmptyObjectWhenThereAreNoParams() throws {
        EventSink.reset()
        EventBridge.setTrayCallback(recordTray)

        EventBridge.trayTransport().sendEvent(method: "tray.popoverOpened")

        #expect(EventSink.tray.count == 1)
        let params = try #require(EventSink.tray.first?.params)
        #expect(params == "{}")
    }

    @Test func decodesOnlyJSONObjects() {
        #expect(decodeEventParams(#"{"pane":"notifications"}"#)?["pane"] as? String == "notifications")
        #expect(decodeEventParams("[1,2,3]") == nil)
        #expect(decodeEventParams("not json") == nil)
    }
}
