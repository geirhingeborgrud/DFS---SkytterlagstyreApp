# Sikkerhet, sikkerhetskopi og personvern

Denne siden forklarer hvordan StyreAppen beskytter lagets opplysninger, hvordan sikkerhetskopi fungerer, og hva personvernreglene krever når appen brukes av flere organisasjoner.

Noen tiltak finnes allerede, mens andre kommer med versjon 2.0 (fase 0). Det er markert ved hvert punkt.

## 1. Sikkerhet

### Innlogging

| Tiltak | Status |
|---|---|
| Passord lagres bare som en kryptografisk hash (scrypt), aldri i klartekst | Finnes |
| To-trinns pålogging med kode fra app (for eksempel Google Authenticator eller Microsoft Authenticator), med reservekoder | Finnes |
| E-post til brukeren ved innlogging fra en ny enhet og ved endring av passord, tilgangsnivå eller to-trinns pålogging | Finnes |
| Automatisk utlogging etter 8 timer uten aktivitet | Finnes |
| Utlogging fra alle enheter når passordet endres | Finnes |
| Innloggingen stoppes i 15 minutter etter 8 feil forsøk fra samme nettverksadresse og konto | Finnes |
| Passkey (Face ID, fingeravtrykk eller PIN) som kan brukes i stedet for passord. Den virker bare på appens egen adresse og kan ikke lures inn på falske nettsider | Finnes |
| To-trinns pålogging (kode fra app eller passkey) påkrevd for alle som kan gjøre endringer. Bare lesebrukere kan klare seg med passord | Finnes |
| Kontoen sperres i én time etter 10 feil forsøk på rad, uansett hvor forsøkene kommer fra, og eieren får e-post. «Glemt passord» eller administrator låser opp | Finnes |
| Bekreftelse på nytt (passord og kode, eller passkey) før endring av brukere og roller, sikkerhetskopi, eksport av medlemmer, passkeys og plattformadministrasjon. Gjelder i 15 minutter. Signering og sletting av organisasjon får det samme når de kommer | Finnes |
| En innlogging varer høyst 30 dager, også ved aktivitet | Finnes |
| Innloggingslogg med alle forsøk, enhet og IP-adresse. Administrator ser loggen for sin organisasjon under Administrasjon, og hver bruker ser sine egne under Min profil. Loggen slettes etter 12 måneder | Finnes |
| Passord på minst 12 tegn. Vanlige passord, tallrekker og passord som ligner navn, e-post eller organisasjon avvises | Finnes |

### Tilgang i appen

- Hver bruker har en rolle: **Skytterlagadmin**, **Tillitsvalgt**, **Revisor** (bare lesing) eller **Valgkomité** (begrenset tilgang).
- Dokumenter har egne tilgangsnivåer: **Les**, **Rediger** og **Eier**.
- Viktige handlinger føres i en aktivitetslogg: innlogging fra ny enhet, endring av brukere og roller, to-trinns pålogging, sletting, sikkerhetskopi og endringer i arbeidsloggen.
- Appen bruker kryptert forbindelse (HTTPS) når den er satt opp på en egen nettadresse. Nettleseren får beskjed om aldri å bruke ukryptert forbindelse mot appen. Informasjonskapslene for innlogging kan ikke leses av skript, skjemaer er beskyttet mot forfalskede forespørsler, og sidene har streng innholdssikkerhet (Content-Security-Policy).
- Appen logger seg ikke inn på andre tjenester. Opplysningene sendes bare ut som e-post fra lagets egen e-postserver når noen i styret ber om det.

### Lagring og kryptering

| Tiltak | Status |
|---|---|
| Alle opplysninger lagres på serveren der appen kjører, ikke hos andre tjenester | Finnes |
| Server i et norsk datasenter | Kommer i 2.0 (valg av leverandør) |
| Hver organisasjon får egen database og egen dokumentmappe, adskilt fra de andre | Finnes |
| Dokumenter krypteres med en egen nøkkel per organisasjon (AES-256) | Kommer i 2.0 |
| Nøklene låses med en hovednøkkel som ligger utenfor datadisken | Kommer i 2.0 |
| Kryptert serverdisk | Kommer i 2.0 (driftsoppsett) |

