import SwiftUI

extension LocalAPI {
    @discardableResult func write(_ path: String, _ body: [String: Any], method: String = "POST") async throws -> Data {
        var request = URLRequest(url: url(path))
        request.httpMethod = method
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let (data, response) = try await session.data(for: request)
        try validate(response, data)
        return data
    }
}

struct Rule: Identifiable, Codable, Equatable {
    struct Step: Identifiable, Codable, Equatable {
        var id = UUID().uuidString
        var type = "send"
        var message, status, tagId, intent: String?
        var days: Int?
    }
    var id = ""
    var name = ""
    var enabled = false
    var trigger = "keyword"
    var keyword, platform, tagId, folderId, intent: String?
    var noReplyDays, everyNDays, cooldownDays, matchCount: Int?
    var schedule = "manual"
    var message = ""
    var actions = [Step()]
    var payload: [String:Any] {
        var copy = self
        if ["no_reply", "unanswered"].contains(trigger) { copy.noReplyDays = noReplyDays ?? 1 }
        if schedule == "every_n_days" { copy.everyNDays = everyNDays ?? 1 }
        copy.message = actions.first(where: { $0.type == "send" })?.message ?? ""
        var fields = (try? JSONSerialization.jsonObject(with: JSONEncoder().encode(copy)) as? [String:Any]) ?? [:]
        fields.removeValue(forKey: "id")
        fields.removeValue(forKey: "matchCount")
        return fields
    }
    var valid: Bool {
        !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
        (trigger != "keyword" || keyword?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false) &&
        !actions.isEmpty && actions.allSatisfy { step in
            switch step.type {
            case "send": return step.message?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
            case "tag": return step.tagId?.isEmpty == false
            case "status": return step.status != nil
            case "intent": return step.intent != nil
            case "follow_up": return (step.days ?? 0) > 0
            default: return false
            }
        }
    }
}

