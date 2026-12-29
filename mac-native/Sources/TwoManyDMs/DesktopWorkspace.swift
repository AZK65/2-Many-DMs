import SwiftUI
import AppKit

enum Destination: String, CaseIterable {
    case inbox = "Inbox", board = "Board", todos = "Tasks", network = "Network", outreach = "Outreach", automations = "Automations"
    var symbol: String {
        switch self {
        case .inbox: "bubble.left.and.bubble.right.fill"
        case .board: "rectangle.split.3x1"
        case .todos: "checklist"
        case .network: "person.2"
        case .outreach: "paperplane"
        case .automations: "bolt"
        }
    }
    var path: String {
        switch self {
        case .inbox: ""
        case .todos: "todos"
        default: rawValue.lowercased()
        }
    }
}

struct DesktopWorkspace: View {
    @EnvironmentObject var store: InboxStore
    @StateObject private var service = DesktopService()
    @State private var selected = Destination.inbox
    @State private var connections = false
    @State private var reload = 0
    @Namespace private var selection
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        Group {
            if store.demo { InboxView() }
            else if service.ready {
                HStack(spacing: 0) {
                    VStack(spacing: 8) {
                        ForEach(Destination.allCases, id: \.self) { item in
                            Button { choose(item) } label: {
                                Image(systemName: item.symbol).font(.system(size: 17, weight: .medium))
                                    .frame(width: 38, height: 38).contentShape(Rectangle())
                                    .foregroundStyle(selected == item ? Color.accentColor : Color.secondary)
                                    .background {
                                        if selected == item {
                                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                                .fill(Color.accentColor.opacity(0.15)).matchedGeometryEffect(id: "active", in: selection)
                                        }
                                    }
                            }.buttonStyle(.plain).help(item.rawValue).accessibilityLabel(item.rawValue)
                                .accessibilityAddTraits(item == selected ? .isSelected : [])
                        }
                        Spacer()
                        if selected != .inbox {
                            Button { reload += 1 } label: { Image(systemName: "arrow.clockwise").frame(width: 38, height: 34) }
                                .buttonStyle(.plain).help("Reload workspace").accessibilityLabel("Reload workspace")
                        }
                        Button { connections = true } label: {
                            Image(systemName: "antenna.radiowaves.left.and.right").frame(width: 38,height: 36)
                        }.buttonStyle(.plain).help("Connections").accessibilityLabel("Connections")
                        Image(systemName: store.online ? "checkmark.circle" : "exclamationmark.circle")
                            .foregroundStyle(store.online ? Color.green : Color.orange)
                            .help(service.status).accessibilityLabel(store.online ? service.status : "Inbox offline")
                    }.padding(.vertical, 14).frame(width: 58).background(.ultraThinMaterial)
                    Divider()
                    if selected == .inbox {
                        InboxView()
                    } else {
                        WorkspaceSection(destination: selected, revision: reload) { id in
                            store.search = ""
                            store.searchHits = []
                            store.folder = ""
                            store.platform = "all"
                            store.filter = store.conversations.first(where: { $0.id == id })?.inboxCategory == "spam" ? .requests : .all
                            store.select(id)
                            choose(.inbox)
                        }.id(selected)
                    }
                }
                .onAppear { store.start() }
                .onReceive(NotificationCenter.default.publisher(for: .init("TwoManyDMs.tasks"))) { _ in choose(.todos) }
                .onReceive(NotificationCenter.default.publisher(for: .init("TwoManyDMs.connections"))) { _ in connections = true }
                .sheet(isPresented: $connections) { ConnectionCenter().environmentObject(store) }
                .onReceive(NotificationCenter.default.publisher(for: .init("TwoManyDMs.find"))) { _ in returnToInbox("find") }
                .onReceive(NotificationCenter.default.publisher(for: .init("TwoManyDMs.settings"))) { _ in returnToInbox("settings") }
            } else {
                VStack(spacing: 18) {
                    Image(systemName: "bubble.left.and.bubble.right.fill").font(.system(size: 38)).foregroundStyle(.tint)
                    Text("2ManyDMs").font(.title.bold())
                    Text(service.status).foregroundStyle(.secondary).multilineTextAlignment(.center)
                    if service.failed {
                        Button("Retry") { Task { await service.start(store) } }.keyboardShortcut(.defaultAction)
                    } else { ProgressView().controlSize(.small) }
                }.frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }.frame(minWidth: store.demo ? 780 : 840, minHeight: 520)
        .task { await service.start(store) }
        .onChange(of: service.ready) { _, ready in
            if ready && !service.configured && service.status == "Built-in service" { connections = true }
        }
    }

    private func returnToInbox(_ action: String) {
        guard selected != .inbox else { return }
        choose(.inbox)
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) {
            if selected == .inbox { NotificationCenter.default.post(name: .init("TwoManyDMs." + action), object: nil) }
        }
    }

    private func choose(_ item: Destination) {
        store.flushDrafts()
        withAnimation(reduceMotion ? nil : .easeOut(duration: 0.16)) { selected = item }
    }
}