## 2. Sikkerhetskopi

**I dag:** Skytterlagadmin tar sikkerhetskopi under **Administrasjon → Sikkerhetskopi**. Kopien er en zip-fil med databasen og, om ønsket, alle vedlegg. Den kan også inneholde en lesbar kopi (regneark og dokumenter i mapper), som kan åpnes uten appen. Innloggingsøkter tas aldri med i kopien. Appen viser når kopien sist ble tatt og av hvem.

**Fra versjon 2.0:**

- Appen tar en kryptert sikkerhetskopi av hver organisasjon hver natt.
- Kopier fra de siste 30 nettene og én kopi per måned i 12 måneder blir tatt vare på.
- Kopiene flyttes til et annet sted i Norge. Det settes opp av den som drifter serveren.
- Én organisasjon kan gjenopprettes uten at de andre berøres.
- Admin i hver organisasjon kan fortsatt laste ned en fullstendig, lesbar kopi selv.

**Anbefaling til hvert lag:** Last ned en lesbar kopi etter årsmøtet og ved bytte av styre, og oppbevar den der laget oppbevarer andre viktige dokumenter.

## 3. Personvern

### Hvem har ansvaret

- **Organisasjonen** (laget, foreningen eller selskapet) er **behandlingsansvarlig**. Den bestemmer hvilke opplysninger om medlemmer, styre og andre som legges inn, og hva de brukes til.
- **Den som tilbyr og drifter StyreAppen** for andre organisasjoner er **databehandler**. Databehandleren behandler opplysningene bare på vegne av organisasjonen og etter dens instrukser.

Når appen tilbys til andre organisasjoner, må dette være på plass:

| Krav | Innhold |
|---|---|
| **Databehandleravtale** med hver organisasjon | Hva som behandles, formålet, sikkerhetstiltak, taushetsplikt, bruk av underleverandører (for eksempel serverleverandør), varsling ved brudd innen 72 timer, og hva som skjer når avtalen opphører |
| **Personvernerklæring** | Forklarer brukere og medlemmer hvilke opplysninger som lagres, hvorfor, hvor lenge, hvem som har tilgang, og hvordan de kan be om innsyn, retting og sletting |
| **Risikovurdering** | Vurdering av hva som kan gå galt (uvedkommende tilgang, tap av data, feil utsending), hvor alvorlig det er, og hvilke tiltak som reduserer risikoen. Oppdateres ved større endringer. |
| **Rutine for sletting når et lag slutter** | Organisasjonen får en fullstendig eksport. Deretter slettes database, dokumenter og nøkler. Sikkerhetskopier slettes når lagringstiden er ute. Slettingen bekreftes skriftlig. |

### Hvilke opplysninger appen lagrer

- Brukere: navn, e-post, telefon, rolle og verv, og innloggingshistorikk.
- Medlemmer: opplysninger importert fra forbundets register (for eksempel MittDFS), som navn, kontaktinfo og medlemskap.
- For skytterlag: våpen med serienummer og våpenkortnummer, utlån og salg av ammunisjon.
- Møtedokumenter, protokoller, oppgaver, arbeidslogg og andre dokumenter styret laster opp.

### God praksis for styret

- Legg bare inn det laget trenger. Skriv aldri passord, personnummer eller helseopplysninger i fritekstfelt.
- Fjern tilgang for personer som går ut av styret.
- Slett eller anonymiser opplysninger når de ikke lenger trengs, med unntak av det som må oppbevares etter regnskaps- eller våpenregler.
- Meld fra til styreleder og den som drifter appen med en gang hvis dere mistenker at uvedkommende har fått tilgang.