struct RuleEditor: View {
    @EnvironmentObject var store: InboxStore
    @Environment(\.dismiss) var dismiss
    @State var draft: Rule
    @State private var info = ""
    @State private var busy = false
    @State private var tags: [InboxStore.Folder] = []
    @State private var confirm = false
    @State private var removing = false
    private let intents = ["normal","prospect","onboarding","support"]
    private func choice(_ label: String, _ value: Binding<String?>, _ items: [String]) -> some View {
        Picker(label, selection: value) {
            Text("Any").tag(String?.none)
            ForEach(items, id: \.self) { Text($0.capitalized).tag(Optional($0)) }
        }
    }
    private func number(_ label: String, _ value: Binding<Int?>, _ fallback: Int, min: Int = 1) -> some View {
        Stepper("\(label) · \(value.wrappedValue ?? fallback) days", value: Binding(get: { value.wrappedValue ?? fallback }, set: { value.wrappedValue = $0 }), in: min...365)
    }
    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text(draft.id.isEmpty ? "New automation" : "Edit automation").font(.title2.bold())
                Spacer()
                Toggle("Enabled", isOn: $draft.enabled).toggleStyle(.switch)
            }.padding()
            Form {
                Section("Trigger") {
                    TextField("Name", text: $draft.name)
                    Picker("When", selection: $draft.trigger) {
                        Text("Keyword").tag("keyword"); Text("No reply").tag("no_reply")
                        Text("Unanswered").tag("unanswered"); Text("New chat").tag("new_chat"); Text("Broadcast").tag("broadcast")
                    }
                    if draft.trigger == "keyword" { TextField("Keyword", text: Binding(get: { draft.keyword ?? "" },set: { draft.keyword = $0 })) }
                    if ["no_reply","unanswered"].contains(draft.trigger) { number("Wait", $draft.noReplyDays, 1) }
                    choice("Platform", $draft.platform, ["whatsapp","telegram","x","discord"])
                    choice("Intent", $draft.intent, intents)
                    Picker("Folder", selection: $draft.folderId) {
                        Text("Any").tag(String?.none)
                        ForEach(store.folders) { Text($0.name).tag(Optional($0.id)) }
                    }
                    Picker("Tag", selection: $draft.tagId) {
                        Text("Any").tag(String?.none)
                        ForEach(tags) { Text($0.name).tag(Optional($0.id)) }
                    }
                }
                Section("Actions in order") {
                    ForEach($draft.actions) { $step in
                        VStack(alignment: .leading) {
                            HStack {
                                Text(step.type.replacingOccurrences(of: "_", with: " ").capitalized).bold()
                                Spacer()
                                Button("Remove") { let id = step.id; draft.actions.removeAll { $0.id == id } }
                            }
                            stepFields($step)
                        }
                    }
                    Menu("Add action") {
                        Button("Send message") { draft.actions.append(.init()) }
                        Button("Set status") { draft.actions.append(.init(type: "status", status: "done")) }
                        Button("Add tag") { draft.actions.append(.init(type: "tag", tagId: tags.first?.id)) }.disabled(tags.isEmpty)
                        Button("Set intent") { draft.actions.append(.init(type: "intent", intent: "normal")) }
                        Button("Follow up") { draft.actions.append(.init(type: "follow_up", days: 1)) }
                    }
                }
                Section("Timing") {
                    Picker("Schedule", selection: $draft.schedule) {
                        Text("Manual").tag("manual"); Text("Instant").tag("instant")
                        Text("Daily").tag("daily"); Text("Repeat").tag("every_n_days")
                    }
                    if draft.schedule == "every_n_days" { number("Repeat every", $draft.everyNDays, 1) }
                    number("Cooldown", $draft.cooldownDays, 7, min: 0)
                }
            }.formStyle(.grouped).disabled(busy).onChange(of: draft) { _,_ in info = "" }
            if !info.isEmpty { Text(info).padding(.horizontal) }
            HStack {
                if !draft.id.isEmpty { Button("Delete",role:.destructive) { removing = true; confirm = true } }
                Spacer()
                Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
                Button("Preview matches") { Task { await save(preview: true) } }.disabled(!draft.valid)
                Button("Save") {
                    removing = false
                    if draft.enabled { confirm = true } else { Task { await save() } }
                }.disabled(!draft.valid).keyboardShortcut(.defaultAction)
            }.disabled(busy).padding()
        }.frame(width: 540, height: 550).interactiveDismissDisabled()
        .task { do { tags = try await store.api.get("api/tags") } catch { info = error.localizedDescription } }
        .alert(removing ? "Delete this rule?" : "Save an enabled automation?", isPresented: $confirm) {
            Button("Cancel",role:.cancel) {}
            Button(removing ? "Delete" : "Save enabled") { Task { await save() } }
        } message: { Text(removing ? "This removes the automation permanently." : "This rule may send messages automatically.") }
    }
    @ViewBuilder private func stepFields(_ step: Binding<Rule.Step>) -> some View {
        switch step.wrappedValue.type {
        case "send":
            TextField("Message", text: Binding(get: { step.wrappedValue.message ?? "" }, set: { step.wrappedValue.message = $0 }), axis: .vertical).lineLimit(2...8)
        case "status":
            Picker("Status", selection: step.status) { Text("Done").tag(Optional("done")); Text("Open").tag(Optional("open")) }
        case "tag":
            Picker("Tag", selection: step.tagId) { ForEach(tags) { Text($0.name).tag(Optional($0.id)) } }
        case "intent":
            Picker("Intent", selection: step.intent) { ForEach(intents,id: \.self) { Text($0).tag(Optional($0)) } }
        default: number("After", step.days, 1)
        }
    }
    private func save(preview: Bool = false) async {
        busy = true
        defer { busy = false }
        do {
            if preview {
                struct Matches: Decodable { let total: Int }
                let result: Matches = try await store.api.post("api/automations/preview", body: draft.payload)
                info = "\(result.total) matching conversations. Nothing sent."
                return
            }
            let path = draft.id.isEmpty ? "api/automations" : "api/automations/" + draft.id
            try await store.api.write(path, draft.payload, method: removing ? "DELETE" : draft.id.isEmpty ? "POST" : "PATCH")
            dismiss()
        } catch { info = error.localizedDescription }
    }
}
