import SwiftUI
import WebKit

/// Felles tilstand mellom nettvisningen og SwiftUI-skjermen.
final class WebState: ObservableObject {
    @Published var isLoading = true
    @Published var progress: Double = 0
    @Published var errorMessage: String?
    weak var webView: WKWebView?

    func reload() {
        errorMessage = nil
        guard let webView else { return }
        if webView.url == nil {
            webView.load(URLRequest(url: Config.serverURL))
        } else {
            webView.reload()
        }
    }
}

struct ContentView: View {
    @StateObject private var state = WebState()

    var body: some View {
        ZStack(alignment: .top) {
            Color("LaunchBackground").ignoresSafeArea()

            WebView(state: state)
                .ignoresSafeArea(.container, edges: .bottom)

            if state.isLoading && state.progress < 1 {
                ProgressView(value: state.progress)
                    .progressViewStyle(.linear)
                    .tint(.white)
            }

            if let message = state.errorMessage {
                OfflineView(message: message) { state.reload() }
            }
        }
    }
}

/// Vises når appen ikke får kontakt med serveren.
struct OfflineView: View {
    let message: String
    let retry: () -> Void

    var body: some View {
        VStack(spacing: 16) {
            Image(systemName: "wifi.exclamationmark")
                .font(.system(size: 48))
            Text("Får ikke kontakt med StyreAppen")
                .font(.headline)
            Text(message)
                .font(.subheadline)
                .multilineTextAlignment(.center)
                .opacity(0.8)
            Button("Prøv igjen", action: retry)
                .buttonStyle(.borderedProminent)
                .tint(.white)
                .foregroundColor(Color("LaunchBackground"))
        }
        .foregroundColor(.white)
        .padding(32)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color("LaunchBackground").ignoresSafeArea())
    }
}
