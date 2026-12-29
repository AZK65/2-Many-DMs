import Foundation

func phoneDigits(_ input: String) -> String? {
    guard input.allSatisfy({ $0.isNumber || "+ ().-".contains($0) }) else { return nil }
    let digits = input.filter { $0.isNumber }
    return digits.count >= 3 ? digits : nil
}

struct Contact: Codable, Equatable {
    var name: String
    var handle: String
    var avatarUrl: String?
    var email: String?
    var phone: String?
    var company: String?
    var externalKey: String?
    var id: String?
}

struct Account: Codable, Equatable {
    var id: String
    var label: String?
    var driver: String?
    var status: String
}

struct Conversation: Codable, Identifiable, Equatable {
    var id: String
    var platform: String
    var unread: Int
    var lastMessageAt: String
    var lastMessage: String?
    var pinned: Bool
    var hidden: Bool
    var archived: Bool
    var inboxCategory: String
    var status: String
    var isGroup: Bool
    var contact: Contact
    var account: Account?
    var lastDirection: String?
    var previewOnly: Bool?
    var translationEnabled: Bool?
    var folderIds: [String]?
    var todo: Bool?
    var todoCompleted: Bool?
    var todoNote: String?
    var translationLanguageName: String?
    var name: String { contact.name.isEmpty ? contact.handle : contact.name }
    var network: String { platform == "x" ? "X" : platform == "whatsapp" ? "WhatsApp" : platform.capitalized }
    var initials: String { name.split(separator: " ").prefix(2).compactMap(\.first).map(String.init).joined().uppercased() }
    var date: Date { parseDate(lastMessageAt) }
}

struct Message: Codable, Identifiable, Equatable {
    var id: String
    var body: String
    var direction: String
    var createdAt: String
    var externalKey: String?
    var senderName: String?
    var mediaType: String?
    var mediaUrl: String?
    var mediaName: String?
    var deliveryStatus: String?
    var deliveryError: String?
    var replyPreview: String?
    var replySender: String?
    var deletedAt: String?
    var editedAt: String?
    var originalBody: String?
    var translatedBody: String?
    var pinnedAt: String?
    var replyToExternalKey: String?
    var reactions: [Reaction]?
    var senderContactId: String?
    var senderHandle: String?
    var senderExternalKey: String?
    var senderAvatarUrl: String?
    var mentionNames: [String: String]?
    var mentionTargets: [String: String]?
    var outgoing: Bool { direction == "out" }
    var senderIdentity: String? { senderContactId ?? senderExternalKey ?? senderHandle ?? senderName }
    var date: Date { parseDate(createdAt) }
    var preview: Bool { externalKey?.contains(":preview:") == true }
    var uncertain: Bool { ["unconfirmed", "pending"].contains(deliveryStatus ?? "") }
}

struct Reaction: Codable, Equatable { var emoji: String; var count: Int; var who: [String]? }

