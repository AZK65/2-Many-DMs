import Foundation

enum DemoData {
    static let names = [("Maya Chen", "telegram", "Sounds good. See you there!", 2), ("Weekend plans", "whatsapp", "Nina: I’ll bring the coffee ☕", 4), ("Leo Martinez", "x", "Sent you the updated designs", 1), ("Studio team", "discord", "The new build looks great", 0), ("Sofia Laurent", "telegram", "That light is incredible", 0), ("Oliver Park", "whatsapp", "Let’s catch up tomorrow", 0)]
    static let chats: [Conversation] = names.enumerated().map { i, item in
        Conversation(id: "demo-\(i)", platform: item.1, unread: item.3,
                     lastMessageAt: ISO8601DateFormatter().string(from: Date().addingTimeInterval(Double(-i * 600))), lastMessage: item.2,
                     pinned: i == 0, hidden: false, archived: false, inboxCategory: "general", status: "open", isGroup: i == 1 || i == 3,
                     contact: Contact(name: item.0, handle: item.0.lowercased().replacingOccurrences(of: " ", with: ""), externalKey: i == 5 ? "whatsapp:15550101002@c.us" : nil), lastDirection: "in")
    }
    static let messages: [Message] = [
        message("1", "Hey! Did you get a chance to look at the space?", "in", -2400),
        message("2", "I did. The big windows and all that natural light are perfect.", "out", -2340),
        message("3", "Exactly what I was thinking. Somewhere we can slow down and make things.", "in", -2100),
        message("4", "How about Saturday morning? We can grab a coffee first.", "out", -1200),
        message("5", "10 works for me. There’s a little place around the corner.", "in", -1100),
        message("6", "Perfect. I’ll bring the camera 📷", "out", -900),
        photo,
        voice,
        message("7", "Sounds good, @sofialaurent. See you there!", "in", -60)
    ]
    static func message(_ id: String, _ body: String, _ direction: String, _ offset: TimeInterval) -> Message {
        Message(id: "demo-message-" + id, body: body, direction: direction, createdAt: ISO8601DateFormatter().string(from: Date().addingTimeInterval(offset)), deliveryStatus: direction == "out" ? "sent" : nil)
    }
    static let members = [NativeMember(id: "nina", name: "Nina Patel", handle: "@ninapatel", externalKey: "whatsapp:15550101001@c.us"), NativeMember(id: "oliver", name: "Oliver Park", handle: "@oliverpark", externalKey: "whatsapp:15550101002@c.us")]
    static var photo: Message { var result = message("photo", "Here’s the spot 📷", "in", -180); result.mediaType = "image"; result.mediaName = "Saturday view"; return result }
    static var voice: Message { var result = message("voice", "", "in", -120); result.mediaType = "audio"; result.mediaName = "Voice note"; return result }
    static func messagesFor(_ id: String) -> [Message] {
        if id == "demo-0" { return messages }
        if id == "demo-1" { return [photo, voice, message("nina-chat", "@15550101002 can you bring the camera?", "in", -60)].enumerated().map { index, item in
            var row = item; let member = members[index % 2]; row.senderName = member.name; row.senderContactId = member.id
            row.mentionNames = ["15550101002": "Oliver Park"]; row.mentionTargets = ["15550101002": "15550101002@c.us"]; return row
        } }
        return [message(id, chats.first { $0.id == id }?.lastMessage ?? "", "in", -60)]
    }
    static var shared: SharedContent {
        var photo = message("sample-photo", "", "in", -7200); photo.mediaType = "image"; photo.mediaName = "Sample landscape"
        return SharedContent(pinned: [], media: [photo], links: [SharedLink(id: "sample-link", messageId: "demo-message-1", url: "https://example.com/studio", body: "Studio inspiration", createdAt: photo.createdAt)])
    }
    static let networks = [NetworkStatus(id: "telegram", name: "Telegram", state: "ready", detail: "Live messages connected", accountId: "demo-telegram"), NetworkStatus(id: "whatsapp", name: "WhatsApp", state: "ready", detail: "Live messages connected", accountId: "demo-whatsapp"), NetworkStatus(id: "x", name: "X", state: "ready", detail: "Older history restoring in the background", accountId: "demo-x")]
}
