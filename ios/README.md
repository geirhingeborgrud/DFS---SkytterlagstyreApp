# StyreAppen for iPhone og iPad

Et Xcode-prosjekt som pakker StyreAppen inn i en egen app for iPhone og iPad.
Appen viser den samme nettsiden som i nettleseren. Alt innhold og all logikk ligger
på serveren, så nye funksjoner kommer i appen uten at appen må oppdateres.

## Dette gjør appen

- Åpner StyreAppen på serverens adresse. Innloggingen huskes like lenge som i nettleseren: man logges ut etter 8 timer uten bruk (`SESSION_IDLE_HOURS`), og senest etter 30 dager.
- **Merke på appikonet** med antall uleste varsler (kommentarer på oppgaver). Første gang spør iOS om appen får vise merker.
- Appen har eget ikon, mørkeblå oppstartsskjerm og fungerer i stående og liggende format.
- Man kan dra ned for å laste siden på nytt, og sveipe fra venstre kant for å gå tilbake.
- Lenker til andre nettsteder (mittdfs.no, Google Meet, Google Kalender) åpnes i Safari eller i egen app.
- E-post-, telefon- og kalenderabonnementslenker (`webcal:`) åpnes i iOS.
- Filer som PDF, Word og kalenderfiler vises med forhåndsvisning. Derfra kan de deles, lagres i Filer eller legges i Kalender.
- «Skriv ut» åpner iOS-utskrift.
- Bekreftelsesspørsmål, for eksempel «Vil du slette?», vises som vanlige iOS-dialoger.
- Opplasting av filer fungerer, også med bilde tatt med kameraet.
- Uten nett vises en melding med knappen «Prøv igjen».

## Slik åpner og kjører du prosjektet

Du trenger en Mac med Xcode 16 eller nyere. Appen krever iOS 16 eller nyere.

1. Åpne `ios/StyreAppen.xcodeproj` i Xcode.
2. Åpne `StyreAppen/Config.swift`, og bytt `https://styreapp.example.no` med serverens adresse. Det er den samme adressen som står i `BASE_URL` på serveren, og den må være https.
3. Klikk på prosjektet «StyreAppen» øverst i venstre kolonne, og velg målet «StyreAppen» og fanen **Signing & Capabilities**:
   - Under **Team** velger du din Apple-ID eller foreningens utviklerkonto.
   - Endre **Bundle Identifier** (`no.styreappen.ios`) til noe som er unikt for dere, for eksempel `no.mittskytterlag.styreappen`.
4. Velg en simulator eller koble til en iPhone, og trykk ▶︎ (Run).

En gratis Apple-ID holder for å kjøre appen på egen iPhone. Da må appen bygges på nytt hver 7. dag.
For å dele appen med resten av styret trengs Apple Developer Program (99 USD per år). Da kan dere bruke TestFlight eller App Store.

## Dele appen med styret (TestFlight)

1. Velg **Product → Archive** i Xcode.
2. I vinduet som åpnes, trykker du **Distribute App → TestFlight & App Store**.
3. I [App Store Connect](https://appstoreconnect.apple.com) legger du til styremedlemmene som testere under TestFlight.
4. De får en invitasjon på e-post og installerer appen med TestFlight-appen.

Før appen kan publiseres i App Store, krever Apple at den har en personvernerklæring og en beskrivelse.
Apple avviser apper som bare viser en nettside. StyreAppen har egen innlogging, filvisning og utskrift, men det er Apple som avgjør.
TestFlight og intern distribusjon er de sikreste veiene for et styre.

## Kjente begrensninger

- **Passkeys virker ikke i appen ennå.** Logg inn med passord og kode fra autentiseringsappen. Passkeys krever en «Associated Domains»-innstilling i appen og en fil på serveren (`/.well-known/apple-app-site-association`) med foreningens Apple Team ID. Det kan legges til senere.
- **Merket oppdateres ikke med en gang når appen er lukket.** Mens appen er åpen, er tallet alltid riktig. Når den ligger i bakgrunnen, henter iOS tallet innimellom, typisk noen ganger i timen eller døgnet, avhengig av hvor mye appen brukes og batteriet. Det skjer med en egen nøkkel som bare gir antallet, ikke innhold, og som ikke holder innloggingen i live. Med push-varsler (APNs) kommer merket med en gang og kan vise en melding på låseskjermen. Det krever Apple Developer Program og en nøkkel fra Apple på serveren, og kan legges til senere.
- Prosjektet er laget uten tilgang til en Mac og er ikke bygget i Xcode ennå. Gi beskjed hvis Xcode viser feil.

## Filer

| Fil | Innhold |
| --- | --- |
| `StyreAppen/Config.swift` | Serverens adresse |
| `StyreAppen/StyreAppenApp.swift` | Oppstart av appen |
| `StyreAppen/ContentView.swift` | Skjermen: nettvisning, fremdriftslinje og melding når nettet er borte |
| `StyreAppen/WebView.swift` | Nettvisningen: lenker, nedlastinger, dialoger og utskrift |
| `StyreAppen/Badge.swift` | Merket på appikonet med antall uleste varsler |
| `StyreAppen/Assets.xcassets` | Appikon og farger |
| `Info.plist` | Farge på oppstartsskjermen og tillatelse til å hente antall uleste i bakgrunnen. Resten av innstillingene ligger i prosjektet. |
