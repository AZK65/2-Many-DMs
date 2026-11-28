import SwiftUI
import AppKit
import AVFoundation

enum SampleMedia {
    static func audio() -> Data {
        // Quiet, synthetic two-second tone for the isolated design preview.
        let samples = 32000, size = samples * 2
        var data = Data("RIFF".utf8)
        func number<T: FixedWidthInteger>(_ number: T) { var value = number.littleEndian; withUnsafeBytes(of: &value) { data.append(contentsOf: $0) } }
        number(UInt32(36 + size)); data.append(Data("WAVEfmt ".utf8)); number(UInt32(16)); number(UInt16(1)); number(UInt16(1))
        number(UInt32(16000)); number(UInt32(32000)); number(UInt16(2)); number(UInt16(16)); data.append(Data("data".utf8)); number(UInt32(size))
        for index in 0..<samples { number(Int16(200 * sin(Double(index) * 2 * .pi * 440 / 16000))) }
        return data
    }
    @MainActor static func image() -> NSImage {
        let image = NSImage(size: NSSize(width: 900, height: 600)); image.lockFocus()
        NSColor.systemTeal.setFill(); NSRect(x: 0, y: 0, width: 900, height: 600).fill()
        NSColor.systemIndigo.setFill()
        let mountain = NSBezierPath(); mountain.move(to: .zero); mountain.line(to: NSPoint(x: 340, y: 460)); mountain.line(to: NSPoint(x: 630, y: 40)); mountain.line(to: NSPoint(x: 780, y: 290)); mountain.line(to: NSPoint(x: 900, y: 0)); mountain.close(); mountain.fill()
        NSColor.white.setFill(); NSBezierPath(ovalIn: NSRect(x: 690, y: 440, width: 90, height: 90)).fill()
        image.unlockFocus(); return image
    }
}

@MainActor final class PhotoLoader: ObservableObject {
    @Published var image: NSImage?
    @Published var error: String?
    @Published var loading = false
    private static let cache: NSCache<NSString, NSImage> = { let cache = NSCache<NSString, NSImage>(); cache.totalCostLimit = 64 * 1024 * 1024; return cache }()
    func load(_ message: Message, store: InboxStore, recover: Bool = false) async {
        if store.demo { image = SampleMedia.image(); return }
        let key = (store.serviceAddress + "|" + message.id + "|" + (message.mediaUrl ?? "")) as NSString
        if !recover, let cached = Self.cache.object(forKey: key) { image = cached; return }
        loading = true; error = nil
        do {
            let data = try await store.api.mediaData(message, recover: recover)
            guard !Task.isCancelled else { return }
            guard let decoded = NSImage(data: data) else { throw ClientError.response("This image could not be opened.") }
            image = decoded; Self.cache.setObject(decoded, forKey: key, cost: max(data.count, Int(decoded.size.width * decoded.size.height * 4)))
        } catch { if !Task.isCancelled { self.error = error.localizedDescription } }
        loading = false
    }
}

struct PhotoThumbnail: View {
    @EnvironmentObject var store: InboxStore
    let message: Message
    @StateObject private var loader = PhotoLoader()
    var body: some View {
        Group {
            if let image = loader.image { Image(nsImage: image).resizable().aspectRatio(contentMode: .fit) }
            else {
                VStack(spacing: 8) {
                    Image(systemName: "photo").font(.title2)
                    Text(loader.loading ? "Loading photo…" : "Open photo").font(.caption)
                }.frame(minWidth: 160, minHeight: 100).foregroundStyle(.secondary)
            }
        }.task(id: message.mediaUrl) { if message.mediaUrl != nil || store.demo { await loader.load(message, store: store) } }
    }
}

