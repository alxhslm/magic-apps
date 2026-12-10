import Foundation
import os.log

/// Diagnostics from the Swift side, which is now the app's own process.
///
/// Nothing here reaches `main.log`: this is a dylib inside Electron, so stderr goes wherever
/// the app's does. Apple's Unified Logging is the channel that works — the writes below
/// stream in real time in Console.app and `log stream`, and that is where to look when the
/// Settings window or the status item misbehaves.
///
/// Writes to **stderr**, never stdout, and each line is `LEVEL|Category|message` so a level
/// survives being interleaved with Electron's own output in a terminal.
///
/// Redaction is the caller's job, as it is on the Electron side. These lines never reach
/// `main.log` or the diagnostic bundle, but OSLog is readable locally and inside a
/// sysdiagnose, so the same rule holds. See `docs/shared/logging.md`.
public enum HelperLog {
    public static var subsystem = Bundle.main.bundleIdentifier ?? "com.alexhaslam.magimail"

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
        // A newline would split one record into two lines, and the second would arrive
        // without a level in front of it.
        let flattened = message
            .replacingOccurrences(of: "\r\n", with: " ")
            .replacingOccurrences(of: "\n", with: " ")
        return "\(level)|\(category)|\(flattened)\n"
    }

    private static func write(_ level: String, _ category: String, _ message: String) {
        guard let data = formatRecord(level, category, message).data(using: .utf8) else { return }
        FileHandle.standardError.write(data)
    }
}
