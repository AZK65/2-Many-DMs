import SwiftUI

private struct WorkItem: Identifiable, Decodable {
    let id, title: String
    let note: String?
    let completed, priority: Bool
}
private struct DirectoryPage: Decodable {
    struct Person: Identifiable, Decodable {
        struct Direct: Identifiable, Decodable { let id, platform: String }
        let id, name: String
        let platforms, groupIds: [String]
        let directChats: [Direct]
    }
    let people: [Person]
}
struct CampaignPage: Decodable {
    struct Campaign: Decodable {
        struct Recipient: Decodable, Identifiable {
            struct Person: Decodable {
                struct Site: Decodable { let url: String; let visits: Double? }
                let name, company: String?
                let emails, events: [String]?
                let sites: [Site]?
            }
            struct Permission: Decodable { let source: String }
            let permission: Permission?
            let hold: String?
            struct Attempt: Decodable { let id: String; let conversationId: String? }
            struct Sequence: Decodable { let status: String }
            let phone, stage: String
            let people: [Person]
            let attempt: Attempt?
            let sequence: Sequence?
            var id: String { phone }
            var label: String { people.compactMap { $0.name }.joined(separator: ", ") }
        }
        let name: String
        let revision: Int
        let draft: String
        let followUps: [FollowStep]?
        let recipients: [Recipient]
    }
    struct Sender: Identifiable, Decodable { let id: String; let label: String? }
    let senders: [Sender]
    let campaign: Campaign?
}

