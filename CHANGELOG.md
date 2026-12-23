# Endringslogg

Alle merkbare endringer i styreappen. Versjonene følger [semantisk versjonering](https://semver.org/lang/no/):

- **MAJOR** (1.x.x → 2.0.0): store endringer som kan kreve tiltak ved oppgradering
- **MINOR** (1.0.x → 1.1.0): nye funksjoner
- **PATCH** (1.0.0 → 1.0.1): feilrettinger og små justeringer

## [Ikke utgitt]

### Endret

- Månedskalenderen er flyttet fra forsiden til Kalender; forsiden viser neste 30 dager som liste.
- Kortere meny: Oversikt, Kalender, Styremøter, Økonomi, Avtaler og Oppgaver. Resten ligger under «Mer».
- Innloggingssidene og introen er marineblå. Innloggingsboksen er sølvfarget som i StyreAppen-logoen, med tydelig kontrast, også i mørk modus.
- Organisasjonen heter «forening» (og administratornivået «Foreningsadmin») fram til tilvalget «Skytterlag» slås på. Da heter den «skytterlag» og nivået «Skytterlagadmin». Typen følger tilvalget, også når plattformadministrator velger typen skytterlag. Førstegangsoppsettet oppretter en forening.
- DFS Skytter-ID brukes bare når organisasjonen har slått på tilvalget «Skytterlag». Uten tilvalget vises ikke Skytter-ID i medlemsregisteret, profilen, invitasjonen eller importene, og brukerne blir ikke spurt om den. Førstegangsoppsettet spør ikke lenger om Skytter-ID.
- Innlogging skjer bare med e-post. DFS Skytter-ID kan ikke lenger brukes til å logge inn, men brukes fortsatt til å koble brukeren til riktig medlem i skytterlaget.
- Innloggingen går i steg: først e-post, så passord. Steget med e-post avslører ikke om kontoen finnes.
- Registrering går også i steg: førstegangsoppsettet (laget → deg → passord) og invitasjonen til ny bruker (Skytter-ID → passord). Uten JavaScript vises alle feltene på én side som før.
- Lagets navn og logo (også i fanetittel og fane-ikon) vises først når passordet er godtatt. Den som er med i flere organisasjoner, kommer rett inn i den hen sist brukte, og kan bytte selv.
- DFS Skytter-ID kan bare brukes til innlogging i skytterlag. Andre foreninger logger inn med e-post, og innloggingssiden viser riktig ledetekst.

### Lagt til

- **Verv gjennom årene** (knapp under Styret): statistikk over styremedlemmer og vervene de har hatt. Viser hvor mange som sitter i styret nå og hvor mange som har sittet tidligere, snitt tid i styret og hvem som har sittet lengst. Per verv: hvem som har det nå, tidligere innehavere med år, og snitt antall år. Per person: alle verv med år, antall år i styret og første år. I tillegg en tabell med styret år for år. Historikken føres automatisk når verv endres (også ved innlesing fra MittDFS), og administrator kan legge inn tidligere år for hånd (også for personer som ikke lenger er i medlemsregisteret), og rette eller slette perioder. Valgkomiteen kan se siden.

- **Skytterlag: medlemsregisteret hentes i sin helhet fra MittDFS.** Med tilvalget «Skytterlag» kan medlemmer ikke legges til eller endres i appen, og kontingent registreres bare ved import. Nye medlemmer og endringer legges inn i MittDFS og hentes med «Importer fra MittDFS». Notater og verv (appens egne opplysninger) kan fortsatt endres. Foreninger uten tilvalget legger inn medlemmer for hånd som før.

- **Medlemsoversikt** (knapp under Medlemmer): antall aktive medlemmer, hvor mange som har betalt kontingent i år, i fjor og ett av de to siste årene, hvor mange som ikke har betalt på to år, og fordeling i skytterklassene (R, ER, J, EJ, 1–5, V55, V65, V73, andre og ikke registrert).
- **Kontingent per medlem og år.** Hentes fra MittDFS ved import (kolonner som «Betalt», «Sist betalt», «Kontingent» eller «Betalingsdato», eller «Ja» med en «År»-kolonne). Importen kan kjøres som «bare kontingentbetalinger», som ikke endrer medlemsdata eller legger til nye medlemmer. Kan også merkes for hånd på medlemmet eller for flere medlemmer samtidig i medlemslisten. Medlemslisten har en kolonne «Betalt».
- **Stevnedeltakelse** (knapp under Medlemmer): stevner per år fordelt på disiplinene (bane, felt, felthurtigskyting, stang, skogsløp, innendørs 15 m, annet), med antall skyttere og ulike stevner per år og de mest aktive skytterne de siste fem årene. Stevner har fått feltet «Disiplin»; mangler det, gjettes disiplinen ut fra stevnets navn.

- **Budsjett under Økonomi.** Ny fane «Budsjett» med budsjett per regnskapsår. Hver post knyttes til kontonumre (f.eks. «3200, 3400-3440»), og regnskapet per post hentes fra Tripletex (bevegelse per konto per måned) eller føres inn for hånd. Viser budsjett, regnskap, igjen/mangler og andel brukt per post, med strek for hvor langt året er kommet (jevn fordeling), fjorårets tall, summer for inntekter, kostnader og resultat, og varsel om poster over budsjett. Kontoer med bevegelse som ingen post dekker, vises som «Ikke i budsjettet». Hver post har egen side med diagram måned for måned mot budsjett og i fjor, snitt per måned og prognose. Budsjettet lages fra en mal med vanlige poster for skytterlag, fra fjorårets budsjett eller fra fjorårets regnskap, kan markeres som vedtatt med dato, og endrede beløp etter vedtak logges. Alle ser budsjettet; kasserer, styreleder og administrator endrer det.

- Xcode-prosjekt for en egen iPhone- og iPad-app (`ios/`). Se `ios/README.md`.
- Kommentarer på oppgaver: hvem som skrev, verv og tidspunkt. Ansvarlig, oppretter og tidligere kommentatorer får varsel, og man kan velge flere. Utvalgsmedlemmer med lesetilgang kan også kommentere.
- Søket tar med meldinger, bare i gruppene du er med i. Treff i sakens tittel, meldingene og navn på vedlegg.
- Meldinger: én innboks med sakene fra alle gruppene dine, med filtrene «Venter på meg», «Uavklart» og «Alle», og gruppen over hver sak. Skriv @navn for å spørre en bestemt person. Hver sak har tittel, tråd, vedlegg og status «Uavklart»/«Avklart», og kan gjøres til oppgave. Faste grupper for styret og hvert utvalg følger vervene. Alle i styret kan opprette egne grupper. Nye meldinger varsles som kommentarer, med ett ulest varsel per sak.
- Direktemeldinger til én person. Bare de to ser samtalen.
- Varslinger: bjelle med antall uleste i menyen, egen side «Varslinger», «Nye meldinger» øverst på forsiden, og merke med antallet på appikonet (iOS-appen og hjemskjerm-app).
- Økonomi: saldo på bankkontoer og fond (Driftskonto DNB og Fond DNB som utgangspunkt) med dato, resultat hittil i året mot samme tid i fjor, balanse (eiendeler, gjeld, egenkapital), ubetalte inngående og utgående fakturaer med forfalte i rødt, og forfall de neste 3 månedene. Appen samarbeider i dag med Tripletex og henter tallene derfra (hver tredje time eller med «Hent nå»); nøkkelen lagres kryptert. Ønsker dere et annet økonomisystem, ta kontakt. Uten kobling fører kasserer inn tallene.
- Ny forside: «Min oversikt» viser først det som venter på deg (påminnelser du har ansvar for, dine oppgaver og hendelser), så økonomien (bare for kasserer og styreleder), frister og avtalepunkter, neste 30 dager og påminnelser. Visningen «Styret» viser alt for hele styret, med alle åpne oppgaver, styret og hvem som er pålogget. Valget huskes. På mobil kan seksjonene legges sammen, og de mindre viktige starter lukket.
- Regnskapsprogram velges under Administrasjon → Organisasjonen (Tripletex er standard; også Fiken, Visma eAccounting, PowerOffice Go, Conta, 24SevenOffice, Uni Micro eller annet). Påminnelsen om regnskapet bruker navnet på programmet. Appen samarbeider i dag med Tripletex; ønsker dere et annet økonomisystem, ta kontakt.
- Kalender: egne hendelser som i Google Kalender (tittel, tid eller hele dagen, sted, videomøte, beskrivelse) med ansvarlige. De ansvarlige får e-post med kalenderfil når de settes på, når hendelsen endres eller avlyses, og påminnelse 3 uker og 1 uke før – samme regel som for frister og faste oppgaver.
- Kalender fra Outlook (og Google): lim inn den publiserte ICS-lenken, så vises hendelsene i kalenderen og på forsiden. Gjentakende hendelser, unntak og flyttede møter tas med. Kalenderne hentes hver time, eller med «Hent nå».
- Kalenderen i Google, Outlook og på telefonen: hemmelig abonnementslenke med alle møter, treninger, stevner, kurs, frister og hendelser. Én knapp for Google Kalender og iPhone/Mac, og veiledning for Outlook. Administratoren kan lage ny lenke hvis den kommer på avveie.
- Påminnelse om regnskapet: «Er Tripletex ajour? Inngående fakturaer? Bokføring gjort av regnskapsfører?» (kasserer).
- Ansvarlige verv på hver påminnelse, med navnet på den som har vervet. Den ansvarlige ser «Ditt ansvar». Faste ansvarlige: Tripletex – kasserer, MittDFS – styreleder/nestleder, Spond – kommunikasjonsansvarlig/ungdomsleder, e-post- og SMS-grupper – sekretær/styreleder/nestleder. Skytterlagadmin endrer dette under Administrasjon.
- Nytt verv: Kommunikasjonsansvarlig.
- Søk (i sidemenyen og på /sok) i inngåtte avtaler, styremøtesaker og vedtak, årsmøtesaker og vedtak, og e-post og notater. Alle ordene må finnes, uten hensyn til store og små bokstaver. Treffene vises gruppert, med utdrag, markerte ord og lenke, og søket kan avgrenses til én eller flere kilder.
- Avtaler: inngåtte avtaler og kontrakter med avtalepart, type, inngått-dato, periode, oppsigelse, beløp, vilkår og avtaledokument (fra Dokumenter). Aktive og avsluttede avtaler.
- Notater og e-post: korte notater, og e-post fra foreningens innboks (f.eks. Outlook) ved å lime inn teksten eller laste opp én eller flere meldinger som .eml. Avsender, mottakere, dato, emne og tekst hentes ut (også HTML-e-post og æøå). Outlook-filer i .msg-format kan ikke leses ennå.
- Frister og viktige avtalepunkter på forsiden: når en møtesak (styremøte eller årsmøte), en avtale eller et notat/en e-post lagres, kan den markeres som frist eller viktig avtalepunkt, med dato og kort tekst (tom tekst = vedtaket eller tittelen). Punktene kan også legges til i etterkant, vises på forsiden og under «Frister og avtalepunkter» med lenke til kilden, og kan krysses av som ferdige. Passerte frister vises i rødt.
- Organisasjonen velger selv om den kaller seg forening, klubb eller lag (Administrasjon → Organisasjonen). Navnet brukes i appen, blant annet i administratornivået (Foreningsadmin, Klubbadmin, Lagadmin). Med tilvalget «Skytterlag» heter den alltid skytterlag.
- Advarsel før tilvalget «Skytterlag» slås av: tilvalget gjelder hele organisasjonen, og siden viser hva som blir utilgjengelig til det slås på igjen. Det slås av først når administratoren bekrefter. Ingenting slettes.
- Tilvalg: organisasjonens administrator slår tilvalg på og av under Administrasjon, og de tas i bruk med en gang. Plattformadministrator kan også slå tilvalg på og av. Når et tilvalg slås av, skjules dataene, men de slettes ikke. Godkjenning av tilvalg hos plattformadministrator er laget, men satt på pause (kan slås på med `ADDON_APPROVAL=on`). Første tilvalg er «Skytterlag (DFS)». Skytterlag som fantes fra før, får tilvalget godkjent automatisk.
- Sikkerhetskopien (lesbar kopi) har nå dokumentene som PDF og Word, med lagets og hovedorganisasjonens logo i brevhodet: møteprotokoller (gjennomførte møter) og innkallinger, årsberetninger og stillingsinstrukser. Oppgaver, årshjul, arbeidslogg, styret og utvalg og utlånserklæringer følger med som PDF.
- Elektronisk signerte avsnitt (valgkomiteens innstilling, ungdomsleders beretning, revisjonsberetning) ligger som PDF med signaturene i mappen *Signerte dokumenter*. Signerte møteprotokoller kommer når signering av protokoller er på plass.
- Opplastede Word-, Excel-, PowerPoint-, OpenDocument- og RTF-filer får en PDF-kopi i eksporten når serveren har LibreOffice (kan slås av med `SOFFICE_PATH=off`). Originalen følger alltid med.
- PDF og Word lages uten nye avhengigheter, én fil om gangen mens zip-filen skrives.

- Ny StyreAppen-logo (Kvernsteinen) med undertekst «– et Kvernbitt Kraft-produkt –» og «mitiger med notoritet» i kursiv nederst på siden på innloggingssidene, og som fane-ikon når laget ikke har egen logo.
- Nye organisasjonstyper: volleyballklubb, speidergruppe og NROF-avdeling.
- Hovedorganisasjon med egen logo (Administrasjon › Hovedorganisasjon). Standard er DFS for skytterlag, Norges Volleyballforbund for volleyballklubber, Norges speiderforbund for speidergrupper og NROF for NROF-avdelinger. Navnet kan endres.
- Innkalling og protokoll har brevhode med lagets logo og navn til venstre og hovedorganisasjonens logo til høyre. Ny utskriftsvennlig innkalling med saksliste (Innkalling-knappen på møtet).
- Mal for styremøter: faste saker legges inn automatisk når et møte opprettes (godkjenning av innkalling og protokoll, oppfølging, perioderegnskap, orienteringer, eventuelt). Malen kan endres under Styremøter › Møtemal.
- Sakstyper (fast sak, orienterings-, diskusjons- og vedtakssak, eventuelt). Nye saker legges alltid foran «Eventuelt», og saksnumrene følger sakslisten.
- Automatisk innhold i sakslisten: lenke til forrige protokoll, åpne oppgaver og vedtak som ikke er fulgt opp.
- Ansvarlig og frist per vedtak, og vedtak kan markeres som fulgt opp.
- Deltakere fra styret (med verv) og fra utvalg (med utvalg og rolle), pluss gjester med valgfri rolle og e-post. Oppmøte (innkalt, til stede, forfall), møteleder og referent.
- Protokollen viser til stede, forfall, andre til stede, møteleder og referent, og har signaturlinjer.
- Kort intro (under 2 sekunder) på innloggingssiden. Vises én gang per nettleserøkt, kan hoppes over, og vises ikke når brukeren har slått på redusert bevegelse.

## [2.0.0] – 2026-12-05

Fase 0: StyreAppen for mange organisasjoner, med sikker innlogging og lagring.

### Lagt til
- **Flere organisasjoner i samme app.** Hver organisasjon har egen database og egen mappe for vedlegg (`data/orgs/<id>/`). Data fra én organisasjon vises aldri i en annen.
  - **Felles konto.** Én e-post og ett passord (med tofaktor) gjelder i alle styrer personen er med i. Rollen settes per organisasjon.
  - **Velg organisasjon.** Er du med i flere styrer, velger du organisasjon etter innlogging. Du kan bytte under «Bytt organisasjon» i menyen.
  - **Plattformadministrator** (`/plattform`) oppretter organisasjoner med type (skytterlag, idrettslag, forening, borettslag, AS) og første administrator, og kan avslutte en organisasjon. Siden krever tofaktor og viser ikke innholdet i organisasjonene.
  - Skytter-ID spørres bare om i skytterlag.

- **Alle innloggingstiltak (fase 0, del B):**
  - **Passkeys.** Logg inn med fingeravtrykk, ansikt eller PIN, uten passord. Passkeys legges til under Min profil eller når tofaktor settes opp. De teller som tofaktor og kan ikke brukes på falske nettsider. Bygget uten eksterne biblioteker (`src/webauthn.js`).
  - **Tofaktor for alle som kan endre noe:** administrator, tillitsvalgte og valgkomité. Kode fra mobilappen eller passkey. Bare lesebrukere klarer seg med passord.
  - **Kontosperre.** 10 feil forsøk på rad sperrer kontoen i en time, uansett IP-adresse, og eieren får e-post. «Glemt passord» eller administrator («Lås opp» under Styret) låser opp.
  - **Bekreft at det er deg** (passord og kode, eller passkey) før endring av brukere og roller, sikkerhetskopi, eksport av medlemmer, passkeys og plattformadministrasjon. Bekreftelsen gjelder i 15 minutter.
  - **Maks 30 dager per innlogging**, også ved aktivitet (`SESSION_MAX_DAYS`).
  - **Innloggingslogg.** Administrator ser alle forsøk for organisasjonens brukere (Administrasjon → Innloggingslogg). Hver bruker ser sine siste innlogginger under Min profil. Loggen slettes etter 12 måneder.
  - **Strengere passord:** minst 12 tegn. Vanlige passord, tallrekker og passord som ligner navn, e-post eller organisasjon avvises.

- **Kryptering av dokumenter (fase 0, del C).** Alle vedlegg krypteres med en egen nøkkel per organisasjon (AES-256-GCM), mens de lastes opp. Nøklene er låst med en hovednøkkel som skal ligge utenfor datadisken (`MASTER_KEY` / `MASTER_KEY_FILE`). Eldre vedlegg krypteres automatisk ved første oppstart.
- **Nattlig kryptert sikkerhetskopi** av hver aktiv organisasjon på serveren (`BACKUP_DIR`). Kopiene fra de siste 30 dagene og den første i hver måned i 12 måneder beholdes. `npm run backup` tar kopi med en gang.
- **Gjenoppretting per organisasjon** under Plattform. De andre organisasjonene røres ikke, og tilstanden før tas vare på som egen kopi.
- **Når en organisasjon slutter:** avslutt, ta full eksport (database, dokumenter og lesbar kopi), og slett for godt. Slettingen fjerner database, dokumenter, nøkkel, sikkerhetskopier, medlemskap og kontoer som ikke er med i andre organisasjoner.
- **Plattformlogg** for oppretting, avslutning, sikkerhetskopi, gjenoppretting, eksport og sletting.

### Endret
- Sikkerhetskopien som administrator laster ned, inneholder vedleggene ukryptert, slik at laget kan bruke den uten nøkkel.
- Oppsettsiden (`/oppsett`) er bare åpen når installasjonen ikke har noen kontoer.
- Nullstilling av tofaktor (mistet mobil) fjerner også kontoens passkeys.
- Passord, tofaktor, invitasjoner, enheter og økter ligger nå i plattformdatabasen (`data/platform.db`), ikke i lagets database.
- **Begrensning for administrator.** Administrator i én organisasjon kan ikke endre navn eller e-post, eller nullstille tofaktor, for en person som også er med i andre styrer.
- `npm run reset-2fa` bruker plattformdatabasen.

### Oppgradering
- En eksisterende installasjon blir automatisk organisasjon nr. 1 ved første oppstart. Filene blir liggende der de er, og innloggede brukere forblir innlogget.
- Den første aktive administratoren blir plattformadministrator.
- Ta sikkerhetskopi før oppgradering.
- Tillitsvalgte og valgkomité uten tofaktor blir bedt om å sette det opp (kode eller passkey) ved neste innlogging. Gi styret beskjed på forhånd.
- Eksisterende passord under 12 tegn virker fortsatt. Kravet gjelder neste gang passordet byttes.
- Passkeys krever HTTPS og at `BASE_URL` er satt til den offentlige adressen.
- **Hovednøkkel:** sett `MASTER_KEY` eller `MASTER_KEY_FILE` (utenfor datadisken) før første oppstart. Ellers lages `styreapp-master.key` i mappen over datamappen. Ta en kopi av nøkkelen et trygt sted. Uten den kan verken dokumenter eller sikkerhetskopier leses.
- Speil `BACKUP_DIR` til et annet sted i Norge.

## [1.15.0] – 2026-12-05

### Lagt til
- **Sikkerhet og personvern.** Ny side for brukerne (`/sikkerhet`) som forklarer innlogging, tilgang, lagring, sikkerhetskopi og personvern. Den viser hva som finnes i dag og hva som kommer i versjon 2.0.
  - Personvern: organisasjonen er behandlingsansvarlig og den som drifter appen er databehandler. Siden beskriver databehandleravtale, personvernerklæring, risikovurdering og rutine for sletting når et lag slutter.
  - Siden kan åpnes før innlogging. Den er lenket fra innloggingssiden, menyen og sikkerhetskopien under Administrasjon.
  - Teksten ligger i `docs/sikkerhet-og-personvern.md`.

## [1.14.0] – 2026-12-03

### Lagt til
- **Årshjulet som hjul.** Tolv måneder i sektorer med første måned i regnskapsåret øverst, og én ring per verv. Ytterst ligger styret med styremøtene og årsmøtet.
  - Hver aktivitet ligger i ringen til vervet som har ansvaret. Ferdige oppgaver har hake, og en rød viser markerer dagens dato.
  - Felt kan trykkes på for å gå til måneden. Regnskapsåret velges øverst.
- **Påminnelse for faste oppgaver** på e-post 3 uker og 1 uke før fristen, til oppgaven er satt til «Ferdig». Den går til den oppgaven er tildelt, ellers til den som har vervet (styret → styreleder) og til slutt Skytterlagadmin. Hver påminnelse sendes én gang og logges. Serveren sjekker hver time.
- Forsiden og årshjulet viser faste oppgaver med frist de neste 3 ukene som ikke er ferdige, og om de er startet.

### Endret
- «Ansvarlig» i årshjulet velges nå som ring (verv eller styret). Eksisterende aktiviteter er plassert ut fra teksten som sto der.
- «Lag oppgaver for året» tildeler oppgaven til den som har vervet, når det er én person.

## [1.13.0] – 2026-12-03

### Lagt til
- **Påminnelser på forsiden** for tillitsvalgte. Tre er lagt inn fra start:
  - Har alle medlemmer tilgang til lagets Spond?
  - Er MittDFS oppdatert? Nye medlemssøknader?
  - Er e-post- og SMS-grupper oppdatert med nye medlemmer?
- Knappen «Sjekket» (med valgfri kommentar) lagrer dato og navn og fører det i arbeidsloggen.
- Skytterlagadmin velger under *Administrasjon → Påminnelser på forsiden* hvilke påminnelser som vises, og kan endre tekst, rekkefølge og kategori, legge til nye og slette.

## [1.12.0] – 2026-12-03

### Lagt til
- **Arbeidslogg** (*Styret → Arbeidslogg*): utført arbeid med loggnummer, dato, hvem som gjorde det, innhold og eventuell referanse (bilagsnr., saksnr.).
  - Når en oppgave settes til «Ferdig», føres den automatisk i loggen med oppgavenummeret. Åpnes oppgaven igjen, fjernes linjen hvis den ikke er endret.
  - Annet arbeid, som regnskapsføring og endringer på konto, skrives inn direkte og kan kobles til en oppgave. Utført av kan være en bruker eller en annen person, f.eks. regnskapsfører.
  - 8 kategorier som Skytterlagadmin kan endre, skjule og utvide: Medlemmer, Økonomi og regnskap, Søknader og tilskudd, Våpen, bane og anlegg, Offentlige registre og rapporter, Stevner og arrangement, Styrearbeid, og Annet og diverse.
  - Filtrering på regnskapsår, kategori, person, oppgave og fritekst, og eksport til Excel (CSV).
  - Den som førte inn linjen, den som utførte arbeidet, og Skytterlagadmin kan endre. Bare Skytterlagadmin kan slette. Tidligere innhold tas vare på i aktivitetsloggen.
  - Revisor kan lese og eksportere. Valgkomiteen har ikke tilgang.
- Oppgaver har nummer og kan få kategori i arbeidsloggen. Hver oppgave lenker til sin logg og til «Før inn arbeid».
- Den lesbare sikkerhetskopien har fått `Arbeidslogg.csv`.

## [1.11.0] – 2026-12-02

### Lagt til
- **Tofaktorinnlogging** med kode fra en autentiseringsapp på mobilen (QR-kode og 10 reservekoder).
  - Påkrevd for Skytterlagadmin og valgfri for andre.
  - Skytterlagadmin kan nullstille tofaktor for andre.
  - Skriptet `npm run reset-2fa` er en nødløsning på serveren.
- **E-postvarsler** ved innlogging fra ny enhet, endret passord, e-post eller tilgangsnivå, deaktivert bruker, endringer i tofaktor og bruk av reservekode.
- *Min profil* viser enhetene man har logget inn fra.
- **Automatisk utlogging** etter 8 timer uten aktivitet (`SESSION_IDLE_HOURS`).
- **HSTS** når appen nås over HTTPS.
- **Dependabot** og **GitHub Actions**, som kjører tester og sikkerhetssjekk av programbibliotekene ved pull requests og ukentlig.

### Endret
- Når passordet endres, logges brukeren ut på alle andre enheter. Det gjelder også ved «glemt passord».

## [1.10.0] – 2026-12-02

### Lagt til
- **Lesbar kopi** i sikkerhetskopien (mappen `Lesbar`). Den kan åpnes uten appen:
  - alle dokumenter med riktige navn, i samme mappetre som i appen (Word, Excel, PDF)
  - medlemmer, styret og utvalg, våpen, ammunisjon og utlån som CSV for Excel, med æøå riktig
  - møter med saksliste, vedtak, notater og lenker til dokumentene, årsberetninger, stillingsinstrukser med sjekklister, årshjul, oppgaver og utlånserklæringer som Markdown-notater
  - mappen kan åpnes direkte i **Obsidian** («Open folder as vault»), og notatet «Start her» lenker til alt
- Knapp for å laste ned bare den lesbare kopien.

## [1.9.0] – 2026-12-02

### Lagt til
- **Sikkerhetskopi** under Administrasjon. Skytterlagadmin kan laste ned en zip-fil med databasen og alle vedlegg, eller bare databasen.
  - Kopien er et konsistent øyeblikksbilde, og innloggingsøkter er fjernet.
  - Den har med en LESMEG-fil som forklarer hvordan den legges tilbake.
  - Siden viser når siste kopi ble tatt, og av hvem.

## [1.8.0] – 2026-12-02

### Lagt til
- **Regnskapsår** velges under Administrasjon: 1.1–31.12, 1.10–30.9 (standard, vanligst) eller 1.11–31.10.
- Valget styrer årsmelding, årsberetning, revisjonsberetning, ungdomsutvalgets og valgkomiteens maler, ammunisjonsregnskapet og all årsstatistikk (møter, saker, treninger, stevner, ammunisjon). Et regnskapsår som ikke følger kalenderåret, vises som f.eks. «2025/26».

### Endret
- Årsoversiktene viser hvilken periode tallene gjelder.

## [1.7.0] – 2026-12-02

### Lagt til
- Nytt verv **Ammunisjonsansvarlig**, som kan registrere innkjøp og salg av ammunisjon.
- Sjekklister fra lagets instrukser for våpenansvarlig, ammunisjonsansvarlig, ungdomsleder og valgkomiteen. De legges inn én gang, og bare for verv som ikke har sjekklister fra før.
- Milepæler fra instruksene i årshjulet, blant annet hovedtelling 30.09, Frifond-frist 1.10 og valgkomiteens faser.
- Valgkomiteen kan se og krysse av i sin egen sjekkliste under Stillingsinstrukser.
- Revisor ser ammunisjonsbeholdningen per 30.09 ifølge registeret, til kontroll mot tellingen.

### Endret
- Malene i årsberetningen bygger nå på lagets instrukser og revisjonsmal:
  - Revisjonsberetningen følger lagets mal. Den dekker skytteråret 01.10–30.09.
  - Valgkomiteens innstilling gjelder årsmøtet i november, med to revisorer og en valgkomité på tre med rotasjon.
  - Ungdomsutvalgets årsberetning har innholdet fra Skytterboka § 6-6, med ungdomsskyttere per klasse (NU, R, ER, J) og årets kurs.
- Standplassleder: instruksene for bane gjelder 100 m, 200 m og 300 m, og innendørs 15 m og 50 m. Det tomme programmet «Innendørs / miniatyr 15 m» er fjernet.

## [1.6.0] – 2026-12-02

### Endret
- «Årsrapport» heter nå **Årsberetning** (mappe, meny, utkast). Eksisterende mappe får nytt navn automatisk.

### Lagt til
- Tre avsnitt i årsberetningen som skrives og godkjennes av andre enn styret:
  - **Valgkomiteens innstilling**: skrives av nivået Valgkomité eller vervet Valgkomité.
  - **Ungdomsleders beretning**: skrives av den som har vervet Ungdomsleder.
  - **Revisjonsberetning**: skrives av nivået Revisor eller vervet Revisor. Revisor får en mal å justere, og signerer.
- Hvert avsnitt har en mal fylt ut fra appen. Utkastet er bare synlig for den som skriver det, og publiseres i årsberetningen først når det godkjennes. Godkjenningen lagres med navn, sted og tidspunkt, og flere kan signere.
- En godkjent tekst kan redigeres. Endringen blir et nytt utkast, og årsberetningen viser forrige godkjente tekst til den er godkjent på nytt. Godkjenningen kan også trekkes tilbake.
- Ny side som viser hele årsberetningen klar for utskrift. Word-utkastet tar også med de godkjente avsnittene.

## [1.5.0] – 2026-12-02

### Lagt til
- Nytt tilgangsnivå **Valgkomité**, som tildeles av Skytterlagadmin. Valgkomiteen ser styret og utvalg, medlemsregisteret med e-post og telefon, og SkytterNorge (Skytterboka, Skytebaneguiden, Standplassleder, Kurskalender). Den kan ikke endre noe og har ikke tilgang til møter, dokumenter, kalender, våpen/ammo, treninger, stevner eller e-post. Enkeltdokumenter kan likevel deles direkte med en bruker i valgkomiteen.
- Eksisterende databaser oppgraderes automatisk ved oppstart.

## [1.4.0] – 2026-12-02

### Endret
- **Tilgangsnivåene heter nå Skytterlagadmin, Tillitsvalgt og Revisor** (tidligere Administrator, Styremedlem og Kun lesetilgang). Eksisterende brukere beholder nivået sitt med nytt navn. Bare Skytterlagadmin kan tildele nivåer.
- **Revisor** kan nå lese alt som trengs for revisjon: dokumenter som ikke er private, møter og protokoller, medlemsregisteret og våpen- og ammoregisteret. Revisor kan ikke endre noe eller sende e-post.
- Beskrivelse av hvert nivå vises under *Styret og tilganger*.

## [1.3.0] – 2026-12-02

### Lagt til
- **DFS Skytter-ID ved innlogging:** brukere uten registrert Skytter-ID blir bedt om å legge den inn etter innlogging (kan utsettes til neste innlogging). Feltet finnes også ved første gangs oppsett, i invitasjonen og under Min profil.
- **Innlogging med Skytter-ID** som alternativ til e-post.
- **Utvalg:** stevneutvalg, ungdomsutvalg o.l. med medlemmer og verv i utvalget, vist under Styret og på medlemssiden.
- **Les inn styre og utvalg fra MittDFS:** lim inn (eller last opp) oversikten over tillitsvalgte fra mittdfs.no. Appen foreslår medlem og verv, viser en forhåndsvisning og lagrer etter bekreftelse, med valg om å erstatte dagens verv.
- **Medlemsimport fra MittDFS-siden:** knapp som åpner medlemslisten i MittDFS, og import ved å lime inn tabellen eller laste opp lagret side (HTML) i tillegg til CSV.

### Sikkerhet
- En bruker kobles bare automatisk til et eksisterende medlem via Skytter-ID når e-postadressen stemmer, slik at ingen kan overta et annet medlems verv og rettigheter.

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
