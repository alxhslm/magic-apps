import Foundation

/// Writes one event, as a JSON-RPC line, to whatever is on the other side.
///
/// Every surface this package serves is drawn in the Electron process now, so there is no
/// pipe: `EventBridge` passes a writer that decodes the line it would have written and calls
/// the addon. The line format is kept anyway, because the JavaScript side takes one
/// `(method, params)` pair per surface either way, and because a test can assert what a
/// controller raised without a running addon.
public final class EventTransport {
    private let encoder = JSONEncoder()
    private let outputWriter: (Data) -> Void

    public init(outputWriter: @escaping (Data) -> Void) {
        self.outputWriter = outputWriter
        encoder.outputFormatting = [.sortedKeys]
    }

    /// Send an event to Electron (no id, no response expected).
    public func sendEvent(method: String, params: [String: Any]? = nil) {
        let event = RPCEvent(
            method: method,
            params: params.map { AnyCodable($0) }
        )
        guard let data = try? encoder.encode(event) else { return }
        var output = data
        output.append(0x0A) // newline delimiter
        outputWriter(output)
    }
}
