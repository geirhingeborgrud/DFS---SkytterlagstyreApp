import SwiftUI

@main
struct StyreAppenApp: App {
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            ContentView()
        }
        .onChange(of: scenePhase) { phase in
            switch phase {
            case .active:
                Task { await Badge.refresh() }
            case .background:
                Badge.scheduleRefresh()
            default:
                break
            }
        }
        .backgroundTask(.appRefresh(Badge.refreshTaskID)) {
            await Badge.refresh()
            Badge.scheduleRefresh()
        }
    }
}
