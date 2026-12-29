import SwiftUI

@MainActor final class DesktopService: ObservableObject {
    @Published var ready = false
    @Published var status = "Checking your local inbox…"
    @Published var failed = false
    private(set) var configured = false
    private var child: Process?
    private var pipe: Pipe?
    private var starting = false

    func start(_ store: InboxStore) async {
        guard !starting, !ready else { return }
        starting = true
        defer { starting = false }
        failed = false
        let api = store.api
        let bundle = Bundle.main
        guard !store.demo, api.base.port == 3000,
              let archive = bundle.url(forResource: "runtime", withExtension: "tgz"),
              let supervisor = bundle.url(forResource: "service", withExtension: "cjs") else {
            status = store.demo ? "Preview" : "Local service"
            ready = true
            return
        }
        let manager = FileManager.default
        let support = manager.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("2ManyDMs")
        let root = support.appendingPathComponent("Service")
        let external = support.appendingPathComponent("existing-inbox")
        do {
            try manager.createDirectory(at: support, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            if child == nil, await available(api) {
                if manager.fileExists(atPath: root.appendingPathComponent("inbox.db").path) {
                    status = "Another service is using port 3000. Close it to open your Mac inbox."
                    failed = true
                    return
                }
                try Data().write(to: external, options: .atomic)
                status = "Using your existing inbox"
                ready = true
                return
            }
            if manager.fileExists(atPath: external.path) {
                status = "Your existing local inbox is offline. Restart its service, then retry."
                failed = true
                return
            }
            if !manager.fileExists(atPath: root.path) {
                status = "Preparing your Mac workspace…"
                try await Task.detached {
                    let manager = FileManager.default
                    let stage = support.appendingPathComponent(UUID().uuidString)
                    try manager.createDirectory(at: stage, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
                    defer { try? manager.removeItem(at: stage) }
                    for file in [archive, archive.deletingLastPathComponent().appendingPathComponent("source.tgz")] {
                        let unpack = Process()
                        unpack.executableURL = URL(fileURLWithPath: "/usr/bin/tar")
                        unpack.arguments = ["-xzf", file.path, "-C", stage.path]
                        try unpack.run()
                        unpack.waitUntilExit()
                        guard unpack.terminationStatus == 0 else { throw CocoaError(.fileReadCorruptFile) }
                    }
                    try manager.moveItem(at: stage, to: root)
                }.value
            }
            status = "Starting inbox and sync…"
            if child?.isRunning != true {
                let process = Process()
                process.executableURL = root.appendingPathComponent("bin/node")
                process.arguments = [supervisor.path, "3000", "4001"]
                process.currentDirectoryURL = root
                process.environment = ["HOME": manager.homeDirectoryForCurrentUser.path, "PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "TMPDIR": NSTemporaryDirectory()]
                let input = Pipe()
                pipe = input
                process.standardInput = input
                process.standardOutput = FileHandle.nullDevice
                process.standardError = FileHandle.nullDevice
                process.terminationHandler = { [weak self] p in
                    Task { @MainActor [weak self] in
                        guard let self, self.child === p else { return }
                        self.child = nil
                        self.ready = false
                        self.failed = true
                        self.status = "Local services stopped. Check ports 3000 and 4001, then retry."
                    }
                }
                try process.run()
                child = process
            }
            for _ in 0..<60 {
                guard child?.isRunning == true else { return }
                if await available(api), await workerReady(api), child?.isRunning == true {
                    status = "Built-in service"
                    ready = true
                    return
                }
                try await Task.sleep(nanoseconds: 500_000_000)
            }
            status = "The local inbox is taking longer than expected."
        } catch { status = "Couldn’t start the inbox. " + error.localizedDescription }
        failed = true
    }

    private func available(_ api: LocalAPI) async -> Bool {
        var request = URLRequest(url: api.base.appendingPathComponent("api/accounts"))
        request.timeoutInterval = 4
        guard let (data, response) = try? await api.session.data(for: request),
              (response as? HTTPURLResponse)?.statusCode == 200 else { return false }
        guard let accounts = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] else { return false }
        configured = !accounts.isEmpty
        return true
    }

    private func workerReady(_ api: LocalAPI) async -> Bool {
        var request = URLRequest(url: URL(string: "http://127.0.0.1:4001/health")!)
        request.timeoutInterval = 2
        guard let (data, _) = try? await api.session.data(for: request),
              let result = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return false }
        return result["ok"] as? Bool == true && result["initialized"] as? Bool == true
    }
}
