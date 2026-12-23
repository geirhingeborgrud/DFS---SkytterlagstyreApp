# Styreapp for skytterlag (DFS)

Nettbasert verktøy for styret i et skytterlag tilknyttet Det frivillige Skyttervesen: møter, dokumenter med tilgangsnivåer, e-post til styret, medlemmer, våpen- og ammunisjonsregister, treninger, stevner og årsdokumenter – samlet ett sted.

## Funksjoner

| Område | Innhold |
|---|---|
| **Startside** | To visninger: «Min oversikt» (det som venter på deg: påminnelser du har ansvar for, dine oppgaver og hendelser) og «Styret» (alt for hele styret). Økonomien øverst for kasserer og styreleder, de viktigste fristene og avtalepunktene, neste 30 dager, styreoversikt med verv og kontaktinfo, hvem som er pålogget nå, mine oppgaver, kommende hendelser, varsel om forfalte oppgaver og lav ammobeholdning |
| **Kalender** | Felles kalender for styremøter, årsmøter, treninger, stevner, påmeldingsfrister, oppgavefrister og egne hendelser med ansvarlige (e-post ved ny/endret/avlyst og 3 uker og 1 uke før). Henter hendelser fra Outlook eller Google (publisert ICS-lenke, hver time), og kan abonneres på i Google Kalender, Outlook og på telefonen |
| **Styremøter** | Egen dokumentmappe per møte, saksliste med løpende saksnummer (1/26, 2/26 …) og vedtak, deltakere (styret inviteres automatisk), oppfølgingspunkter, protokoll for utskrift/PDF, innkalling og protokoll på e-post |
| **Google Meet** | Meet-lenke per møte, knapp for nytt Meet-rom, «Legg i Google Kalender» med alle deltakerne som gjester, og `.ics`-fil med deltakere for Outlook/Apple |
| **Fellesmapper** | Større saker · Møtereferat, eksterne · Annet · Økonomi · Lover og vedtekter (admin kan lage flere) |
| **Årsmøter** | Egen mappe per årsmøte (Årsmøter / Årsmøte 2027), mappe for innkallinger, saksliste og protokoll |
| **Økonomi** | Saldo på bankkontoer og fond med dato, resultat hittil i året mot i fjor, balanse i store trekk, ubetalte inngående og utgående fakturaer (forfalte i rødt) og hva som forfaller de neste 3 månedene. **Appen samarbeider i dag med Tripletex** og henter tallene derfra automatisk. Ønsker dere et annet økonomisystem, ta kontakt. Uten kobling fører kasserer inn tallene. **Budsjett** per regnskapsår (fane under Økonomi): poster knyttet til kontonumre, budsjett mot regnskap per post med hva som er igjen og andel brukt, strek for hvor langt året er kommet (jevn fordeling), varsel om poster over budsjett, og hver post måned for måned mot i fjor med prognose. Lages fra mal, fjorårets budsjett eller fjorårets regnskap, markeres som vedtatt på årsmøtet, og endringer etter vedtak logges. Alle ser budsjettet; kasserer, styreleder og administrator endrer det |
| **Søk** | Søk i inngåtte avtaler, styremøtesaker og vedtak, årsmøtesaker og vedtak, e-post og notater, og meldinger (bare i gruppene du er med i, også navn på vedlegg). Alle ordene må finnes; treffene vises med utdrag og lenke |
| **Avtaler** | Inngåtte avtaler og kontrakter med avtalepart, periode, oppsigelse, beløp, vilkår og avtaledokument |
| **Notater og e-post** | Korte notater, og e-post fra foreningens innboks (f.eks. Outlook): lim inn teksten, eller last opp meldingene som .eml (avsender, mottaker, dato, emne og tekst hentes ut) |
| **Frister og avtalepunkter** | Ved lagring av en møtesak (styremøte eller årsmøte), en avtale eller et notat/en e-post kan den markeres som *frist* eller *viktig avtalepunkt*. Punktene vises på forsiden med lenke til kilden til de krysses av |
| **Dokumenter** | Mappetre, versjonering, søk og tilgangsnivåene Les / Rediger / Eier (se under) |
| **E-post** | Send til valgte styremedlemmer/medlemmer med valgte dokumenter som vedlegg eller som lenker, med logg over utsendelser |
| **Styret og medlemmer** | Medlemsregister med import fra MittDFS (CSV) – for skytterlag hentes registeret og kontingenten i sin helhet derfra, og medlemmer legges ikke inn i appen – eksport, flere verv per medlem (styreleder, nestleder, sekretær, kasserer, ungdomsleder, våpenansvarlig, baneansvarlig m.fl.), invitasjon til innlogging. **Medlemsoversikt** med antall medlemmer, betalt kontingent (i år, i fjor, ett av de to siste årene) og fordeling i skytterklassene; kontingent hentes fra MittDFS ved import eller merkes for hånd. **Stevnedeltakelse** per år fordelt på disiplinene. **Verv gjennom årene**: statistikk over styremedlemmer og hvilke verv de har hatt, med historikk som føres automatisk og kan suppleres for hånd |
| **Våpen og ammo** | Rifler og våpendeler med serienummer, våpenkortnummer og kopi av våpenkort; ammo-innkjøp, salg til skytter fra medlemsregisteret, beholdning, betalingsstatus og lagerjustering |
| **Utlånserklæringer** | Redigerbar mal med flettefelt, fylles ut med skytter og våpen, kan redigeres, skrives ut og sendes på e-post (arkiveres automatisk) |
| **Treninger** | Kalender, enkeltøkter eller ukentlige serier, disiplin og skyteleder |
| **Stevner** | Terminliste, påmeldingsfrist, deltakere fra laget med klasse og resultat |
| **Årsmelding og årsberetning** | Egen mappe per år, nøkkeltall for valgt regnskapsår (1.1–31.12, 1.10–30.9 eller 1.11–31.10, velges under Administrasjon), og knapp som lager *utkast til hoveddokument* (RTF – åpnes i Word) fylt ut med styret, medlemstall, møter/saker, treninger, stevner og ammunisjon. Årsberetningen har egne avsnitt for valgkomiteens innstilling, ungdomsleders beretning og revisjonsberetningen. De skrives av valgkomiteen, ungdomsleder og revisor, og publiseres først når de er godkjent |
| **Stillingsinstrukser** | Én side per verv med instruksdokumenter og sjekklister som kan krysses av og nullstilles hver sesong |
| **SkytterNorge** | *Skytterboka* fra Issuu med tekstsøk som viser hvilke sider et ord står på · *Skytebaneguiden* · *Standplassleder* (instrukser per program for bane og felt, med utskrift og kontrollmarkering) · *Kurskalender* med deltakere og oversikt over kompetanse i laget |
| **Årshjul og oppgaver** | Årshjulet som hjul: 12 måneder i sektorer og én ring per verv, med styret og styremøtene ytterst. Påminnelse på e-post 3 uker og 1 uke før frist for faste oppgaver til de er ferdige. Generering av årets oppgaver tildelt vervet, ansvarlig og status |
| **Meldinger** | Én innboks med saker fra alle gruppene dine: «Venter på meg» (uavklarte saker med noe ulest, der noen har spurt deg med @navn, og direktemeldinger du ikke har svart på), «Uavklart» og «Alle». «Styret» og én gruppe per utvalg lages automatisk og følger vervene. Alle i styret kan opprette egne grupper, og utvalgsledere for sitt utvalg. Hver sak har tittel, egen tråd med vedlegg og status «Uavklart»/«Avklart», og kan gjøres om til en oppgave. Direktemeldinger går til én person. Bare medlemmene i gruppen, eller de to i en direktemelding, ser sakene og får varsel |
| **Kommentarer og varslinger** | Kommentarer på hver oppgave med navn, verv og tidspunkt. Den som er ansvarlig for oppgaven, den som opprettet den og alle som har kommentert før får varsel, og man kan krysse av for flere (også utvalgsmedlemmer). Bjelle med antall uleste i menyen, egen side «Varslinger», «Nye meldinger» på forsiden og merke med antallet på appikonet |
| **Arbeidslogg** | Sporbar logg over utført arbeid med loggnummer, dato, hvem og innhold, fordelt på kategorier. Ferdige oppgaver føres inn automatisk med oppgavenummer; annet arbeid (regnskapsføring, endringer på konto o.l.) skrives inn direkte. Filtrering på regnskapsår, kategori, person og oppgave, eksport til Excel. Revisor kan lese; endringer og slettinger spores |
| **Påminnelser** | Faste påminnelser på forsiden (f.eks. Spond, MittDFS, e-post- og SMS-grupper). Skytterlagadmin velger hvilke som vises; «Sjekket» lagrer dato og navn og føres i arbeidsloggen |

