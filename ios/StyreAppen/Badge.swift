import UIKit
import UserNotifications
import BackgroundTasks

/// Merket på appikonet med antall uleste varsler (kommentarer på oppgaver).
///
/// Mens appen er åpen, kommer antallet fra hver side som lastes. Når appen ligger i bakgrunnen,
/// henter iOS antallet innimellom med en egen nøkkel. Nøkkelen gir bare antallet, ikke innhold,
/// og holder ikke innloggingen i live.
enum Badge {
    static let refreshTaskID = "no.styreappen.badge-refresh"
    private static let urlKey = "badgeCountURL"

    /// Adressen som gir antall uleste for denne enheten.
    static var countURL: URL? {
        get { UserDefaults.standard.string(forKey: urlKey).flatMap(URL.init(string:)) }
        set { UserDefaults.standard.set(newValue?.absoluteString, forKey: urlKey) }
    }

    /// Ber om lov til å vise merke på ikonet. iOS spør bare første gang.
    static func requestPermission() {
        UNUserNotificationCenter.current().requestAuthorization(options: [.badge]) { _, _ in }
    }

    static func set(_ count: Int) {
        let value = max(0, count)
        if #available(iOS 17.0, *) {
            UNUserNotificationCenter.current().setBadgeCount(value)
        } else {
            DispatchQueue.main.async { UIApplication.shared.applicationIconBadgeNumber = value }
        }
    }

    /// Logget ut: fjern merket og nøkkelen.
    static func signedOut() {
        countURL = nil
        set(0)
    }

    /// Ber iOS hente antallet igjen om litt (tidligst om 15 minutter; iOS bestemmer når).
    static func scheduleRefresh() {
        guard countURL != nil else { return }
        let request = BGAppRefreshTaskRequest(identifier: refreshTaskID)
        request.earliestBeginDate = Date(timeIntervalSinceNow: 15 * 60)
        try? BGTaskScheduler.shared.submit(request)
    }

    /// Henter antall uleste fra serveren og oppdaterer merket.
    static func refresh() async {
        guard let url = countURL else { return }
        var request = URLRequest(url: url)
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.timeoutInterval = 20
        guard let (data, response) = try? await URLSession.shared.data(for: request),
              let http = response as? HTTPURLResponse else { return }
        if http.statusCode == 404 {
            // Nøkkelen er ugyldig (utløpt, eller brukeren er deaktivert).
            signedOut()
            return
        }
        guard http.statusCode == 200,
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let unread = (json["unread"] as? NSNumber)?.intValue else { return }
        set(unread)
    }
}
