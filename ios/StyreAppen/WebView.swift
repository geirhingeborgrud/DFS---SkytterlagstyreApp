import SwiftUI
import WebKit
import QuickLook

/// Viser StyreAppen i en WKWebView.
/// Innlogging huskes mellom hver gang appen åpnes (vanlige informasjonskapsler).
/// Lenker til andre nettsteder, e-post, telefon og kalenderabonnement åpnes i iOS.
/// Filer (PDF, Word, kalenderfiler) vises med forhåndsvisning og kan deles eller lagres.
struct WebView: UIViewRepresentable {
    @ObservedObject var state: WebState

    func makeCoordinator() -> Coordinator {
        Coordinator(state: state)
    }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        config.allowsInlineMediaPlayback = true
        config.applicationNameForUserAgent = Config.userAgentSuffix

        // window.print() gjør ingenting i WKWebView. Send det videre til iOS' utskrift.
        let printBridge = WKUserScript(
            source: "window.print = function () { window.webkit.messageHandlers.print.postMessage(null); };",
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        )
        config.userContentController.addUserScript(printBridge)
        config.userContentController.add(WeakMessageHandler(context.coordinator), name: "print")
        // Sidene sender antall uleste varsler hit (se public/app.js på serveren).
        config.userContentController.add(WeakMessageHandler(context.coordinator), name: "styreapp")

        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator
        webView.allowsBackForwardNavigationGestures = true
        webView.isOpaque = false
        webView.backgroundColor = UIColor(named: "LaunchBackground")
        webView.scrollView.backgroundColor = UIColor(named: "LaunchBackground")

        let refresh = UIRefreshControl()
        refresh.tintColor = .white
        refresh.addTarget(context.coordinator, action: #selector(Coordinator.pullToRefresh(_:)), for: .valueChanged)
        webView.scrollView.refreshControl = refresh

        context.coordinator.observe(webView)
        state.webView = webView
        webView.load(URLRequest(url: Config.serverURL))
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {}

    // MARK: - Coordinator

    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate, WKScriptMessageHandler {
        private let state: WebState
        private var observations: [NSKeyValueObservation] = []
        private var downloads: [ObjectIdentifier: URL] = [:]
        private var previewSource: PreviewSource?
        private var fetchingBadgeKey = false

        init(state: WebState) {
            self.state = state
        }

        func observe(_ webView: WKWebView) {
            observations = [
                webView.observe(\.estimatedProgress, options: [.new]) { [weak self] web, _ in
                    DispatchQueue.main.async { self?.state.progress = web.estimatedProgress }
                },
                webView.observe(\.isLoading, options: [.new]) { [weak self] web, _ in
                    DispatchQueue.main.async { self?.state.isLoading = web.isLoading }
                },
            ]
        }

        @objc func pullToRefresh(_ sender: UIRefreshControl) {
            state.reload()
        }

        private func isOwnSite(_ url: URL) -> Bool {
            guard let host = url.host?.lowercased(), let own = Config.serverURL.host?.lowercased() else { return false }
            return host == own
        }

        // MARK: Navigasjon

        func webView(_ webView: WKWebView,
                     decidePolicyFor navigationAction: WKNavigationAction,
                     decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            guard let url = navigationAction.request.url else {
                decisionHandler(.cancel)
                return
            }
            let scheme = url.scheme?.lowercased() ?? ""

            switch scheme {
            case "about", "blob", "data":
                decisionHandler(.allow)
                return
            case "http", "https":
                break
            default:
                // mailto:, tel:, sms:, webcal: (kalenderabonnement) osv. håndteres av iOS.
                UIApplication.shared.open(url)
                decisionHandler(.cancel)
                return
            }

            if navigationAction.shouldPerformDownload {
                decisionHandler(.download)
                return
            }

            // Andre nettsteder (mittdfs.no, Google Meet, Google Kalender ...) åpnes i Safari eller egen app.
            let isMainFrame = navigationAction.targetFrame?.isMainFrame ?? true
            if isMainFrame && !isOwnSite(url) {
                UIApplication.shared.open(url)
                decisionHandler(.cancel)
                return
            }
            decisionHandler(.allow)
        }

        func webView(_ webView: WKWebView,
                     decidePolicyFor navigationResponse: WKNavigationResponse,
                     decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
            if let http = navigationResponse.response as? HTTPURLResponse,
               let disposition = http.value(forHTTPHeaderField: "Content-Disposition")?.lowercased(),
               disposition.hasPrefix("attachment") {
                decisionHandler(.download)
                return
            }
            decisionHandler(navigationResponse.canShowMIMEType ? .allow : .download)
        }

        func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
            download.delegate = self
        }

        func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
            download.delegate = self
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            state.errorMessage = nil
            webView.scrollView.refreshControl?.endRefreshing()
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            handle(error, in: webView)
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            handle(error, in: webView)
        }

        private func handle(_ error: Error, in webView: WKWebView) {
            webView.scrollView.refreshControl?.endRefreshing()
            let nsError = error as NSError
            // Avbrutt lasting, eller lasting som ble gjort om til nedlasting, er ikke feil.
            if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled { return }
            if nsError.domain == "WebKitErrorDomain" && nsError.code == 102 { return }
            state.errorMessage = "Sjekk at du er koblet til internett, og prøv igjen."
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            webView.reload()
        }

        // MARK: Nye vinduer og dialoger

        func webView(_ webView: WKWebView,
                     createWebViewWith configuration: WKWebViewConfiguration,
                     for navigationAction: WKNavigationAction,
                     windowFeatures: WKWindowFeatures) -> WKWebView? {
            // target="_blank": egne sider åpnes i samme visning, andre nettsteder i Safari.
            if let url = navigationAction.request.url {
                if isOwnSite(url) {
                    webView.load(navigationAction.request)
                } else {
                    UIApplication.shared.open(url)
                }
            }
            return nil
        }

