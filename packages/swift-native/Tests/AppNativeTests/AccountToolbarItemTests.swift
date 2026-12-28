import AppKit
@testable import AppNative
import Testing

private var emittedActions: [String] = []

@Suite("Accounts toolbar item")
@MainActor
struct AccountToolbarItemTests {
    private func manager() -> ToolbarManagerBase {
        let manager = ToolbarManagerBase()
        manager.updateLabels(json: #"{"labels":{"toolbar.addAccount":"Add Account"}}"#)
        return manager
    }

    private func item(for manager: ToolbarManagerBase) -> NSToolbarItem {
        let item = NSToolbarItem(itemIdentifier: manager.accountsItemIdentifier)
        manager.configureAccountsItem(item)
        return item
    }

    @Test func showsAddAccountButtonWithNoAccounts() {
        let manager = manager()
        manager.model.accounts = []

        let item = item(for: manager)

        #expect(item.view is AddAccountButton)
        #expect((item.view as? AddAccountButton)?.title == "Add Account")
    }

    @Test func hidesTheSlotWithOneAccount() {
        let manager = manager()
        manager.model.accounts = [ToolbarAccount(id: "a", name: "A")]

        let item = item(for: manager)

        #expect(!(item.view is AddAccountButton))
        #expect(!(item.view is AccountSegmentedControl))
    }

    @Test func showsSwitcherWithTwoAccounts() {
        let manager = manager()
        manager.model.accounts = [
            ToolbarAccount(id: "a", name: "A"),
            ToolbarAccount(id: "b", name: "B"),
        ]
        manager.model.activeAccountId = "a"

        let item = item(for: manager)

        #expect(item.view is AccountSegmentedControl)
    }

    @Test func addAccountButtonEmitsAddAccount() {
        emittedActions = []
        ActionBridge.callback = { action, _ in
            emittedActions.append(String(cString: action))
        }
        defer { ActionBridge.callback = nil }

        let button = AddAccountButton(title: "Add Account")
        _ = button.target?.perform(button.action, with: button)

        #expect(emittedActions == ["addAccount"])
    }
}
