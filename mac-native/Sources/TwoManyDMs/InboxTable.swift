import SwiftUI
import AppKit

// Keep AppKit's row reuse, keyboard navigation and scroll position while
// sharing the same avatar and accessibility rendering as message search.
struct InboxTable: NSViewRepresentable {
    @EnvironmentObject var store: InboxStore
    @Binding var expanded: Bool
    func makeCoordinator() -> Coordinator { Coordinator(self) }
    func makeNSView(context: Context) -> NSScrollView {
        let scroll = NSScrollView()
        scroll.hasVerticalScroller = true
        scroll.drawsBackground = false
        scroll.automaticallyAdjustsContentInsets = false
        let table = NSTableView()
        table.headerView = nil
        table.backgroundColor = .clear
        table.style = .sourceList
        table.allowsMultipleSelection = false
        table.allowsEmptySelection = true
        table.usesAutomaticRowHeights = false
        table.intercellSpacing = .zero
        table.setAccessibilityLabel("Conversations")
        let col = NSTableColumn(identifier: .init("Chat"))
        col.resizingMask = .autoresizingMask
        table.addTableColumn(col)
        table.columnAutoresizingStyle = .lastColumnOnlyAutoresizingStyle
        table.delegate = context.coordinator
        table.dataSource = context.coordinator
        scroll.documentView = table
        return scroll
    }
    func updateNSView(_ scroll: NSScrollView, context: Context) {
        guard let table = scroll.documentView as? NSTableView else { return }
        context.coordinator.sync(self, table)
    }
    @MainActor final class Coordinator: NSObject, NSTableViewDataSource, NSTableViewDelegate {
        var parent: InboxTable
        var source: [Conversation] = []
        var drafts: [String:String] = [:]
        var pinned = 0
        var expanded = true
        var updating = false
        var selection: String?
        init(_ parent: InboxTable) { self.parent = parent }
        var offset: Int { pinned == 0 ? 0 : expanded ? 1 : 1 - pinned }
        func numberOfRows(in tableView: NSTableView) -> Int { source.count + offset }
        func header(_ row: Int) -> Bool { pinned > 0 && row == 0 }
        func item(_ row: Int) -> Conversation? {
            guard !header(row), source.indices.contains(row - offset) else { return nil }
            return source[row - offset]
        }
        func tableView(_ tableView: NSTableView, heightOfRow row: Int) -> CGFloat { header(row) ? 32 : 68 }
        func tableView(_ tableView: NSTableView, shouldSelectRow row: Int) -> Bool { !header(row) }
        func tableViewSelectionDidChange(_ notification: Notification) {
            guard !updating, let table = notification.object as? NSTableView, table.selectedRow >= 0,
                  let chat = item(table.selectedRow) else { return }
            parent.store.select(chat.id)
        }
        func sync(_ next: InboxTable, _ table: NSTableView) {
            let store = next.store
            parent = next
            let newSelection = selection != store.selectedID
            let layout = source != store.visible || expanded != next.expanded
            guard layout || drafts != store.drafts || newSelection else { return }
            updating = true
            defer { updating = false }
            let top = table.row(at: table.visibleRect.origin)
            let anchor = top > 0 ? item(top)?.id : nil
            let delta = top >= 0 ? table.visibleRect.minY - table.rect(ofRow: top).minY : 0
            let oldSelection = selection
            selection = store.selectedID
            source = store.visible
            expanded = next.expanded
            pinned = source.prefix(while: { $0.pinned }).count
            let oldDrafts = drafts
            drafts = store.drafts
            if layout {
                table.reloadData()
                if let anchor, let i = source.firstIndex(where: { $0.id == anchor }), i + offset > 0 {
                    table.scroll(NSPoint(x: 0, y: table.rect(ofRow: i + offset).minY + delta))
                }
            } else {
                let range = table.rows(in: table.visibleRect)
                if range.location != NSNotFound {
                    for row in range.location..<NSMaxRange(range) {
                        guard let id = item(row)?.id else { continue }
                        if id == oldSelection || id == selection || oldDrafts[id] != drafts[id] {
                            table.reloadData(forRowIndexes: IndexSet(integer: row), columnIndexes: [0])
                        }
                    }
                }
            }
            if let id = selection, let index = source.firstIndex(where: { $0.id == id }), index + offset >= 0, !header(index + offset) {
                table.selectRowIndexes(IndexSet(integer: index + offset), byExtendingSelection: false)
                if newSelection { table.scrollRowToVisible(index + offset) }
            } else { table.deselectAll(nil) }
        }
        func tableView(_ table: NSTableView, viewFor column: NSTableColumn?, row: Int) -> NSView? {
            let key = NSUserInterfaceItemIdentifier("InboxCell")
            let view = table.makeView(withIdentifier: key, owner: self) as? NSHostingView<AnyView> ?? NSHostingView(rootView: AnyView(EmptyView()))
            view.identifier = key
            view.sizingOptions = []
            let store = parent.store
            if header(row) {
                let binding = parent.$expanded
                view.rootView = AnyView(Button { binding.wrappedValue.toggle() } label: {
                    HStack { Label("Pinned · \(pinned)", systemImage: "pin"); Spacer(); Image(systemName: expanded ? "chevron.down" : "chevron.right") }
                        .font(.caption.bold()).foregroundStyle(.secondary).padding(.horizontal, 10).contentShape(Rectangle())
                }.buttonStyle(.plain))
            } else if let chat = item(row) {
                view.rootView = AnyView(ConversationRow(chat: chat, selected: chat.id == selection, draft: drafts[chat.id])
                    .padding(.leading, 8).environmentObject(store)
                    .contextMenu {
                        Button(chat.pinned ? "Unpin" : "Pin conversation") { Task { await store.update(chat, body: ["pinned": !chat.pinned]) } }
                        Button(chat.status == "done" ? "Reopen" : "Mark done") { Task { await store.update(chat, body: ["status": chat.status == "done" ? "open" : "done"]) } }
                        Button(chat.todo == true ? "Remove from tasks" : "Add to tasks") { Task { await store.update(chat, body: ["todo": chat.todo != true]) } }
                    })
            }
            return view
        }
    }
}
