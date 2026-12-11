import Foundation
@testable import SuiteRPC
import Testing

@Suite("SuiteLog Tests")
struct SuiteLogTests {
    @Test func formatsErrorLineCorrectly() {
        let line = SuiteLog.formatRecord("E", "Notifications", "Failed to dispatch: boom")
        #expect(line == "E|Notifications|Failed to dispatch: boom\n")
    }

    @Test func formatsWarnLineCorrectly() {
        let line = SuiteLog.formatRecord("W", "Notifications", "Permission denied")
        #expect(line == "W|Notifications|Permission denied\n")
    }

    @Test func formatsInfoLineCorrectly() {
        let line = SuiteLog.formatRecord("I", "Settings", "Window shown")
        #expect(line == "I|Settings|Window shown\n")
    }

    @Test func flattensNewlinesIntoSpaces() {
        let multiline = "Line one\nLine two\r\nLine three"
        let line = SuiteLog.formatRecord("E", "Test", multiline)
        #expect(line == "E|Test|Line one Line two Line three\n")
    }

    @Test func formatsWithEmptyCategory() {
        let line = SuiteLog.formatRecord("E", "", "Something broke")
        #expect(line == "E||Something broke\n")
    }

    @Test func preservesPipeCharactersInMessage() {
        let line = SuiteLog.formatRecord("I", "Sync", "status=ok | count=42 | duration=12ms")
        #expect(line == "I|Sync|status=ok | count=42 | duration=12ms\n")
    }
}

/// Records what `SuiteLog` handed the addon.
///
/// The sink is `@convention(c)`, so it cannot capture: the records are file-scope state and
/// the suite is serialised to keep one test's lines out of another's.
private final class SuiteLogSinkRecords: @unchecked Sendable {
    static var lines: [(level: String, category: String, message: String)] = []

    static func reset() {
        lines = []
    }
}

private let recordSuiteLog: SuiteLog.Sink = { level, category, message in
    SuiteLogSinkRecords.lines.append(
        (String(cString: level), String(cString: category), String(cString: message))
    )
}

@Suite("SuiteLogSink Tests", .serialized)
struct SuiteLogSinkTests {
    @Test func handsTheLevelCategoryAndMessageToTheSink() {
        SuiteLogSinkRecords.reset()
        SuiteLog.setSink(recordSuiteLog)
        defer { SuiteLog.setSink(nil) }

        SuiteLog.warn("Tray", "Popover opened with nothing to show")

        #expect(SuiteLogSinkRecords.lines.count == 1)
        #expect(SuiteLogSinkRecords.lines.first?.level == "W")
        #expect(SuiteLogSinkRecords.lines.first?.category == "Tray")
        #expect(SuiteLogSinkRecords.lines.first?.message == "Popover opened with nothing to show")
    }

    /// A message with a newline would arrive in the file as a second line with no level.
    @Test func flattensNewlinesBeforeTheSink() {
        SuiteLogSinkRecords.reset()
        SuiteLog.setSink(recordSuiteLog)
        defer { SuiteLog.setSink(nil) }

        SuiteLog.error("Settings", "Failed\nretrying")

        #expect(SuiteLogSinkRecords.lines.first?.message == "Failed retrying")
    }

    /// The entry point the addon calls, not just `setSink`: a symbol that links and then
    /// does nothing is the failure this test exists to catch.
    @Test func theAddonsEntryPointInstallsTheSink() {
        SuiteLogSinkRecords.reset()
        SuiteLog.setSink(nil)
        suiteLogSetSink(recordSuiteLog)
        defer { SuiteLog.setSink(nil) }

        SuiteLog.info("Settings", "Pane changed")

        #expect(SuiteLogSinkRecords.lines.first?.category == "Settings")
    }

    @Test func aSecondSinkReplacesTheFirst() {
        SuiteLogSinkRecords.reset()
        SuiteLog.setSink(recordSuiteLog)
        SuiteLog.setSink(recordSuiteLog)
        defer { SuiteLog.setSink(nil) }

        SuiteLog.info("Tray", "One")

        #expect(SuiteLogSinkRecords.lines.count == 1)
    }

    /// What the addon calls on quit, before it releases its queue.
    @Test func theAddonsClearEntryPointStopsTheSink() {
        SuiteLogSinkRecords.reset()
        suiteLogSetSink(recordSuiteLog)
        suiteLogClearSink()

        SuiteLog.info("Tray", "After the close")

        #expect(SuiteLogSinkRecords.lines.isEmpty)
    }

    @Test func stopsWritingOnceTheSinkIsCleared() {
        SuiteLogSinkRecords.reset()
        SuiteLog.setSink(recordSuiteLog)
        SuiteLog.info("Tray", "One")
        SuiteLog.setSink(nil)

        SuiteLog.info("Tray", "Two")

        #expect(SuiteLogSinkRecords.lines.count == 1)
        #expect(SuiteLogSinkRecords.lines.first?.message == "One")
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
