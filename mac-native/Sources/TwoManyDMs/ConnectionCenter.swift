import SwiftUI
@preconcurrency import AuthenticationServices

@MainActor private final class ProviderLogin: NSObject, ObservableObject, ASWebAuthenticationPresentationContextProviding {
    private var session: ASWebAuthenticationSession?
    private var window: NSWindow?
    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor { window ?? NSWindow() }
    func begin(_ url: URL) -> Bool {
        window = NSApp.keyWindow
        let auth = ASWebAuthenticationSession(url: url, callbackURLScheme: nil) { _, _ in }
        auth.presentationContextProvider = self
        session = auth
        return auth.start()
    }
    func close() { session?.cancel(); session = nil; window = nil }
}

struct ConnectionCenter: View {
    private struct Linked: Identifiable, Decodable {
        let id, platform, status: String
        let label, driver: String?
    }
    private struct Report: Decodable {
        struct Platforms: Decodable {
            struct Live: Decodable {
                let accountId, state, detail, qr: String?
            }
            let accounts: [Live]?
        }
        let platforms: Platforms
    }
    @EnvironmentObject var store: InboxStore
    @Environment(\.dismiss) var dismiss
    @StateObject private var auth = ProviderLogin()
    @State private var accounts: [Linked] = []
    @State private var live: [Report.Platforms.Live] = []
    @State private var selected = ""
    @State private var provider = "whatsapp"
    @State private var busy = false
    @State private var feedback = ""
    @State private var problem = ""
    @State private var phone = ""
    @State private var secret = ""
    @State private var password = ""
    @State private var login = ""
    @State private var needsPassword = false
    @State private var apiId = ""
    @State private var apiHash = ""
    @State private var pairing = ""
    @State private var remember = false
    @State private var remove: Linked?
    private var account: Linked? { accounts.first { $0.id == selected } }
    private func reset() {
        secret = ""; password = ""; login = ""; apiHash = ""; phone = ""; apiId = ""
        feedback = ""; needsPassword = false; pairing = ""; remember = false; auth.close()
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text("Connections").font(.title2.bold())
                Spacer()
                Button("Done") { dismiss() }.keyboardShortcut(.cancelAction).disabled(busy)
            }.padding()
            Divider()
            HStack(spacing: 0) {
                VStack {
                    List(accounts, selection: Binding<String?>(get: { selected }, set: { if let new = $0 { selected = new } })) { item in
                        let state = live.first { $0.accountId == item.id }?.state ?? item.status
                        VStack(alignment: .leading, spacing: 4) {
                            Text(item.label ?? item.platform.capitalized).lineLimit(1).fontWeight(.medium)
                            HStack {
                                Circle().fill(state == "ready" ? Color.green : .orange).frame(width: 7,height: 7)
                                Text(item.platform.uppercased() + " · " + state.capitalized).font(.caption).foregroundStyle(.secondary)
                            }
                        }.padding(.vertical, 5).tag(item.id)
                    }
                    Button("Add account",systemImage:"plus") { selected = ""; reset() }.padding()
                }.frame(width: 206).disabled(busy)
                Divider()
                ScrollView {
                    VStack(alignment: .leading,spacing: 14) {
                        if let account { existing(account) } else { setup }
                        if busy { ProgressView().controlSize(.small) }
                        if !feedback.isEmpty { Text(feedback).textSelection(.enabled) }
                        if !problem.isEmpty { Text(problem).foregroundStyle(.orange) }
                    }.frame(maxWidth: .infinity,alignment:.leading).padding(20).disabled(busy)
                }
            }
        }.frame(width: 630,height: 480).interactiveDismissDisabled(busy)
        .onChange(of: selected) { _,_ in reset() }
        .onChange(of: provider) { _,_ in reset() }
        .onDisappear { auth.close() }
        .task {
            var initial = true
            while !Task.isCancelled {
                do {
                    let current: [Linked] = try await store.api.get("api/accounts")
                    let report: Report = try await store.api.get("api/connections")
                    guard !Task.isCancelled else { return }
                    accounts = current; live = report.platforms.accounts ?? []; problem = ""
                    if initial { initial = false; selected = accounts.first?.id ?? "" }
                    if !pairing.isEmpty && selected.isEmpty {
                        struct Pair: Decodable { let accountId: String?; let expired: Bool? }
                        let pair: Pair = try await store.api.get("api/accounts/pair",query:[.init(name:"code", value:pairing)])
                        if let id = pair.accountId { selected = id }
                        if pair.expired == true { pairing = ""; feedback = "Code expired. Create a new code." }
                    }
                } catch { if !Task.isCancelled { problem = error.localizedDescription } }
                try? await Task.sleep(nanoseconds: 3_000_000_000)
            }
        }
        .alert("Remove this account?",isPresented: Binding(get:{remove != nil},set:{if !$0 {remove = nil}}),presenting:remove) { item in
            Button("Cancel",role:.cancel) {}
            Button("Remove",role:.destructive) { perform {
                try await store.api.write("api/accounts/" + item.id,[:],method:"DELETE")
                accounts.removeAll { $0.id == item.id }; selected = ""
            } }
        } message: { item in Text("Disconnect " + (item.label ?? item.platform) + "? Saved chats remain. Linking again requires sign-in.") }
    }

    private func perform(_ action: @escaping @MainActor () async throws -> Void) {
        guard !busy, !store.demo else { return }
        busy = true; feedback = ""
        Task {
            defer { busy = false }
            do { try await action(); await store.refresh() }
            catch { feedback = error.localizedDescription }
        }
    }

    @ViewBuilder private func existing(_ item: Linked) -> some View {
        let status = live.first { $0.accountId == item.id }
        Text(item.label ?? item.platform.capitalized).font(.title3.bold())
        Text(status?.detail ?? item.status).foregroundStyle(.secondary)
        if item.platform == "whatsapp" {
            if status?.state == "qr", let raw = status?.qr, raw.hasPrefix("data:image/png;base64,"),
               let data = Data(base64Encoded:String(raw.dropFirst(22))), let image = NSImage(data:data) {
                Image(nsImage:image).resizable().interpolation(.none).frame(width:205,height:205)
                Text("On your phone, open WhatsApp → Linked devices → Link a device.")
            }
            if status?.state != "ready" {
                Button("Refresh QR code") { perform { try await store.api.write("api/accounts/" + item.id + "/qr",[:]) } }
            }
        }
        if item.platform == "x" {
            SecureField("X Chat PIN", text:$secret)
            Toggle("Remember PIN on this Mac", isOn:$remember)
            Button("Unlock chats") { perform {
                defer { secret = "" }
                try await store.api.write("api/accounts/x/passcode",["accountId":item.id,"passcode":secret,"rememberPin":remember])
                feedback = "PIN submitted. Check the connection status above."
            } }.disabled(secret.count != 4 || !secret.allSatisfy(\.isNumber))
            Button("Forget saved PIN") { perform {
                var request = URLRequest(url:store.api.url("api/accounts/x/passcode",query:[.init(name:"accountId",value:item.id)]))
                request.httpMethod = "DELETE"
                let (data,response) = try await store.api.session.data(for:request)
                try store.api.validate(response,data); remember = false; feedback = "Saved PIN removed."
            } }
        }
        if let network = store.networks.first(where: { $0.accountId == item.id }) {
            Button("Resync this account",systemImage:"arrow.clockwise") { Task { await store.resync(network) } }
                .disabled(store.resyncing.contains(item.id))
            if let result = store.resyncFeedback[item.id] { Text(result).font(.caption) }
        }
        Divider()
        Button("Remove account",role:.destructive) { remove = item }
    }

    @ViewBuilder private var setup: some View {
        Text("Add account").font(.title3.bold())
        Picker("Platform",selection:$provider) {
            Text("WhatsApp").tag("whatsapp"); Text("Telegram").tag("telegram")
            Text("X").tag("x"); Text("Discord bot").tag("discord"); Text("Gmail").tag("gmail")
        }
        switch provider {
        case "whatsapp":
            Text("Prepare a QR code, then scan it with your phone.")
            Button("Link WhatsApp") { perform {
                struct Slot: Decodable { let id: String }
                let result: Slot = try await store.api.post("api/accounts",body:["platform":"whatsapp","reusePending":true])
                accounts = try await store.api.get("api/accounts"); selected = result.id
            } }
        case "telegram":
            if login.isEmpty {
                TextField("Phone including country code",text:$phone)
                DisclosureGroup("Telegram developer credentials if required") {
                    TextField("API ID",text:$apiId); SecureField("API hash",text:$apiHash)
                }
                Button("Send login code") { perform {
                    struct Login: Decodable { let loginId: String }
                    var body = ["phone":phone]
                    if !apiId.isEmpty { body["apiId"] = apiId; body["apiHash"] = apiHash }
                    let response: Login = try await store.api.post("api/telegram/login/start",body:body)
                    login = response.loginId; apiHash = ""
                } }.disabled(phone.isEmpty)
            } else {
                SecureField("Telegram login code",text:$secret)
                if needsPassword { SecureField("Two-step verification password", text:$password) }
                Button("Verify") { perform {
                    struct Login: Decodable { let needsPassword: Bool?; let accountId: String? }
                    var body = ["loginId":login,"code":secret]
                    if needsPassword { body["password"] = password }
                    let response: Login = try await store.api.post("api/telegram/login/verify",body:body)
                    needsPassword = response.needsPassword == true
                    if let id = response.accountId { accounts = try await store.api.get("api/accounts"); selected = id }
                } }
                Button("Start over") { reset() }
            }
        case "x":
            Text("For a new X account, enter the one-time code in the X connector extension. Existing accounts can unlock directly here.")
            Button("Create pairing code") { perform {
                struct Pair: Decodable { let code: String }
                let response: Pair = try await store.api.post("api/accounts/pair")
                pairing = response.code
            } }
            Text(pairing).font(.title.monospaced()).textSelection(.enabled)
        case "discord":
            SecureField("Discord bot token",text:$secret)
            Button("Connect bot") { perform {
                defer { secret = "" }
                try await store.api.write("api/accounts/discord/connect",["botToken":secret]); feedback = "Bot saved."
            } }.disabled(secret.isEmpty)
        default:
            Text("Authorize Gmail in the system sign-in window. Close it after Google confirms, then select your account here.")
            Button("Sign in with Google") {
                if !auth.begin(store.api.url("api/accounts/gmail/connect")) { feedback = "Couldn’t start Google sign-in." }
            }
        }
    }
}
