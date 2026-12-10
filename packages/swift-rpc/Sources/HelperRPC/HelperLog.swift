import Foundation
import os.log

/// Diagnostics from the Swift side, which is now the app's own process.
///
/// A line goes three ways. It is written to **stderr**, never stdout, with a `LEVEL|Category|message`
/// prefix that keeps its level readable among Electron's own output in a terminal. It is mirrored to
/// Apple's Unified Logging, so it streams live in Console.app and `log stream`. And once the addon has
/// called `setSink`, it goes through that as well, which is the route into `main.log` and the
/// diagnostic bundle.
///
/// stderr alone is not enough for the sink to be optional: this is a dylib inside Electron, so stderr
/// is Electron's and a packaged build has nothing listening to it. The sink is what makes a tray or
/// Settings line survive into a bug report.
///
/// Redaction is the caller's job, as it is on the Electron side: these lines reach the log file. See
/// `docs/shared/logging.md`.
public enum HelperLog {
    public static var subsystem = Bundle.main.bundleIdentifier ?? "com.alexhaslam.magimail"

    /// Where a line goes once the addon has asked for it: level, category, message.
    ///
    /// The level is the one letter the stderr form uses. The addon passes it through, and
    /// `wireHelperLog` in `packages/core` reads it as `info`, `warn` or `error`.
    public typealias Sink = @convention(c) (
        UnsafePointer<CChar>, UnsafePointer<CChar>, UnsafePointer<CChar>
    ) -> Void

    // The addon wires this from the JavaScript thread while a surface may already be logging.
    private static let sinkLock = NSLock()
    private static var sink: Sink?

    /// Routes every later line to `sink`, on top of stderr and Unified Logging.
    ///
    /// Pass nil to stop. A second call replaces the sink rather than adding one.
    public static func setSink(_ newSink: Sink?) {
        sinkLock.lock()
        sink = newSink
        sinkLock.unlock()
    }

    public static func info(_ category: String, _ message: String) {
        write("I", category, message)
        let logger = Logger(subsystem: subsystem, category: category)
        logger.info("\(message, privacy: .public)")
    }

    public static func warn(_ category: String, _ message: String) {
        write("W", category, message)
        let logger = Logger(subsystem: subsystem, category: category)
        logger.warning("\(message, privacy: .public)")
    }

    public static func error(_ category: String, _ message: String) {
        write("E", category, message)
        let logger = Logger(subsystem: subsystem, category: category)
        logger.error("\(message, privacy: .public)")
    }

    public static func formatRecord(_ level: String, _ category: String, _ message: String) -> String {
        "\(level)|\(category)|\(flatten(message))\n"
    }

    private static func write(_ level: String, _ category: String, _ message: String) {
        let record = formatRecord(level, category, message)

        let currentSink = sinkLock.withLock { sink }
        let flattened = flatten(message)
        level.withCString { levelPtr in
            category.withCString { categoryPtr in
                flattened.withCString { messagePtr in
                    currentSink?(levelPtr, categoryPtr, messagePtr)
                }
            }
        }

        guard let data = record.data(using: .utf8) else { return }
        FileHandle.standardError.write(data)
    }

    /// A newline would split one record into two lines, and the second would arrive without a
    /// level or a category in front of it.
    private static func flatten(_ message: String) -> String {
        message
            .replacingOccurrences(of: "\r\n", with: " ")
            .replacingOccurrences(of: "\n", with: " ")
    }
}

/// The C entry point each app's addon calls with its bridge into the JavaScript logger.
///
/// Declared once here rather than in either app's bridge targets, because `HelperLog` is what both
/// surfaces and the shared `HelperUI` log through, and one declaration cannot drift between them.
@_cdecl("helper_log_set_sink")
public func helperLogSetSink(_ sink: @convention(c) (
    UnsafePointer<CChar>, UnsafePointer<CChar>, UnsafePointer<CChar>
) -> Void) {
    HelperLog.setSink(sink)
}

/// The other half of the addon's bridge, called before it releases its queue on quit.
///
/// Clearing the sink first is what makes the release safe: once this has returned nothing
/// new can be queued, so the addon only has to drain what is already there.
@_cdecl("helper_log_clear_sink")
public func helperLogClearSink() {
    HelperLog.setSink(nil)
}
