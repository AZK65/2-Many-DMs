import SwiftUI

struct StartChatPanel: View {
    @EnvironmentObject var store: InboxStore
    @Environment(\.dismiss) var dismiss
    @State private var accounts: [Sender] = []
    @State private var accountID = ""
    @State private var target = ""
    @State private var busy = false
    @State private var problem: String?
    private struct Sender: Identifiable, Decodable { let id, platform: String; let label: String? }
    private struct Result: Decodable { let conversationId: String }
    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("New conversation").font(.title2.bold())
            Picker("From", selection: $accountID) {
                ForEach(accounts) { account in
                    Text((account.platform == "whatsapp" ? "WhatsApp" : "Telegram") + " · " + (account.label ?? "Default")).tag(account.id)
                }
            }
            TextField(accounts.first(where: { $0.id == accountID })?.platform == "whatsapp" ? "Phone number with country code" : "Telegram username", text: $target)
                .textFieldStyle(.roundedBorder)
            Text(problem ?? "Opening a chat won’t send a message.").foregroundStyle(.secondary)
            HStack {
                Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction).disabled(busy)
                Spacer()
                if busy { ProgressView().controlSize(.small) }
                Button("Open chat") { Task { await start() } }.keyboardShortcut(.defaultAction)
                    .disabled(accountID.isEmpty || target.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || busy)
            }
        }.padding(24).frame(width: 390).task {
            do {
                let all: [Sender] = try await store.api.get("api/accounts")
                accounts = all.filter { ["whatsapp", "telegram"].contains($0.platform) }
                accountID = accounts.first?.id ?? ""
                if accounts.isEmpty { problem = "Connect WhatsApp or Telegram first." }
            } catch { problem = error.localizedDescription }
        }
    }
    private func start() async {
        guard let sender = accounts.first(where: { $0.id == accountID }) else { return }
        busy = true
        defer { busy = false }
        do {
            let api = store.api
            let result: Result = try await api.post("api/conversations/start", body: ["platform": sender.platform, "accountId": sender.id, "target": target])
            let chats: [Conversation] = try await api.get("api/conversations")
            guard api === store.api, chats.contains(where: { $0.id == result.conversationId }) else { problem = "Refresh the inbox and try again."; return }
            store.conversations = chats
            store.filter = .all; store.folder = ""; store.platform = "all"; store.search = ""
            store.select(result.conversationId)
            dismiss()
        } catch { problem = error.localizedDescription }
    }
}

struct FindInChat: View {
    @EnvironmentObject var store: InboxStore
    @Environment(\.dismiss) var dismiss
    let chat: Conversation
    @State private var query = ""
    @State private var hits: [SearchHit] = []
    @State private var feedback = ""
    @FocusState private var focused: Bool
    var body: some View {
        VStack(alignment: .leading) {
            TextField("Search in " + chat.name, text: $query).textFieldStyle(.roundedBorder).focused($focused)
            if !feedback.isEmpty { Text(feedback).foregroundStyle(.secondary) }
            List(hits) { hit in
                Button {
                    dismiss()
                    store.select(chat.id, focus: hit.id)
                } label: {
                    VStack(alignment: .leading) {
                        Text(parseDate(hit.createdAt), style: .date).foregroundStyle(.secondary)
                        Text(hit.body).lineLimit(3)
                    }.frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
                }.buttonStyle(.plain)
            }
        }.padding().frame(width: 340, height: 340).onAppear { focused = true }
        .task(id: query) {
            hits = []
            guard query.count >= 2 else { feedback = "Type at least two characters."; return }
            feedback = "Searching…"
            do {
                try await Task.sleep(nanoseconds: 230_000_000)
                let page: SearchPage = try await store.api.get("api/messages/search", query: [.init(name: "q", value: query), .init(name: "conversationId", value: chat.id)])
                guard !Task.isCancelled else { return }
                hits = page.results.filter { $0.conversationId == chat.id }
                feedback = hits.isEmpty ? "No matching messages" : ""
            } catch { if !Task.isCancelled { feedback = error.localizedDescription } }
        }
    }
}