struct MessagePage: Decodable {
    var messages: [Message]; var hasMore: Bool
    var deliveries: [Message]?
    var missingObservedIds: [String]?
}
struct ConversationUpdate: Decodable {
    var id: String; var unread: Int; var lastMessageAt: String; var lastMessage: String?
    var archived: Bool; var inboxCategory: String; var status: String; var lastDirection: String?; var previewOnly: Bool?
    func applying(to previous: Conversation) -> Conversation {
        var next = previous
        next.unread = unread; next.lastMessageAt = lastMessageAt; next.lastMessage = lastMessage
        next.archived = archived; next.inboxCategory = inboxCategory; next.status = status
        next.lastDirection = lastDirection; next.previewOnly = previewOnly
        return next
    }
}
struct SendEnvelope: Decodable { var message: Message?; var error: String?; var pending: Bool? }
struct SearchHit: Decodable, Identifiable { var id: String; var conversationId: String; var body: String; var createdAt: String }
struct SearchPage: Decodable { var results: [SearchHit]; var hasMore: Bool? }
struct NetworkStatus: Identifiable, Equatable { var id: String; var name: String; var state: String; var detail: String; var accountId: String? = nil }
struct ConnectorResyncResult: Decodable {
    var resync: Progress?
    struct Progress: Decodable { var accountId: String; var phase: String; var busy: Bool; var message: String }
}
func networkStatuses(from data: Data, now: Date = Date()) -> [NetworkStatus]? {
    guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any], let platforms = root["platforms"] as? [String: Any] else { return nil }
    let accounts = platforms["accounts"] as? [[String: Any]] ?? []
    let values = accounts.isEmpty ? ["telegram", "whatsapp", "x", "discord", "gmail"].compactMap { platforms[$0] as? [String: Any] } : accounts
    return values.compactMap { value in
        guard let platform = value["platform"] as? String, let state = value["state"] as? String else { return nil }
        let accountId = value["accountId"] as? String
        let sync = value["sync"] as? [String: Any]
        let retry = (sync?["retryAt"] as? Double).map { Date(timeIntervalSince1970: $0 / 1000) > now } ?? false
        let queued = sync?["pendingChats"] as? Int ?? 0
        let detail = retry ? "Waiting for platform retry" : queued > 0 ? "\(queued) chats restoring older history" : (value["detail"] as? String ?? "")
        let platformName = platform == "x" ? "X" : platform == "whatsapp" ? "WhatsApp" : platform.capitalized
        let label = (value["label"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let name = label.isEmpty ? platformName : label.lowercased().hasPrefix(platformName.lowercased()) ? label : "\(platformName) · \(label)"
        return NetworkStatus(id: accountId ?? platform, name: name, state: state, detail: detail, accountId: accountId)
    }
}
struct SharedContent: Decodable {
    var pinned: [Message]
    var media: [Message]
    var links: [SharedLink]
    var photos: [Message] { media.filter { $0.deletedAt == nil && ["image", "sticker"].contains($0.mediaType ?? "") } }
    var files: [Message] { media.filter { $0.deletedAt == nil && !["image", "sticker"].contains($0.mediaType ?? "") } }
}
struct SharedLink: Decodable, Identifiable {
    var id: String
    var messageId: String
    var url: String
    var body: String
    var createdAt: String
    var safeURL: URL? {
        guard let parsed = URL(string: url), ["http", "https"].contains(parsed.scheme?.lowercased() ?? ""),
              parsed.host != nil, parsed.user == nil, parsed.password == nil else { return nil }
        return parsed
    }
}

private enum NativeDates {
    static let lock = NSLock()
    static let cache: NSCache<NSString, NSDate> = { let cache = NSCache<NSString, NSDate>(); cache.countLimit = 20000; return cache }()
    static let fractional: ISO8601DateFormatter = { let parser = ISO8601DateFormatter(); parser.formatOptions = [.withInternetDateTime, .withFractionalSeconds]; return parser }()
    static let seconds: ISO8601DateFormatter = { let parser = ISO8601DateFormatter(); parser.formatOptions = [.withInternetDateTime]; return parser }()
}
func parseDate(_ value: String) -> Date {
    if let cached = NativeDates.cache.object(forKey: value as NSString) { return cached as Date }
    NativeDates.lock.lock(); defer { NativeDates.lock.unlock() }
    let date = NativeDates.fractional.date(from: value) ?? NativeDates.seconds.date(from: value) ?? .distantPast
    NativeDates.cache.setObject(date as NSDate, forKey: value as NSString)
    return date
}

func sortedConversations(_ chats: [Conversation]) -> [Conversation] {
    // Parse once per chat, outside the sort comparator. The original formatter
    // allocation in every comparison blocked large real inboxes on startup.
    chats.map { (chat: $0, date: $0.date) }.sorted {
        if $0.chat.pinned != $1.chat.pinned { return $0.chat.pinned }
        if $0.date != $1.date { return $0.date > $1.date }
        return $0.chat.id < $1.chat.id
    }.map(\.chat)
}

func mergeMessages(_ existing: [Message], _ incoming: [Message]) -> [Message] {
    var byID: [String: Message] = [:], order: [String] = []
    for candidate in existing + incoming {
        var message = candidate
        if let prior = byID[message.id] {
            if prior.deletedAt != nil || (prior.editedAt != nil && parseDate(prior.editedAt!) > parseDate(message.editedAt ?? "")) || (nativeXKey(prior.externalKey) && message.preview) { continue }
            if message.outgoing && (["pending", "sending"].contains(message.deliveryStatus ?? "")) && ["sent", "failed", "unconfirmed"].contains(prior.deliveryStatus ?? "") {
                message.deliveryStatus = prior.deliveryStatus; message.deliveryError = prior.deliveryError; message.externalKey = prior.externalKey
            }
            if prior.mediaUrl != nil && message.mediaUrl == nil && prior.body == message.body { message.mediaUrl = prior.mediaUrl; message.mediaType = prior.mediaType; message.mediaName = prior.mediaName }
        } else { order.append(message.id) }
        byID[message.id] = message
    }
    return order.compactMap { byID[$0] }.enumerated().sorted { $0.element.date == $1.element.date ? $0.offset < $1.offset : $0.element.date < $1.element.date }.map(\.element)
}

func nativeXKey(_ key: String?) -> Bool { (key ?? "").range(of: "^x:(?:[a-f0-9]{8}-[a-f0-9-]{27}|[0-9]{10,})$", options: [.regularExpression, .caseInsensitive]) != nil }
func normalizedXText(_ text: String) -> String {
    text.replacingOccurrences(of: "\\bhttps?://(?=[a-z0-9.-]+\\.[a-z]{2,}\\b)", with: "", options: [.regularExpression, .caseInsensitive])
        .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression).trimmingCharacters(in: .whitespacesAndNewlines)
}
func previewMatches(_ preview: String, _ full: String, senderNames: [String?] = []) -> Bool {
    if senderNames.compactMap({ $0 }).filter({ !$0.isEmpty }).contains(where: { name in
        let prefix = "\(name): "
        return previewMatches(preview, prefix + full) || (preview.hasPrefix(prefix) && previewMatches(String(preview.dropFirst(prefix.count)), full))
    }) { return true }
    let short = normalizedXText(preview), complete = normalizedXText(full)
    if short == complete { return true }
    let prefix = short.replacingOccurrences(of: "(?:…|\\.{3})$", with: "", options: .regularExpression).trimmingCharacters(in: .whitespaces)
    if prefix != short && prefix.count >= 24 && complete.hasPrefix(prefix) { return true }
    guard short.count >= 24, complete.count > short.count else { return false }
    return [full.trimmingCharacters(in: .whitespacesAndNewlines), complete].contains { text in
        normalizedXText(String(text.unicodeScalars.prefix(200))) == short || normalizedXText(String(decoding: text.utf16.prefix(200), as: UTF16.self)) == short
    }
}
func typingPreview(_ body: String) -> Bool {
    body.trimmingCharacters(in: .whitespacesAndNewlines).range(of: "^(?:[^\\n:]{1,100}\\n)?(?:(?:[^\\n:]{1,100} )?is )?(?:typing|recording audio)\\s*[.…]*$", options: [.regularExpression, .caseInsensitive]) != nil
}
func projectMessages(_ raw: [Message], platform: String) -> [Message] {
    let rows = mergeMessages([], raw)
    guard platform == "x" else { return rows }
    func plain(_ message: Message) -> Bool { message.preview && !message.id.hasPrefix("client_") && !message.body.isEmpty && message.mediaType == nil && message.mediaUrl == nil && message.pinnedAt == nil && message.originalBody == nil && message.translatedBody == nil && (message.reactions?.isEmpty ?? true) && message.replyToExternalKey == nil }
    let natives = rows.filter { nativeXKey($0.externalKey) }
    var previous: [String: Message] = [:]
    return rows.filter { message in
        if plain(message) {
            if typingPreview(message.body) { return false }
            let sameDirection = natives.filter { $0.direction == message.direction }
            let matches = sameDirection.filter { (($0.mediaType == nil && $0.mediaUrl == nil) || $0.body.trimmingCharacters(in: .whitespacesAndNewlines).count >= 24) && (message.senderContactId == nil || $0.senderContactId == nil || message.senderContactId == $0.senderContactId) && previewMatches(message.body, $0.body, senderNames: [$0.senderName, $0.senderHandle]) }
            let anchor = sameDirection.last { $0.date <= message.date } ?? sameDirection.first { $0.date <= message.date.addingTimeInterval(130) }
            if Set(matches.map { "\($0.senderIdentity ?? ""):\(normalizedXText($0.body))" }).count == 1, let anchor, matches.contains(where: { $0.id == anchor.id }) { return false }
            if let prior = previous[message.direction], plain(prior), normalizedXText(prior.body) == normalizedXText(message.body) { return false }
        }
        previous[message.direction] = message
        return true
    }
}

