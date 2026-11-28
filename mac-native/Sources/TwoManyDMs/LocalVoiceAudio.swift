import Foundation
import AVFoundation

final class LocalVoiceAudio {
    let player: AVAudioPlayer
    private var temporaryFile: URL?
    init(data: Data) throws {
        if let audio = try? AVAudioPlayer(data: data) { player = audio; return }
        // Some valid fragmented M4A recordings require file-backed reads.
        // Keep the fallback private and temporary; never open a remote URL.
        let isMPEG4 = data.count >= 8 && String(data: data.subdata(in: 4..<8), encoding: .ascii) == "ftyp"
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("2manydms-voice-\(UUID().uuidString).\(isMPEG4 ? "m4a" : "audio")")
        do {
            try data.write(to: file, options: .atomic)
            try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
            player = try AVAudioPlayer(contentsOf: file)
            temporaryFile = file
        } catch { try? FileManager.default.removeItem(at: file); throw error }
    }
    deinit { player.stop(); if let temporaryFile { try? FileManager.default.removeItem(at: temporaryFile) } }
}