struct PhotoLightbox: View {
    @EnvironmentObject var store: InboxStore
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let message: Message
    @StateObject private var loader = PhotoLoader()
    @State private var zoom: CGFloat = 1
    @State private var gestureZoom: CGFloat = 1
    var body: some View {
        VStack(spacing: 0) {
            HStack {
                VStack(alignment: .leading, spacing: 3) {
                    Text(message.mediaName ?? "Photo").font(.headline).lineLimit(1)
                    Text(message.date.formatted(date: .abbreviated, time: .shortened)).font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                Button { dismiss() } label: { Image(systemName: "xmark").frame(width: 28, height: 28) }.buttonStyle(.borderless).keyboardShortcut(.cancelAction).accessibilityLabel("Close photo")
            }.padding(16)
            GeometryReader { area in
                if let image = loader.image {
                    ScrollView([.horizontal, .vertical]) {
                        Image(nsImage: image).resizable().aspectRatio(contentMode: .fit)
                            .frame(width: area.size.width * zoom, height: area.size.height * zoom)
                            .accessibilityLabel(message.mediaName ?? "Shared photo")
                    }.background(.black.opacity(0.9))
                        .gesture(MagnificationGesture().onChanged { zoom = min(4, max(1, gestureZoom * $0)) }.onEnded { _ in gestureZoom = zoom })
                        .onTapGesture(count: 2) { setZoom(zoom == 1 ? 2 : 1) }
                } else {
                    VStack(spacing: 16) {
                        if loader.loading { ProgressView("Opening photo…") }
                        else { Text(loader.error ?? "Photo unavailable").multilineTextAlignment(.center); Button("Retry download") { Task { await loader.load(message, store: store, recover: true) } } }
                    }.padding(24).frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            HStack(spacing: 20) {
                Button { setZoom(max(1, zoom - 0.5)) } label: { Image(systemName: "minus.magnifyingglass") }.disabled(zoom <= 1).accessibilityLabel("Zoom out")
                Button(zoom == 1 ? "Fit" : "\(Int(zoom * 100))%") { setZoom(1) }.frame(width: 64).monospacedDigit().help("Fit photo to window")
                Button { setZoom(min(4, zoom + 0.5)) } label: { Image(systemName: "plus.magnifyingglass") }.disabled(zoom >= 4).accessibilityLabel("Zoom in")
            }.buttonStyle(.borderless).padding(16).disabled(loader.image == nil)
        }.frame(minWidth: 520, idealWidth: 800, minHeight: 440, idealHeight: 640)
            .task { await loader.load(message, store: store) }
    }
    private func setZoom(_ value: CGFloat) { withAnimation(reduceMotion ? nil : .smooth) { zoom = value; gestureZoom = value } }
}

@MainActor final class VoicePlayback: ObservableObject {
    @Published var loading = false
    @Published var error: String?
    @Published var playing = false
    @Published var duration: Double = 0
    @Published var time: Double = 0
    @Published var rate: Float = 1
    private var source: LocalVoiceAudio?
    private var player: AVAudioPlayer? { source?.player }
    func load(_ message: Message, store: InboxStore, recover: Bool = false) async {
        loading = true; error = nil
        do {
            let data = store.demo ? SampleMedia.audio() : try await store.api.mediaData(message, recover: recover)
            guard !Task.isCancelled else { return }
            let loaded = try LocalVoiceAudio(data: data)
            let audio = loaded.player
            audio.enableRate = true; audio.rate = rate; audio.prepareToPlay()
            source = loaded; duration = audio.duration; time = 0
        } catch { if !Task.isCancelled { self.error = "This voice note could not be played. Try downloading it again." } }
        loading = false
    }
    func toggle(id: String) {
        guard let player else { return }
        if player.isPlaying { pause() }
        else {
            NotificationCenter.default.post(name: .init("TwoManyDMs.audio"), object: id)
            if player.currentTime >= player.duration - 0.05 { player.currentTime = 0 }
            playing = player.play()
            if !playing { error = "Playback could not start. Try again." }
        }
    }
    func pause() { player?.pause(); playing = false }
    func tick() {
        guard let player else { return }
        if playing && !player.isPlaying { time = duration }
        playing = player.isPlaying
        if playing { time = player.currentTime }
    }
    func seek(_ value: Double) { player?.currentTime = value; time = value }
    func changeRate() { rate = rate == 1 ? 1.5 : rate == 1.5 ? 2 : 1; player?.rate = rate }
}

struct VoiceNote: View {
    @EnvironmentObject var store: InboxStore
    let message: Message
    @StateObject private var playback = VoicePlayback()
    private let clock = Timer.publish(every: 0.15, on: .main, in: .common).autoconnect()
    private func stamp(_ value: Double) -> String { String(format: "%d:%02d", Int(value) / 60, Int(value) % 60) }
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 12) {
                Button {
                    if playback.duration == 0 { Task { await playback.load(message, store: store, recover: true); playback.toggle(id: message.id) } }
                    else { playback.toggle(id: message.id) }
                } label: {
                    Group { if playback.loading { ProgressView().controlSize(.small) } else { Image(systemName: playback.playing ? "pause.fill" : "play.fill").font(.title3) } }
                        .frame(width: 32, height: 32)
                }.buttonStyle(.borderless).disabled(playback.loading).accessibilityLabel(playback.duration == 0 ? "Load voice note" : playback.playing ? "Pause voice note" : "Play voice note")
                VStack(alignment: .leading, spacing: 3) {
                    Text("Voice message").font(.callout.weight(.medium))
                    Slider(value: Binding(get: { playback.time }, set: { playback.seek($0) }), in: 0...max(0.1, playback.duration)).disabled(playback.duration == 0).accessibilityLabel("Voice note position")
                    HStack {
                        Text(playback.loading ? "Loading…" : "\(stamp(playback.time)) / \(stamp(playback.duration))").monospacedDigit()
                        Spacer()
                        Button("\(playback.rate.formatted())×") { playback.changeRate() }.buttonStyle(.borderless).accessibilityLabel("Playback speed \(playback.rate.formatted()) times")
                    }.font(.caption2)
                }
            }
            if let error = playback.error { Text(error).font(.caption); Button("Retry download") { Task { await playback.load(message, store: store, recover: true) } }.font(.caption) }
        }.frame(width: 240).tint(message.outgoing ? .white : .accentColor)
            .task(id: message.mediaUrl) { if message.mediaUrl != nil || store.demo { await playback.load(message, store: store) } }
            .onReceive(clock) { _ in playback.tick() }
            .onReceive(NotificationCenter.default.publisher(for: .init("TwoManyDMs.audio"))) { note in if note.object as? String != message.id { playback.pause() } }
            .onDisappear { playback.pause() }
    }
}