## Tilganger

**Tilgangsnivå per bruker** (settes under *Styret og tilganger*):

- **Skytterlagadmin** – alt, inkludert brukere og tilgangsnivåer, verv, mapper, logo og alle dokumenter. Bare Skytterlagadmin kan tildele nivåer.
- **Tillitsvalgt** – bruker alle styrefunksjonene og får dokumentenes standardtilgang.
- **Revisor** – leser alt som trengs for revisjon (dokumenter som ikke er private, møter og protokoller, medlemmer, våpen- og ammoregister), men kan ikke endre noe, bortsett fra å skrive og signere revisjonsberetningen.
- **Valgkomité** – ser styret og utvalg, medlemmer med e-post og telefon, og SkytterNorge, og skriver valgkomiteens innstilling i årsberetningen. Ingen tilgang til møter, dokumenter, registre eller e-post, og kan ikke endre noe. Startsiden er *Styret og utvalg*.

**Verv** gir i tillegg rettigheter: *våpenansvarlig* kan endre våpenregister og utlån, *våpenansvarlig, ammunisjonsansvarlig og kasserer* kan registrere ammunisjon, og den som har vervet kan krysse av i vervets sjekklister.

**Per dokument** – den som laster opp blir *eier*:

| Nivå | Kan |
|---|---|
| Les | se, laste ned, legge ved i e-post |
| Rediger | + laste opp nye versjoner, endre tittel/beskrivelse/mappe |
| Eier | + styre tilganger, overføre eierskap, slette |

