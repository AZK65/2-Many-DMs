import SwiftUI

struct OutreachActivity: Decodable {
    struct Reply: Decodable { let preview: String }
    var replies: [String: Reply] = [:]
    var receipts: [String: String] = [:]
}

struct FollowStep: Codable, Equatable {
    var days: Int
    var text: String
}

struct CampaignEditor: View {
    typealias Campaign = CampaignPage.Campaign
    typealias Recipient = Campaign.Recipient
    @EnvironmentObject var store: InboxStore
    @Environment(\.dismiss) var dismiss
    @State var campaign: Campaign
    let senders: [CampaignPage.Sender]
    @State private var draft = ""
    @State private var steps: [FollowStep] = []
    @State private var phone = ""
    @State private var sender = ""
    @State private var status = ""
    @State private var inFlight = false
    @State private var confirm = false
    @State private var blocked = Set<String>()
    @State private var activeStep = 0
    @State private var source = ""
    @State private var query = ""

    private var dirty: Bool { draft != campaign.draft || steps != (campaign.followUps ?? []) }
    private var recipient: Recipient? { campaign.recipients.first { $0.phone == phone } }
    private var audience: [Recipient] {
        campaign.recipients.filter { query.isEmpty || ($0.phone + " " + $0.label).localizedCaseInsensitiveContains(query) }
    }
    private func render(_ text: String, _ item: Recipient) -> String {
        guard let p = item.people.first else { return text }
        let site = p.sites?.max { ($0.visits ?? -1) < ($1.visits ?? -1) }
        let host = site.flatMap { URL(string: $0.url.contains("://") ? $0.url : "https://" + $0.url)?.host }
        let fields = ["firstName": p.name?.split(whereSeparator: { $0.isWhitespace }).first.map(String.init),
                      "name": p.name, "company": p.company, "email": p.emails?.first,
                      "website": host?.replacingOccurrences(of: "^www\\.", with: "", options: .regularExpression),
                      "event": p.events?.formatted(.list(type: .and).locale(Locale(identifier: "en_US")))]
        return fields.reduce(text.trimmingCharacters(in: .whitespacesAndNewlines)) { result, entry in
            guard let value = entry.value, !value.isEmpty else { return result }
            return result.replacingOccurrences(of: "{{" + entry.key + "}}", with: value)
        }
    }
    private var canSend: Bool {
        guard let item = recipient, !dirty, !inFlight, !sender.isEmpty, !blocked.contains(phone),
              item.stage == "ready", item.attempt == nil, (item.hold ?? "").isEmpty,
              item.permission?.source.isEmpty == false, item.people.count == 1 else { return false }
        return ([draft] + steps.map(\.text)).allSatisfy {
            let text = render($0,item)
            return !text.isEmpty && !text.contains("{{") && !text.contains("}}") && text.count <= 4096
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text(campaign.name).font(.title2.bold()).lineLimit(1)
                Spacer()
                Button("Close") { dismiss() }.keyboardShortcut(.cancelAction)
            }
            HStack(alignment: .top, spacing: 20) {
                VStack(alignment: .leading) {
                    TextField("Filter recipients", text: $query)
                    List(audience, selection: Binding<String?>(get: { phone }, set: { phone = $0 ?? ""; source = ""; status = "" })) { item in
                        VStack(alignment: .leading) {
                            Text(item.label.isEmpty ? item.phone : item.label).lineLimit(1)
                            Text(item.stage.capitalized).font(.caption).foregroundStyle(.secondary)
                        }.tag(item.phone)
                    }.frame(width: 185)
                }
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        Text("WhatsApp sequence").font(.headline)
                        TextEditor(text: $draft).font(.body).frame(height: 80).onTapGesture { activeStep = 0 }
                        ForEach(steps.indices, id: \.self) { i in
                            HStack {
                                Stepper("If no reply after \(steps[i].days) days", value: $steps[i].days, in: 1...14)
                                Button("Remove") { activeStep = 0; steps.remove(at: i) }
                            }
                            TextEditor(text: $steps[i].text).font(.body).frame(height: 54).onTapGesture { activeStep = i + 1 }
                        }
                        HStack {
                            Menu("Personalize") {
                                ForEach(["firstName","name","event","company","website","email"],id: \.self) { key in
                                    Button("{{" + key + "}}") {
                                        let token = "{{" + key + "}}"
                                        if activeStep == 0 { draft += token } else { steps[activeStep-1].text += token }
                                    }
                                }
                            }
                            Button("Add follow-up") { steps.append(.init(days: 2,text: "")); activeStep = steps.count }.disabled(steps.count >= 2)
                        }
                        Divider()
                        if let item = recipient {
                            Text("Preview · " + item.phone).font(.headline)
                            ForEach(Array(([draft] + steps.map(\.text)).enumerated()),id: \.offset) { _, text in
                                Text(render(text,item)).textSelection(.enabled).padding(10).background(.quaternary, in: RoundedRectangle(cornerRadius: 12))
                            }
                            if !(item.hold ?? "").isEmpty { Text(item.hold ?? "").foregroundStyle(.orange) }
                            else if item.stage == "review" && item.attempt == nil && item.people.count == 1 {
                                TextField("Recorded opt-in source",text: $source)
                                Button("Record opt-in") { Task { await apply("status", ["phone": phone, "stage":"ready","source":source]) } }.disabled(source.trimmingCharacters(in: .whitespaces).isEmpty || dirty)
                            }
                            if item.sequence?.status == "waiting" {
                                Button("Stop follow-ups") { Task { await apply("stopFollowUps", ["phone":phone]) } }.disabled(dirty)
                            }
                        }
                        Picker("From", selection: $sender) {
                            Text("Choose account").tag("")
                            ForEach(senders) { Text($0.label ?? "WhatsApp").tag($0.id) }
                        }
                    }.padding(.horizontal, 4)
                }
            }
            if !status.isEmpty { Text(status).foregroundStyle(.secondary) }
            HStack {
                Text(dirty ? "Save before sending" : "Replies stop follow-ups").font(.caption)
                Spacer()
                Button("Save sequence") { Task { await apply("draft",["draft":draft,"followUps":steps.map { ["days":$0.days,"text":$0.text] as [String:Any] }]) } }
                    .disabled(!dirty || steps.contains { $0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty })
                Button("Review send") { confirm = true }.disabled(!canSend)
            }
        }.padding(20).frame(width: 690,height: 540).disabled(inFlight).interactiveDismissDisabled()
        .onAppear { draft = campaign.draft; steps = campaign.followUps ?? []; phone = campaign.recipients.first?.phone ?? ""; if senders.count == 1 { sender = senders[0].id } }
        .onChange(of: query) { _,_ in if !audience.contains(where: { $0.phone == phone }) { phone = audience.first?.phone ?? ""; source = "" } }
        .alert("Send to " + phone + "?",isPresented: $confirm) {
            Button("Cancel",role:.cancel) {}
            Button("Send now") {
                guard canSend, let item = recipient else { return }
                let payload: [String:Any] = ["accountId":sender,"phone":phone,"message":render(draft,item),"confirmed":true,
                    "followUps":steps.map { ["days":$0.days, "text":render($0.text,item)] as [String:Any] }]
                blocked.insert(phone)
                Task { await apply("send",payload) }
            }
        } message: { Text("One WhatsApp message now and \(steps.count) follow-ups if they don’t reply.") }
    }

    private func apply(_ action: String, _ values: [String:Any]) async {
        guard !inFlight else { return }
        inFlight = true
        defer { inFlight = false }
        do {
            var body = values
            body["action"] = action
            body["revision"] = campaign.revision
            let data = try await store.api.write("api/outreach",body)
            let page: CampaignPage
            if action == "send" { page = try await store.api.get("api/outreach") }
            else { page = try JSONDecoder().decode(CampaignPage.self,from:data) }
            if let updated = page.campaign { campaign = updated }
            status = action == "send" ? "Delivery: " + (recipient?.stage ?? "unknown") : "Saved"
        } catch { status = error.localizedDescription + (action == "send" ? " Check delivery in the chat before trying again." : "") }
    }
}
