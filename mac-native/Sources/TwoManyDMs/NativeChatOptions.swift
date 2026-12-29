import SwiftUI
import AppKit

extension InboxStore {
    func messageAction(_ chat: Conversation, _ message: Message, _ action: String, _ text: String = "") async {
        guard !demo, selectedID == chat.id else { return }
        let path = "api/conversations/\(chat.id)/messages/\(message.id)"
        do {
            switch action {
            case "pin": try await api.write(path + "/pin",[:], method:message.pinnedAt == nil ? "PUT" : "DELETE")
            case "react": try await api.write(path + "/reactions",["emoji":text])
            case "edit","delete":
                let fields: [String:Any] = ["requestId":UUID().uuidString,"expectedBody":message.body,
                    "expectedEditedAt":message.editedAt as Any? ?? NSNull(),"body":text,"confirmDelete":action == "delete"]
                try await api.write(path, fields, method:action == "edit" ? "PATCH" : "DELETE")
            default: return
            }
            if selectedID == chat.id { await refreshMessages(chat.id,focus:message.id) }
        } catch { if selectedID == chat.id { chatError = error.localizedDescription } }
    }

    func editMessage(_ chat: Conversation, _ message: Message, delete: Bool = false) {
        let alert = NSAlert()
        alert.messageText = delete ? "Delete message in \(chat.name)?" : "Edit message in \(chat.name)"
        let field = NSTextView(frame:NSRect(x:0,y:0,width:360,height:110))
        if delete { alert.informativeText = "This requests deletion on the platform. This action may be permanent." }
        else {
            field.isRichText = false
            field.string = message.body
            field.font = .systemFont(ofSize:14)
            let scroll = NSScrollView(frame:field.frame)
            scroll.documentView = field
            scroll.hasVerticalScroller = true
            alert.accessoryView = scroll
            alert.window.initialFirstResponder = field
        }
        alert.addButton(withTitle:delete ? "Delete" : "Save")
        alert.addButton(withTitle:"Cancel")
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        let text = field.string
        guard delete || (!text.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty && text != message.body) else { return }
        Task { await messageAction(chat,message,delete ? "delete" : "edit",text) }
    }
}

struct NativeChatOptions: View {
    @EnvironmentObject var store: InboxStore
    let chat: Conversation
    @State private var problem = ""
    @State private var members = false
    private func translate(_ code: String?) {
        Task {
            do {
                var fields: [String:Any] = ["enabled":code != nil]
                if let code { fields["languageCode"] = code; fields["languageName"] = Locale(identifier:"en").localizedString(forLanguageCode:code) ?? code }
                try await store.api.write("api/conversations/\(chat.id)/translation",fields,method:"PATCH")
                problem = ""
                await store.reloadFields()
            } catch { problem = error.localizedDescription }
        }
    }
    private func folder(_ id: String) {
        Task {
            do {
                let path = "api/conversations/\(chat.id)/folders"
                if chat.folderIds?.contains(id) == true {
                    var request = URLRequest(url:store.api.url(path,query:[.init(name:"folderId",value:id)]))
                    request.httpMethod = "DELETE"
                    let (data,response) = try await store.api.session.data(for:request)
                    try store.api.validate(response,data)
                } else { try await store.api.write(path,["folderId":id]) }
                problem = ""
                await store.reloadFields()
            } catch { problem = error.localizedDescription }
        }
    }
    var body: some View {
        VStack(alignment:.leading, spacing:10) {
            Menu("Translate · " + (chat.translationEnabled == true ? chat.translationLanguageName ?? "On" : "Off")) {
                Button("Off") { translate(nil) }
                ForEach(["ar","zh","nl","en","fr","de","hi","id","it","ja","ko","pl","pt","ru","es","th","tr","uk","ur","vi"],id:\.self) { code in
                    Button(Locale.current.localizedString(forLanguageCode:code) ?? code) { translate(code) }
                }
            }
            if !store.folders.isEmpty {
                Menu("Folders") {
                    ForEach(store.folders) { f in
                        Button(f.name,systemImage:chat.folderIds?.contains(f.id) == true ? "checkmark" : "folder") { folder(f.id) }
                    }
                }
            }
            if chat.isGroup { Button("Group members",systemImage:"person.2") { members = true } }
            if !problem.isEmpty { Text(problem).font(.caption).foregroundStyle(.orange) }
        }.disabled(store.demo).sheet(isPresented:$members) { GroupPanel(chat:chat).environmentObject(store) }
    }
}

private struct GroupPanel: View {
    struct Candidates: Decodable { let candidates: [NativeMember] }
    struct Result: Decodable { let detail: String }
    @EnvironmentObject var store: InboxStore
    @Environment(\.dismiss) var dismiss
    let chat: Conversation
    @State private var members: [NativeMember] = []
    @State private var choices: [NativeMember] = []
    @State private var selected: NativeMember?
    @State private var search = ""
    @State private var adding = false
    @State private var busy = false
    @State private var status = ""
    var body: some View {
        VStack {
            HStack { Text(chat.name).font(.headline); Spacer(); Button("Done") { dismiss() } }
            Picker("People",selection:$adding) {
                Text("Known members").tag(false)
                Text("Add people").tag(true)
            }.pickerStyle(.segmented)
            TextField("Search people",text:$search)
            List((adding ? choices : members).filter { search.isEmpty || ($0.name + " " + $0.handle).localizedCaseInsensitiveContains(search) }) { member in
                HStack {
                    VStack(alignment:.leading) { Text(member.name); Text(member.handle).foregroundStyle(.secondary) }
                    Spacer()
                    if adding { Button("Add") { selected = member } }
                }
            }
            Text(status)
        }.disabled(busy).padding().frame(width:440,height:460)
        .alert("Add to " + chat.name + "?",isPresented:Binding(get:{selected != nil},set:{if !$0 {selected = nil}}),presenting:selected) { person in
            Button("Cancel",role:.cancel) {}
            Button("Add person") { Task { await add(person) } }
        } message: { person in Text(person.name + " · " + person.handle) }
        .task(id:adding) {
            status = ""
            do {
                if adding {
                    let result: Candidates = try await store.api.get("api/conversations/\(chat.id)/participants")
                    choices = result.candidates
                } else { members = try await store.api.get("api/conversations/\(chat.id)/members") }
            } catch { if !Task.isCancelled { status = error.localizedDescription } }
        }
    }
    private func add(_ person: NativeMember) async {
        busy = true
        defer { busy = false }
        do {
            let results: [Result] = try await store.api.post("api/conversations/\(chat.id)/participants",
                body:["action":"add","requestId":UUID().uuidString,"selections":[["contactId":person.id]]])
            status = results.first?.detail ?? "Check group membership before retrying."
        } catch { status = error.localizedDescription }
    }
}
