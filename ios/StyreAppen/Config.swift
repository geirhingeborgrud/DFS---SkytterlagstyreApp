import Foundation

enum Config {
    /// Adressen til StyreAppen-serveren. Samme adresse som BASE_URL på serveren.
    /// Bytt ut før du bygger appen.
    static let serverURL = URL(string: "https://styreapp.example.no")!

    /// Lagt til nettleserens User-Agent, slik at serveren kan se at siden vises i iOS-appen.
    static let userAgentSuffix = "StyreAppen-iOS/1.0"
}
