import Foundation
@testable import MagicalSwift

/// Builds a fixture event, failing the test if an account id is missing from the dictionary.
func requireTrayEvent(
    _ dict: [String: Any],
    file: StaticString = #filePath,
    line: UInt = #line
) -> TrayEvent {
    guard let event = TrayEvent(from: dict) else {
        fatalError("Fixture event is missing an account id (\(file):\(line))")
    }
    return event
}