struct WorkspaceSection: View {
    @EnvironmentObject var store: InboxStore
    let destination: Destination
    let revision: Int
    let open: (String) -> Void
    @State private var query = ""
    @State private var title = ""
    @State private var loading = true
    @State private var saving = false
    @State private var error: String?
    @State private var tasks: [WorkItem] = []
    @State private var people: [DirectoryPage.Person] = []
    @State private var campaign: CampaignPage.Campaign?
    @State private var rules: [Rule] = []
    @State private var proposedRule: Rule?
    @State private var editing: Rule?
    @State private var editingCampaign = false
    @State private var senders: [CampaignPage.Sender] = []
    @State private var activity = OutreachActivity()
    @State private var repliedOnly = false

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 16) {
                Label(destination.rawValue, systemImage: destination.symbol).font(.title2.bold())
                Spacer()
                if destination == .outreach { Toggle("Replies", isOn: $repliedOnly).toggleStyle(.button) }
                TextField("Search " + destination.rawValue.lowercased(), text: $query)
                    .textFieldStyle(.roundedBorder).frame(maxWidth: 260)
                if destination == .automations { Button("New automation",systemImage: "plus") { editing = Rule() } }
                if destination == .outreach && campaign != nil { Button("Edit sequence",systemImage: "pencil") { editingCampaign = true } }
            }.padding(20)
            Divider()
            if let error {
                HStack { Text(error); Button("Retry") { Task { await load() } } }.padding()
            }
            if loading { ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity) }
            else {
                switch destination {
                case .board: board
                case .todos: taskList
                case .network: directory
                case .outreach: recipients
                case .automations: automations
                case .inbox: EmptyView()
                }
            }
        }
        .sheet(item: $editing, onDismiss: { Task { await load() } }) { rule in
            RuleEditor(draft: rule).environmentObject(store)
        }
        .sheet(isPresented: $editingCampaign, onDismiss: { Task { await load() } }) {
            if let campaign { CampaignEditor(campaign: campaign, senders: senders).environmentObject(store) }
        }
        .task(id: revision) { await load() }
    }

    private func matches(_ text: String) -> Bool { query.isEmpty || text.localizedCaseInsensitiveContains(query) }

    private var board: some View {
        HStack(alignment: .top, spacing: 12) {
            ForEach(["open","waiting","done"], id: \.self) { state in
                let cards = store.conversations.filter { !$0.hidden && !$0.archived && $0.inboxCategory != "spam" && $0.status == state && matches($0.name) }
                VStack(alignment: .leading) {
                    HStack {
                        Circle().fill(state == "open" ? Color.blue : state == "waiting" ? .orange : .mint).frame(width: 9)
                        Text(state.capitalized).font(.headline)
                        Text(cards.count, format: .number).foregroundStyle(.secondary)
                    }.padding(10)
                    ScrollView {
                        LazyVStack(spacing: 8) {
                            ForEach(cards) { chat in
                                HStack {
                                    Button { open(chat.id) } label: {
                                        VStack(alignment: .leading, spacing: 5) {
                                            Text(chat.name).fontWeight(.medium).lineLimit(1)
                                            Text(chat.lastMessage ?? chat.network).lineLimit(2).foregroundStyle(.secondary).font(.callout)
                                        }.frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
                                    }.buttonStyle(.plain)
                                    Menu {
                                        ForEach(["open","waiting","done"].filter { $0 != state }, id: \.self) { next in
                                            Button("Move to " + next.capitalized) { Task { await store.update(chat, body: ["status": next]); error = store.error } }
                                        }
                                    } label: { Image(systemName: "ellipsis") }.menuStyle(.borderlessButton).fixedSize().accessibilityLabel("Move " + chat.name)
                                }.padding(12).background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 12))
                            }
                        }.padding(.horizontal, 6)
                    }
                }.frame(maxWidth: .infinity).background(.quaternary.opacity(0.35), in: RoundedRectangle(cornerRadius: 16))
            }
        }.padding(16)
    }

    private var taskList: some View {
        VStack {
            HStack {
                TextField("New task", text: $title).textFieldStyle(.roundedBorder).onSubmit { addTask() }
                Button("Add task") { addTask() }.disabled(saving || title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }.padding(.horizontal, 20).padding(.top, 14)
            List {
                ForEach([false,true], id: \.self) { done in
                    Section(done ? "Completed" : "To do") {
                        ForEach(tasks.filter { $0.completed == done && matches($0.title) }) { item in
                            HStack {
                                Button { change("api/todos/" + item.id, ["completed": !done]) } label: {
                                    Image(systemName: done ? "checkmark.circle.fill" : "circle")
                                }.buttonStyle(.plain).accessibilityLabel(done ? "Reopen task" : "Complete task").disabled(saving)
                                VStack(alignment: .leading) {
                                    Text(item.title).strikethrough(done)
                                    if let note = item.note, !note.isEmpty { Text(note).foregroundStyle(.secondary) }
                                }
                                Spacer()
                                if item.priority { Image(systemName: "star.fill").foregroundStyle(.orange) }
                            }.padding(.vertical, 6)
                        }
                        ForEach(store.conversations.filter { $0.todo == true && ($0.todoCompleted == true) == done && matches($0.name) }) { chat in
                            HStack {
                                Button { Task { await store.update(chat, body: ["todoCompleted": !done]); error = store.error } } label: {
                                    Image(systemName: done ? "checkmark.circle.fill" : "circle")
                                }.buttonStyle(.plain).accessibilityLabel("Toggle chat task")
                                Button(chat.name) { open(chat.id) }.buttonStyle(.link)
                                Text(chat.todoNote ?? chat.network).foregroundStyle(.secondary)
                            }
                        }
                    }
                }
            }
        }
    }

    private var directory: some View {
        List(people.filter { matches($0.name) }) { person in
            HStack {
                VStack(alignment: .leading, spacing: 4) {
                    Text(person.name).font(.headline)
                    Text(person.platforms.joined(separator: " · ") + " · \(person.groupIds.count) groups").foregroundStyle(.secondary)
                }
                Spacer()
                ForEach(person.directChats.prefix(4)) { chat in
                    Button(chat.platform.capitalized) { open(chat.id) }
                }
            }.padding(.vertical, 6)
        }
    }

    @ViewBuilder private var recipients: some View {
        if let campaign {
            List {
                Section(campaign.name) {
                    ForEach(campaign.recipients.filter { (!repliedOnly || activity.replies[$0.attempt?.id ?? ""] != nil || $0.sequence?.status == "replied") && matches($0.label + " " + $0.phone) }) { item in
                        HStack {
                            VStack(alignment: .leading) {
                                Text(item.label.isEmpty ? item.phone : item.label).font(.headline)
                                Text(item.phone).foregroundStyle(.secondary).textSelection(.enabled)
                            }
                            Spacer()
                            if let reply = activity.replies[item.attempt?.id ?? ""] {
                                Text(reply.preview).lineLimit(2).foregroundStyle(.secondary)
                                Text("Replied").foregroundStyle(.green)
                            } else { Text((activity.receipts[item.attempt?.id ?? ""] ?? item.sequence?.status ?? item.stage).capitalized) }
                            if let id = item.attempt?.conversationId { Button("Open chat") { open(id) } }
                        }.padding(.vertical, 6)
                    }
                }
            }
        } else { ContentUnavailableView("No campaign", systemImage: "paperplane") }
    }

    private var automations: some View {
        List(rules.filter { matches($0.name) }) { rule in
            HStack {
                VStack(alignment: .leading, spacing: 5) {
                    Text(rule.name).font(.headline)
                    Text(rule.trigger + " · \(rule.matchCount ?? 0) matches").foregroundStyle(.secondary)
                }
                Spacer()
                Button("Edit") { editing = rule }
                Button(rule.enabled ? "Pause" : "Enable") { proposedRule = rule }.disabled(saving)
            }.padding(.vertical, 8)
        }.alert("Change automation?", isPresented: Binding(get: { proposedRule != nil }, set: { if !$0 { proposedRule = nil } }), presenting: proposedRule) { rule in
            Button("Cancel", role: .cancel) {}
            Button(rule.enabled ? "Pause" : "Enable") { change("api/automations/" + rule.id, ["enabled": !rule.enabled]) }
        } message: { rule in Text(rule.name + (rule.enabled ? " will stop running." : " may send messages automatically.")) }
    }

    private func addTask() {
        let text = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        change("api/todos", ["title": text], method: "POST")
    }
    private func change(_ path: String, _ values: [String: Any], method: String = "PATCH") {
        guard !saving else { return }
        saving = true
        Task {
            defer { saving = false }
            do {
                let api = store.api
                var request = URLRequest(url: api.url(path))
                request.httpMethod = method
                request.httpBody = try JSONSerialization.data(withJSONObject: values)
                request.setValue("application/json", forHTTPHeaderField: "Content-Type")
                let (data, response) = try await api.session.data(for: request)
                try api.validate(response, data)
                if method == "POST" { title = "" }
                await load()
            } catch { self.error = error.localizedDescription }
        }
    }
    private func load() async {
        error = nil
        defer { loading = false }
        do {
            switch destination {
            case .todos: tasks = try await store.api.get("api/todos")
            case .automations: rules = try await store.api.get("api/automations")
            case .network:
                let page: DirectoryPage = try await store.api.get("api/people-network")
                people = page.people
            case .outreach:
                let page: CampaignPage = try await store.api.get("api/outreach")
                campaign = page.campaign
                senders = page.senders
                activity = try await store.api.get("api/outreach", query: [.init(name: "activity", value: "1")])
            case .board: await store.refresh()
            case .inbox: break
            }
        } catch { if !Task.isCancelled { self.error = error.localizedDescription } }
    }
}