Eieren velger standardtilgang for hele styret (ingen / les / rediger) og kan gi enkeltpersoner Les, Rediger eller Medeier.

## Sikkerhet

Brukerne finner en forklaring av sikkerhet, sikkerhetskopi og personvern i appen under *Sikkerhet og personvern* (`/sikkerhet`), også før innlogging. Teksten ligger i [docs/sikkerhet-og-personvern.md](docs/sikkerhet-og-personvern.md).

- **Flere organisasjoner** i samme installasjon, med egen database og egen dokumentmappe per organisasjon. Én konto kan være med i flere styrer. Plattformadministrator oppretter, avslutter og sletter organisasjoner under *Plattform*.
- **Kryptering:** vedlegg krypteres med en egen nøkkel per organisasjon (AES-256-GCM). Nøklene er låst med hovednøkkelen (`MASTER_KEY` eller `MASTER_KEY_FILE`), som skal ligge utenfor datadisken. Er ingen satt, lages `styreapp-master.key` i mappen over datamappen. **Ta vare på hovednøkkelen et trygt sted utenfor serveren.** Uten den kan verken dokumenter eller sikkerhetskopier leses.
- **Nattlig kryptert sikkerhetskopi** av hver organisasjon i `BACKUP_DIR` (standard `data/backups`): 30 dager + første kopi i hver måned i 12 måneder. Speil mappen til et annet sted i Norge (f.eks. med rclone). Gjenoppretting per organisasjon under *Plattform*.
- **Passkeys** (fingeravtrykk, ansikt eller PIN) for innlogging uten passord. Krever HTTPS og riktig `BASE_URL`.
- **Tofaktorinnlogging** med kode fra en app på mobilen (Google Authenticator, Microsoft Authenticator, Authy, 1Password, Bitwarden o.l.) eller passkey.
  - Påkrevd for alle som kan gjøre endringer (administrator, tillitsvalgte, valgkomité). Lesebrukere kan klare seg med passord.
  - Brukeren får 10 reservekoder som kan brukes én gang hver.
  - Har noen mistet mobilen, kan en annen Skytterlagadmin nullstille tofaktor under *Styret og tilganger*.
  - Har den eneste Skytterlagadmin mistet både mobil og reservekoder, kjøres `npm run reset-2fa -- epost@eksempel.no` på serveren.