        func webView(_ webView: WKWebView,
                     runJavaScriptAlertPanelWithMessage message: String,
                     initiatedByFrame frame: WKFrameInfo,
                     completionHandler: @escaping () -> Void) {
            let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler() })
            if !present(alert, from: webView) { completionHandler() }
        }

        func webView(_ webView: WKWebView,
                     runJavaScriptConfirmPanelWithMessage message: String,
                     initiatedByFrame frame: WKFrameInfo,
                     completionHandler: @escaping (Bool) -> Void) {
            let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "Avbryt", style: .cancel) { _ in completionHandler(false) })
            alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(true) })
            if !present(alert, from: webView) { completionHandler(false) }
        }

        func webView(_ webView: WKWebView,
                     runJavaScriptTextInputPanelWithPrompt prompt: String,
                     defaultText: String?,
                     initiatedByFrame frame: WKFrameInfo,
                     completionHandler: @escaping (String?) -> Void) {
            let alert = UIAlertController(title: nil, message: prompt, preferredStyle: .alert)
            alert.addTextField { $0.text = defaultText }
            alert.addAction(UIAlertAction(title: "Avbryt", style: .cancel) { _ in completionHandler(nil) })
            alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(alert.textFields?.first?.text) })
            if !present(alert, from: webView) { completionHandler(nil) }
        }

        // MARK: Utskrift

        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            switch message.name {
            case "print": printPage()
            case "styreapp": updateBadge(from: message.body)
            default: break
            }
        }

        // MARK: Merke på appikonet

        private func updateBadge(from body: Any) {
            guard let info = body as? [String: Any], let webView = state.webView else { return }
            let loggedIn = (info["loggedIn"] as? NSNumber)?.boolValue ?? false
            guard loggedIn else {
                if webView.url?.path.hasPrefix("/logg-inn") == true { Badge.signedOut() }
                return
            }
            Badge.requestPermission()
            Badge.set((info["unread"] as? NSNumber)?.intValue ?? 0)
            guard Badge.countURL == nil, !fetchingBadgeKey else { return }
            fetchingBadgeKey = true
            let script = """
            const r = await fetch('/varsler/app-nokkel', { headers: { 'X-StyreAppen': 'ios' }, credentials: 'same-origin' });
            if (!r.ok) return null;
            const j = await r.json();
            return j.url || null;
            """
            webView.callAsyncJavaScript(script, arguments: [:], in: nil, in: .page) { [weak self] result in
                self?.fetchingBadgeKey = false
                if case .success(let value) = result, let text = value as? String, let url = URL(string: text) {
                    Badge.countURL = url
                }
            }
        }

        private func printPage() {
            guard let webView = state.webView else { return }
            let info = UIPrintInfo(dictionary: nil)
            info.jobName = webView.title ?? "StyreAppen"
            info.outputType = .general
            let printer = UIPrintInteractionController.shared
            printer.printInfo = info
            printer.printFormatter = webView.viewPrintFormatter()
            printer.present(animated: true)
        }

        // MARK: Nedlastinger

        func download(_ download: WKDownload,
                      decideDestinationUsing response: URLResponse,
                      suggestedFilename: String,
                      completionHandler: @escaping (URL?) -> Void) {
            let folder = FileManager.default.temporaryDirectory
                .appendingPathComponent(UUID().uuidString, isDirectory: true)
            do {
                try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            } catch {
                completionHandler(nil)
                return
            }
            let destination = folder.appendingPathComponent(suggestedFilename)
            downloads[ObjectIdentifier(download)] = destination
            completionHandler(destination)
        }

        func downloadDidFinish(_ download: WKDownload) {
            guard let url = downloads.removeValue(forKey: ObjectIdentifier(download)) else { return }
            DispatchQueue.main.async { self.preview(url) }
        }

        func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
            downloads.removeValue(forKey: ObjectIdentifier(download))
            DispatchQueue.main.async {
                let alert = UIAlertController(title: "Nedlastingen feilet",
                                              message: error.localizedDescription,
                                              preferredStyle: .alert)
                alert.addAction(UIAlertAction(title: "OK", style: .default))
                if let webView = self.state.webView { _ = self.present(alert, from: webView) }
            }
        }

        /// Forhåndsvisning med Quick Look. Derfra kan filen deles, lagres i Filer,
        /// og kalenderfiler kan legges i Kalender.
        private func preview(_ url: URL) {
            guard let webView = state.webView else { return }
            let source = PreviewSource(url: url)
            previewSource = source
            let controller = QLPreviewController()
            controller.dataSource = source
            _ = present(controller, from: webView)
        }

        @discardableResult
        private func present(_ controller: UIViewController, from view: UIView) -> Bool {
            guard var top = view.window?.rootViewController else { return false }
            while let presented = top.presentedViewController { top = presented }
            top.present(controller, animated: true)
            return true
        }
    }
}

/// Datakilde for Quick Look med én fil.
final class PreviewSource: NSObject, QLPreviewControllerDataSource {
    let url: URL

    init(url: URL) {
        self.url = url
    }

    func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }

    func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem {
        url as NSURL
    }
}

/// WKUserContentController holder meldingsmottakeren sterkt. Denne hindrer en minnelekkasje.
final class WeakMessageHandler: NSObject, WKScriptMessageHandler {
    private weak var target: WKScriptMessageHandler?

    init(_ target: WKScriptMessageHandler) {
        self.target = target
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(userContentController, didReceive: message)
    }
}