enum InboxFilter: String, CaseIterable, Identifiable {
    case all = "All", reply = "Reply", unread = "Unread", requests = "Requests"
    var id: Self { self }
    func includes(_ conversation: Conversation) -> Bool {
        guard !conversation.hidden, !conversation.archived else { return false }
        switch self {
        case .reply: return conversation.inboxCategory != "spam" && conversation.lastDirection == "in"
            && !(conversation.platform == "telegram" && conversation.isGroup && conversation.contact.handle == "Channel")
        case .all: return conversation.inboxCategory != "spam"
        case .unread: return conversation.unread > 0 && conversation.inboxCategory != "spam"
        case .requests: return conversation.inboxCategory == "spam"
        }
    }
}

enum ClientError: LocalizedError {
    case invalidAddress, response(String), transport
    var errorDescription: String? {
        switch self {
        case .invalidAddress: return "Use a local address such as http://127.0.0.1:3000. Remote accounts are managed in the full workspace."
        case .response(let message): return message
        case .transport: return "The local service could not be reached. Start 2ManyDMs, then retry."
        }
    }
}

func localServiceURL(_ value: String) throws -> URL {
    guard let url = URL(string: value), ["http", "https"].contains(url.scheme ?? ""),
          ["localhost", "127.0.0.1", "[::1]", "::1"].contains(url.host ?? ""),
          url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
          url.path.isEmpty || url.path == "/" else { throw ClientError.invalidAddress }
    return url
}