- **E-postvarsler** til brukeren ved innlogging fra en ny enhet, ved endret passord, e-postadresse eller tilgangsnivå, når tofaktor slås på, av eller nullstilles, og når en reservekode brukes.
- **Automatisk utlogging** etter 8 timer uten aktivitet (`SESSION_IDLE_HOURS`), og ny innlogging senest etter 30 dager (`SESSION_MAX_DAYS`).
- **Kontosperre** i en time etter 10 feil forsøk på rad, med e-post til eieren. **Innloggingslogg** under *Administrasjon*.
- **Bekreft at det er deg** før følsomme handlinger (brukere og roller, sikkerhetskopi, eksport, plattform).
- **Passord** må ha minst 12 tegn, og vanlige passord avvises.
- Når passordet endres, logges brukeren ut på alle andre enheter.
- **HSTS:** over HTTPS får nettleseren beskjed om aldri å bruke vanlig HTTP mot appen (i 1 år).
- Passord lagres med scrypt. Appen har også sperre mot passordgjetting, CSRF-vern på alle skjema, streng Content-Security-Policy og tilgangskontroll på serveren for hver side og hvert dokument.
- **Dependabot** (`.github/dependabot.yml`) lager pull requests når programbibliotekene har sikkerhetsoppdateringer. GitHub Actions kjører testene og `npm audit` ved hver pull request og hver mandag. Slå også på *Settings → Code security → Dependabot alerts* i GitHub.

## Kom i gang

Krever Node.js 22.13 eller nyere (bruker innebygd SQLite – ingen database å installere).

```bash
npm install
```

```bash
cp .env.example .env
```

```bash
npm start
```

Åpne http://localhost:3000. Første gang blir du bedt om å opprette skytterlaget og din administratorkonto. Deretter:

1. **Administrasjon** → last opp lagets logo.
2. **Medlemmer** → *Importer fra MittDFS* (eksporter medlemslisten fra mittdfs.no som CSV).
3. Åpne hvert styremedlem og kryss av verv.
4. **Styret og tilganger** → gi styremedlemmene innlogging (de får invitasjon på e-post).
5. **Våpen og ammo** → *Utlånserklæringer* → *Rediger mal* og lim inn gjeldende mal fra MittDFS.

### E-post

Uten SMTP-oppsett blir e-post bare logget («simulert»), og invitasjonslenker vises til administratoren slik at de kan deles manuelt. Sett `SMTP_*` og `MAIL_FROM` i `.env` for ekte utsendelse (se `.env.example`).

### Tripletex

Appen henter økonomitallene fra Tripletex (API v2) med integrasjonens *consumer token* og organisasjonens *employee token*:

- `TRIPLETEX_CONSUMER_TOKEN` – integrasjonens nøkkel fra Tripletex (settes på serveren).
- `TRIPLETEX_API_BASE` – valgfri, f.eks. `https://api-test.tripletex.tech` for testmiljøet.

Kasserer limer inn employee token under Økonomi → Før inn tall. Nøkkelen lagres kryptert. Appen leser saldobalansen (`/balanceSheet`) og åpne poster på 1500 og 2400 (`/ledger/posting/openPost`), og henter på nytt hver tredje time. Til budsjettet hentes også saldobalansen måned for måned for regnskapsåret (og fjoråret én gang i uken).

### MittDFS

