# Endringslogg

Alle merkbare endringer i styreappen. Versjonene følger [semantisk versjonering](https://semver.org/lang/no/):

- **MAJOR** (1.x.x → 2.0.0): store endringer som kan kreve tiltak ved oppgradering
- **MINOR** (1.0.x → 1.1.0): nye funksjoner
- **PATCH** (1.0.0 → 1.0.1): feilrettinger og små justeringer

## [Ikke utgitt]

## [1.2.0] – 2026-12-01

### Lagt til
- **SkytterNorge → Standplassleder**: standplasslederinstrukser per skyteprogram, gruppert i Bane, Felt og Annet
  - Ferdig programliste (grunnlag, omgang, finale, stang, felthurtig, innskyting, feltskyting, forflytning i felt, innendørs, trening) som kan endres og utvides
  - Instrukstekst, kilde og markering «kontrollert mot gjeldende regelverk» med dato og navn. Endres teksten uten ny kontroll, fjernes markeringen
  - Utskrift i stor skrift for bruk på standplass
  - Egen dokumentmappe per program, og relevante treff fra Skytterboka-søket
  - Instrukstekstene er ikke forhåndsutfylt: de legges inn av laget fra DFS sine gjeldende kilder

## [1.1.0] – 2026-12-01

### Lagt til
- **SkytterNorge** – ny seksjon i menyen:
  - **Skytterboka**: viser Skytterboka 2027 fra Issuu i appen, og et tekstsøk som viser hvilke sider i boka et ord eller uttrykk står på, med utdrag og uthevede treff. Styret laster opp boka som PDF én gang, og teksten gjøres søkbar side for side. Støtter flere utgaver (år).
  - **Skytebaneguiden**: lenke til skytebaneguide.no og til lagets egen bane, med mulighet for visning i appen.
  - **Kurskalender**: kurs med type, dato, påmeldingsfrist og deltakere fra laget. Status (påmeldt/bestått) gir en oversikt over kompetansen i laget. Kurs vises i felles kalender og på medlemssiden.
- Ny systemmappe «Skytterboka» under Dokumenter

### Endret
- PDF-er kan vises direkte i nettleseren (strammere, men PDF-vennlig sikkerhetspolicy)
- Manglende systemmapper opprettes automatisk ved oppgradering

## [1.0.0] – 2026-11-29

Første versjon.

### Lagt til
- Startside med lagets navn og logo, kalender, styreoversikt og hvem som er pålogget
- Styremøter og årsmøter med egen mappe per møte, saksliste, protokoll, deltakere, Google Meet, Google Kalender og `.ics`
- Dokumentarkiv i mappetre med versjoner og tilgangsnivåene Les / Rediger / Eier
- E-post til styret med valgte dokumenter som vedlegg eller lenker
- Medlemsregister med CSV-import fra MittDFS og flere verv per medlem
- Våpen- og våpendelregister, ammunisjon (innkjøp, salg, beholdning) og utlånserklæringer
- Treninger, stevner, årshjul og oppgaver
- Årsmelding og årsrapport med mappe per år og utkast til hoveddokument
- Stillingsinstrukser med dokumenter og sjekklister per verv
- Versjonsnummer vises i menyen, på innloggingssiden, under Administrasjon og på `/versjon`