// Persist in-flight identities before dispatch. A restart must not turn an
// unknown delivery into a fresh send with a second identity.
struct NativeSendAttempt: Codable, Equatable {
    var id: String
    var body: String
}
struct NativeDraftState: Codable {
    var drafts: [String: String]
    var attempts: [String: NativeSendAttempt]
    var mentions: [String: [NativeMentionChoice]]? = nil
}

struct NativeMember: Decodable, Identifiable {
    var id: String; var name: String; var handle: String; var externalKey: String?; var avatarUrl: String?
    func choice(platform: String) -> NativeMentionChoice? {
        if platform == "whatsapp", let externalKey, externalKey.hasPrefix("whatsapp:") {
            let target = String(externalKey.dropFirst(9))
            guard target.range(of: "^\\d+@(?:c\\.us|s\\.whatsapp\\.net|lid)$", options: .regularExpression) != nil else { return nil }
            return NativeMentionChoice(target: target, token: "@" + target.components(separatedBy: "@")[0], name: name)
        }
        let username = handle.hasPrefix("@") ? String(handle.dropFirst()) : handle
        let pattern = platform == "telegram" ? "^[A-Za-z][A-Za-z0-9_]{4,31}$" : "^[A-Za-z0-9_]{1,15}$"
        guard ["telegram", "x"].contains(platform), username.range(of: pattern, options: .regularExpression) != nil else { return nil }
        return NativeMentionChoice(target: "@" + username, token: "@" + username, name: name)
    }
}
struct NativeMentionChoice: Codable, Equatable { var target: String; var token: String; var name: String }
struct NativeMentionQuery: Equatable { var range: NSRange; var query: String }
func nativeMentionQuery(_ text: String, selection: NSRange) -> NativeMentionQuery? {
    let string = text as NSString
    guard selection.length == 0, selection.location >= 0, selection.location <= string.length else { return nil }
    let prefix = string.substring(to: selection.location) as NSString
    guard let regex = try? NSRegularExpression(pattern: "(?:^|\\s)@([^\\s@]*)$"),
          let match = regex.firstMatch(in: prefix as String, range: NSRange(location: 0, length: prefix.length)) else { return nil }
    let queryRange = match.range(at: 1)
    return NativeMentionQuery(range: NSRange(location: queryRange.location - 1, length: queryRange.length + 1), query: prefix.substring(with: queryRange))
}
func activeMentionChoices(_ text: String, choices: [NativeMentionChoice]) -> [NativeMentionChoice] {
    choices.filter { text.range(of: "(?<![\\w@])" + NSRegularExpression.escapedPattern(for: $0.token) + "(?!\\w)", options: .regularExpression) != nil }
}

struct NativeCachedChat {
    var messages: [Message]
    var hasMore: Bool
}
struct NativeChatCache {
    private var values: [String: NativeCachedChat] = [:]
    private var order: [String] = []
    let capacity: Int
    let messageLimit: Int
    init(capacity: Int = 12, messageLimit: Int = 750) {
        self.capacity = max(1, capacity); self.messageLimit = max(1, messageLimit)
    }
    mutating func store(_ id: String, messages: [Message], hasMore: Bool) {
        guard !messages.isEmpty else { return }
        values[id] = NativeCachedChat(messages: Array(messages.suffix(messageLimit)), hasMore: hasMore || messages.count > messageLimit)
        touch(id)
        while order.count > capacity { values.removeValue(forKey: order.removeFirst()) }
    }
    mutating func take(_ id: String) -> NativeCachedChat? {
        guard let cached = values[id] else { return nil }
        touch(id); return cached
    }
    mutating func remove(_ id: String) { values.removeValue(forKey: id); order.removeAll { $0 == id } }
    private mutating func touch(_ id: String) { order.removeAll { $0 == id }; order.append(id) }
}

func messagesAreGrouped(_ earlier: Message, _ later: Message) -> Bool {
    earlier.direction == later.direction &&
    earlier.senderIdentity == later.senderIdentity &&
    later.date.timeIntervalSince(earlier.date) >= 0 && later.date.timeIntervalSince(earlier.date) < 300 &&
    Calendar.current.isDate(earlier.date, inSameDayAs: later.date)
}