MittDFS har ikke et åpent API og krever innlogging, så appen henter ikke data direkte og ser aldri MittDFS-passordet ditt. I stedet:

- **Medlemmer:** *Medlemmer → Importer fra MittDFS* åpner medlemslisten i MittDFS. Kopier tabellen og lim den inn, eller lagre siden (Ctrl+S) / eksporter, og last opp filen.
- **Styre og utvalg:** *Styret → Les inn styre og utvalg fra MittDFS*. Lim inn oversikten over tillitsvalgte, kontroller forhåndsvisningen og lagre.
- **Skytter-ID (tilvalg «Skytterlag»):** når organisasjonen har slått på tilvalget under Administrasjon, blir brukerne bedt om å legge inn sin DFS Skytter-ID etter innlogging, slik at de kobles til riktig medlem. Uten tilvalget brukes ikke Skytter-ID. Innlogging skjer alltid med e-post.

Medlemsimporten kjenner igjen vanlige kolonnenavn (Skytter-ID, Fornavn, Etternavn, Fødselsdato, E-post, Mobil, Adresse, Postnr, Poststed, Klasse, og Betalt/Sist betalt/Kontingent for kontingent), takler både UTF-8 og Excel-format, og oppdaterer eksisterende medlemmer i stedet for å lage duplikater.

### Skytterboka-søk

Søket bruker tekst fra en PDF av Skytterboka. Gå til *SkytterNorge → Skytterboka*, last opp PDF-en under «Gjør boka søkbar», og teksten indekseres side for side. Issuu-dokumenter kan ofte lastes ned som PDF når utgiveren har tillatt det. Ellers kan DFS eller kretsen spørres om PDF-utgaven. Skannede PDF-er uten tekst kan ikke søkes i. Ny utgave hvert år legges til med egen Issuu-lenke.

### Drift

- Alt lagres i `data/` (database `styreapp.db` og `uploads/`). **Ta jevnlig sikkerhetskopi** under *Administrasjon → Sikkerhetskopi*. Der laster du ned en zip med databasen og vedleggene. Filen `LESMEG.txt` i kopien forklarer hvordan den legges tilbake. Kopien kan også ha med mappen `Lesbar`, et arkiv som kan åpnes uten appen. Dokumentene åpnes i Word, Excel eller en PDF-leser, CSV-filene i Excel, og notatene i Obsidian.
- Kjør bak HTTPS (f.eks. Caddy eller nginx) og sett `SECURE_COOKIES=true` og `BASE_URL`. Passkeys virker bare over HTTPS på adressen i `BASE_URL`.
- Passord lagres med scrypt, alle skjema har CSRF-beskyttelse, og innloggingsforsøk begrenses.

## Versjoner

Versjonsnummeret står i `package.json` og følger semantisk versjonering (`MAJOR.MINOR.PATCH`). Hva som er endret i hver versjon står i [CHANGELOG.md](CHANGELOG.md).

Versjonen vises nederst i menyen, på innloggingssiden og under *Administrasjon*, sammen med kort commit-id (f.eks. `v1.0.0 (40bf3b9)`). Den kan også hentes fra `/versjon`, som er nyttig for å sjekke hvilken versjon som kjører på serveren.

Slik lages en ny versjon:

1. Skriv endringene under «Ikke utgitt» i `CHANGELOG.md`, og gi avsnittet versjonsnummer og dato.
2. Øk versjonen (`patch` for feilretting, `minor` for ny funksjon, `major` for store endringer):

```bash
npm version minor --no-git-tag-version
```

3. Commit, og slå sammen til `main`. Merk gjerne versjonen med en tag (f.eks. `v1.1.0`) eller en *Release* på GitHub.

## Utvikling

Appen for iPhone og iPad ligger i `ios/` som et Xcode-prosjekt. Se [ios/README.md](ios/README.md).

```bash
npm run dev
```

```bash
npm test
```

Kode: `src/routes/` (én fil per modul), `views/` (EJS-maler), `public/` (CSS/JS), `src/db.js` (skjema og standarddata).
