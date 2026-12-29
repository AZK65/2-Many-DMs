import SwiftUI
import WebKit

private enum Destination: String, CaseIterable {
    case inbox = "Inbox", web = "Full workspace", board = "Board", todos = "Tasks", network = "Network", outreach = "Outreach", automations = "Automations"
    var symbol: String {
        switch self {
        case .inbox: "bubble.left.and.bubble.right.fill"
        case .web: "square.grid.2x2.fill"
        case .board: "rectangle.split.3x1"
        case .todos: "checklist"
        case .network: "person.2"
        case .outreach: "paperplane"
        case .automations: "bolt"
        }
    }
    var path: String {
        switch self {
        case .inbox, .web: ""
        case .todos: "todos"
        default: rawValue.lowercased()
        }
    }
}

struct DesktopWorkspace: View {
    @EnvironmentObject var store: InboxStore
    @StateObject private var service = DesktopService()
    @State private var selected = Destination.inbox
    @State private var visited = false
    @State private var reload = 0
    @Namespace private var selection
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        Group {
            if store.demo { InboxView() }
            else if service.ready {
                HStack(spacing: 0) {
                    VStack(spacing: 8) {
                        ForEach(Destination.allCases, id: \.self) { item in
                            Button { choose(item) } label: {
                                Image(systemName: item.symbol).font(.system(size: 17, weight: .medium))
                                    .frame(width: 38, height: 38).contentShape(Rectangle())
                                    .foregroundStyle(selected == item ? Color.accentColor : Color.secondary)
                                    .background {
                                        if selected == item {
                                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                                .fill(Color.accentColor.opacity(0.15)).matchedGeometryEffect(id: "active", in: selection)
                                        }
                                    }
                            }.buttonStyle(.plain).help(item.rawValue).accessibilityLabel(item.rawValue)
                                .accessibilityAddTraits(item == selected ? .isSelected : [])
                        }
                        Spacer()
                        if selected != .inbox {
                            Button { reload += 1 } label: { Image(systemName: "arrow.clockwise").frame(width: 38, height: 34) }
                                .buttonStyle(.plain).help("Reload workspace").accessibilityLabel("Reload workspace")
                        }
                        Image(systemName: store.online ? "checkmark.circle" : "exclamationmark.circle")
                            .foregroundStyle(store.online ? Color.green : Color.orange)
                            .help(service.status).accessibilityLabel(store.online ? service.status : "Inbox offline")
                    }.padding(.vertical, 14).frame(width: 58).background(.ultraThinMaterial)
                    Divider()
                    ZStack {
                        InboxView().opacity(selected == .inbox ? 1 : 0)
                            .allowsHitTesting(selected == .inbox).accessibilityHidden(selected != .inbox)
                        if visited {
                            WorkspacePage(configured: service.configured, url: store.api.url(selected.path), active: selected != .inbox, reload: reload)
                                .opacity(selected == .inbox ? 0 : 1).allowsHitTesting(selected != .inbox)
                                .accessibilityHidden(selected == .inbox)
                        }
                    }
                }
                .onReceive(NotificationCenter.default.publisher(for: .init("TwoManyDMs.workspace"))) { _ in choose(.web) }
                .onReceive(NotificationCenter.default.publisher(for: .init("TwoManyDMs.find"))) { _ in choose(.inbox) }
                .onReceive(NotificationCenter.default.publisher(for: .init("TwoManyDMs.settings"))) { _ in choose(.inbox) }
            } else {
                VStack(spacing: 18) {
                    Image(systemName: "bubble.left.and.bubble.right.fill").font(.system(size: 38)).foregroundStyle(.tint)
                    Text("2ManyDMs").font(.title.bold())
                    Text(service.status).foregroundStyle(.secondary).multilineTextAlignment(.center)
                    if service.failed {
                        Button("Retry") { Task { await service.start(store) } }.keyboardShortcut(.defaultAction)
                    } else { ProgressView().controlSize(.small) }
                }.frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }.frame(minWidth: store.demo ? 780 : 840, minHeight: 520)
        .task { await service.start(store) }
        .onChange(of: service.ready) { _, ready in
            if ready && !service.configured && service.status == "Built-in service" { choose(.web) }
        }
    }

    private func choose(_ item: Destination) {
        if item != .inbox { visited = true }
        withAnimation(reduceMotion ? nil : .easeOut(duration: 0.16)) { selected = item }
    }
}

private struct WorkspacePage: NSViewRepresentable {
    let configured: Bool
    let url: URL
    let active: Bool
    let reload: Int
    func makeCoordinator() -> Coordinator { Coordinator() }
    func makeNSView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        if configured {
            config.userContentController.addUserScript(WKUserScript(
                source: "localStorage.setItem('onboarded', '1')", injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }
        let web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = context.coordinator
        web.uiDelegate = context.coordinator
        web.allowsBackForwardNavigationGestures = true
        return web
    }
    func updateNSView(_ web: WKWebView, context: Context) {
        let c = context.coordinator
        web.isHidden = !active
        guard active else { return }
        if c.requested != url || c.revision != reload {
            c.requested = url
            c.revision = reload
            web.load(URLRequest(url: url))
        }
    }

    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
        var requested: URL?
        var revision = 0
        func webView(_ view: WKWebView, decidePolicyFor action: WKNavigationAction,
                     decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            guard let target = action.request.url, let origin = requested else { decisionHandler(.cancel); return }
            if target.scheme == "blob" && action.shouldPerformDownload {
                decisionHandler(.download)
                return
            }
            if target.scheme == origin.scheme && target.host == origin.host && target.port == origin.port {
                if action.shouldPerformDownload { decisionHandler(.download) }
                else if action.targetFrame == nil { view.load(action.request); decisionHandler(.cancel) }
                else { decisionHandler(.allow) }
            } else {
                if ["https", "http", "mailto"].contains(target.scheme), action.navigationType == .linkActivated || action.targetFrame == nil {
                    NSWorkspace.shared.open(target)
                }
                decisionHandler(.cancel)
            }
        }
        func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                     initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
            let panel = NSOpenPanel()
            panel.allowsMultipleSelection = parameters.allowsMultipleSelection
            panel.begin { result in completionHandler(result == .OK ? panel.urls : nil) }
        }
        func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                     initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
            let alert = NSAlert()
            alert.messageText = message
            alert.addButton(withTitle: "OK")
            alert.addButton(withTitle: "Cancel")
            completionHandler(alert.runModal() == .alertFirstButtonReturn)
        }
        func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                     decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
            let disposition = (response.response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Disposition")
            decisionHandler(response.canShowMIMEType && disposition?.lowercased().hasPrefix("attachment") != true ? .allow : .download)
        }
        func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
            download.delegate = self
        }
        func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
            download.delegate = self
        }
        func download(_ download: WKDownload, decideDestinationUsing response: URLResponse,
                      suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
            let panel = NSSavePanel()
            panel.nameFieldStringValue = (suggestedFilename as NSString).lastPathComponent
            panel.begin { answer in completionHandler(answer == .OK ? panel.url : nil) }
        }
        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { webView.reload() }
    }
}
