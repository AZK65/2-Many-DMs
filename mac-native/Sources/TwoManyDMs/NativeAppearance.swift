import SwiftUI
import AppKit

enum ChatColour: String, CaseIterable, Identifiable {
    case system = "Default", blue = "Blue", teal = "Teal", purple = "Purple", rose = "Rose", orange = "Orange"
    var id: String { rawValue }
    var native: NSColor {
        switch self {
        case .system, .blue: return .systemBlue
        case .teal: return .systemTeal
        case .purple: return .systemPurple
        case .rose: return .systemPink
        case .orange: return .systemOrange
        }
    }
    var fill: Color { Color(nsColor: native) }
    var bubble: Color {
        let shade = self == .teal ? 0.45 : self == .orange ? 0.4 : 0.24
        return Color(nsColor: native.blended(withFraction: shade, of: .black) ?? native)
    }
    func text(in scheme: ColorScheme) -> Color {
        self == .system ? .primary : Color(nsColor: native.blended(withFraction: scheme == .dark ? 0.3 : 0.52, of: scheme == .dark ? .white : .black) ?? native)
    }
    static func forPerson(_ key: String) -> ChatColour {
        let colours: [ChatColour] = [.blue, .teal, .purple, .rose, .orange]
        return colours[key.utf8.reduce(0) { ($0 * 31 + Int($1)) % colours.count }]
    }
}

struct PersonBubble: View {
    @EnvironmentObject var store: InboxStore
    let name: String
    let identity: String
    let avatarURL: String?
    var size: CGFloat = 28
    private var initials: String { name.split(separator: " ").prefix(2).compactMap(\.first).map(String.init).joined().uppercased() }
    var body: some View {
        Circle().fill(ChatColour.forPerson(identity).bubble)
            .overlay(Text(initials.isEmpty ? "?" : initials).font(.system(size: size * 0.32, weight: .semibold)).foregroundStyle(.white))
            .overlay { if let url = store.api.localMediaURL(avatarURL) { LocalPhoto(url: url, avatar: true).clipShape(Circle()) } }
            .frame(width: size, height: size).accessibilityLabel(name)
    }
}

struct NativeMessageText: View {
    let message: Message
    let platform: String
    private var content: AttributedString {
        let body = message.body
        guard let pattern = try? NSRegularExpression(pattern: "(?<![\\w@/])@[A-Za-z0-9_]{1,32}(?![\\w@])") else { return AttributedString(body) }
        let source = body as NSString
        var result = AttributedString(), position = 0
        for match in pattern.matches(in: body, range: NSRange(location: 0, length: source.length)) {
            result.append(AttributedString(source.substring(with: NSRange(location: position, length: match.range.location - position))))
            let token = source.substring(with: match.range), key = String(token.dropFirst())
            var part = AttributedString(message.mentionNames?[key].map { "@" + $0 } ?? token)
            let member = NativeMember(id: token, name: token, handle: token)
            let target = platform == "whatsapp" ? message.mentionTargets?[key] : member.choice(platform: platform)?.target
            if let target, ["whatsapp", "telegram", "x"].contains(platform) {
                var link = URLComponents(); link.scheme = "tmd-mention"; link.host = "person"; link.queryItems = [.init(name: "target", value: target)]
                part.link = link.url
                part.foregroundColor = message.outgoing ? .white : .accentColor
                part.underlineStyle = .single
            }
            part.font = .system(size: 16, weight: .semibold)
            result.append(part); position = NSMaxRange(match.range)
        }
        result.append(AttributedString(source.substring(from: position)))
        return result
    }
    var body: some View { Text(content).font(.system(size: 16)).textSelection(.enabled).fixedSize(horizontal: false, vertical: true) }
}
