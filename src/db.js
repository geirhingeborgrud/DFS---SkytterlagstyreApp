'use strict';
const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const { ringFromText } = require('./helpers');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS members (
  id          INTEGER PRIMARY KEY,
  shooter_id  TEXT UNIQUE,              -- skytter-ID / skytternummer fra MittDFS
  first_name  TEXT NOT NULL,
  last_name   TEXT NOT NULL,
  birth_date  TEXT,
  email       TEXT,
  phone       TEXT,
  address     TEXT,
  postal_code TEXT,
  city        TEXT,
  class       TEXT,
  active      INTEGER NOT NULL DEFAULT 1,
  notes       TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Betalt medlemskontingent per kalenderår (ført for hånd eller fra import av medlemslisten)
CREATE TABLE IF NOT EXISTS member_payments (
  member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  year      INTEGER NOT NULL,
  paid_on   TEXT,
  source    TEXT NOT NULL DEFAULT 'manuell',
  PRIMARY KEY (member_id, year)
);

CREATE TABLE IF NOT EXISTS member_roles (
  member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  role      TEXT NOT NULL,
  PRIMARY KEY (member_id, role)
);

-- Vervhistorikk: hvem som har hatt hvilke verv, fra og til dato. Føres automatisk når verv
-- endres (triggere på member_roles), og administrator kan legge inn tidligere år for hånd.
CREATE TABLE IF NOT EXISTS role_terms (
  id        INTEGER PRIMARY KEY,
  member_id INTEGER REFERENCES members(id) ON DELETE SET NULL,
  name      TEXT,                          -- navn når personen ikke er i medlemsregisteret
  role      TEXT NOT NULL,
  from_date TEXT,
  to_date   TEXT,                          -- NULL = har vervet nå
  source    TEXT NOT NULL DEFAULT 'auto',  -- auto | manuell | start
  note      TEXT
);
CREATE INDEX IF NOT EXISTS idx_role_terms ON role_terms(member_id, role, to_date);
CREATE TRIGGER IF NOT EXISTS trg_role_terms_ins AFTER INSERT ON member_roles BEGIN
  -- Fjernet og satt på igjen samme dag (f.eks. når verv lagres på nytt): fortsett perioden
  UPDATE role_terms SET to_date = NULL WHERE member_id = NEW.member_id AND role = NEW.role AND to_date = date('now');
  INSERT INTO role_terms (member_id, role, from_date, source)
    SELECT NEW.member_id, NEW.role, date('now'), 'auto'
    WHERE NOT EXISTS (SELECT 1 FROM role_terms WHERE member_id = NEW.member_id AND role = NEW.role AND to_date IS NULL);
END;
CREATE TRIGGER IF NOT EXISTS trg_role_terms_del AFTER DELETE ON member_roles BEGIN
  UPDATE role_terms SET to_date = date('now') WHERE member_id = OLD.member_id AND role = OLD.role AND to_date IS NULL;
  -- Satt på og fjernet samme dag: ingen periode
  DELETE FROM role_terms WHERE member_id = OLD.member_id AND role = OLD.role AND source = 'auto' AND from_date = date('now') AND to_date = date('now');
END;

CREATE TABLE IF NOT EXISTS users (
  id             INTEGER PRIMARY KEY,
  name           TEXT NOT NULL,
  email          TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash  TEXT,
  role           TEXT NOT NULL DEFAULT 'styre' CHECK (role IN ('admin','styre','les','valg')),
  phone          TEXT,
  member_id      INTEGER REFERENCES members(id) ON DELETE SET NULL,
  last_seen      INTEGER,
  active         INTEGER NOT NULL DEFAULT 1,
  invite_token   TEXT,
  invite_expires TEXT,
  totp_secret    TEXT,                       -- tofaktor: hemmelig nøkkel (base32)
  totp_enabled   INTEGER NOT NULL DEFAULT 0,
  totp_last_step INTEGER,                    -- siste brukte kodeperiode (hindrer gjenbruk av kode)
  totp_recovery  TEXT,                       -- JSON-liste med hashede reservekoder
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Enheter (nettlesere) brukeren har logget inn fra – brukes til varsel ved innlogging fra ny enhet
CREATE TABLE IF NOT EXISTS user_devices (
  id          INTEGER PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_hash TEXT NOT NULL,
  user_agent  TEXT,
  ip          TEXT,
  first_seen  TEXT NOT NULL DEFAULT (datetime('now')),
  last_seen   TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (user_id, device_hash)
);

-- Avsnitt i årsberetningen som skrives og godkjennes av valgkomité, ungdomsleder og revisor
CREATE TABLE IF NOT EXISTS report_sections (
  id             INTEGER PRIMARY KEY,
  year           INTEGER NOT NULL,
  section        TEXT NOT NULL CHECK (section IN ('valgkomite','ungdom','revisjon')),
  draft_text     TEXT,
  draft_by       INTEGER REFERENCES users(id) ON DELETE SET NULL,
  draft_at       TEXT,
  approved_text  TEXT,
  approved_at    TEXT,
  signatures     TEXT NOT NULL DEFAULT '[]',   -- JSON: [{ userId, name, title, place, at }]
  UNIQUE (year, section)
);

CREATE TABLE IF NOT EXISTS sessions (
  sid     TEXT PRIMARY KEY,
  data    TEXT NOT NULL,
  expires INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS folders (
  id        INTEGER PRIMARY KEY,
  parent_id INTEGER REFERENCES folders(id) ON DELETE CASCADE,
  name      TEXT NOT NULL,
  key       TEXT UNIQUE,                -- faste systemmapper, f.eks. 'styremoter'
  sort      INTEGER NOT NULL DEFAULT 0,
  UNIQUE (parent_id, name)
);

CREATE TABLE IF NOT EXISTS documents (
  id                 INTEGER PRIMARY KEY,
  title              TEXT NOT NULL,
  description        TEXT,
  folder_id          INTEGER REFERENCES folders(id) ON DELETE SET NULL,
  owner_id           INTEGER NOT NULL REFERENCES users(id),
  default_access     TEXT NOT NULL DEFAULT 'read' CHECK (default_access IN ('none','read','edit')),
  current_version_id INTEGER,
  created_at         TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at         TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS document_versions (
  id            INTEGER PRIMARY KEY,
  document_id   INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  version       INTEGER NOT NULL,
  stored_name   TEXT NOT NULL,
  original_name TEXT NOT NULL,
  mime          TEXT,
  size          INTEGER NOT NULL,
  note          TEXT,
  uploaded_by   INTEGER REFERENCES users(id),
  uploaded_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS document_permissions (
  document_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  level       TEXT NOT NULL CHECK (level IN ('read','edit','owner')),
  PRIMARY KEY (document_id, user_id)
);

CREATE TABLE IF NOT EXISTS meetings (
  id         INTEGER PRIMARY KEY,
  type       TEXT NOT NULL DEFAULT 'styremote' CHECK (type IN ('styremote','arsmote')),
  title      TEXT NOT NULL,
  starts_at  TEXT NOT NULL,
  ends_at    TEXT,
  location   TEXT,
  meet_url   TEXT,
  folder_id  INTEGER REFERENCES folders(id) ON DELETE SET NULL,
  status     TEXT NOT NULL DEFAULT 'planlagt' CHECK (status IN ('planlagt','gjennomfort','avlyst')),
  notes      TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS meeting_items (
  id          INTEGER PRIMARY KEY,
  meeting_id  INTEGER NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  number      INTEGER NOT NULL,
  year        INTEGER NOT NULL,
  title       TEXT NOT NULL,
  description TEXT,
  decision    TEXT,
  sort        INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS meeting_attendees (
  meeting_id INTEGER NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  member_id  INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  PRIMARY KEY (meeting_id, member_id)
);

-- Andre som deltar på møtet uten å være medlem (revisor, gjester, innledere …)
CREATE TABLE IF NOT EXISTS meeting_guests (
  id         INTEGER PRIMARY KEY,
  meeting_id INTEGER NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  role       TEXT,
  email      TEXT,
  status     TEXT NOT NULL DEFAULT 'til_stede' CHECK (status IN ('innkalt','til_stede','forfall'))
);

CREATE TABLE IF NOT EXISTS meeting_documents (
  meeting_id  INTEGER NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  document_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  PRIMARY KEY (meeting_id, document_id)
);

CREATE TABLE IF NOT EXISTS annual_items (
  id          INTEGER PRIMARY KEY,
  month       INTEGER NOT NULL CHECK (month BETWEEN 1 AND 12),
  day         INTEGER CHECK (day BETWEEN 1 AND 31),
  title       TEXT NOT NULL,
  description TEXT,
  responsible TEXT,
  ring        TEXT                       -- ring i årshjulet: 'styret' eller et verv (styreleder, kasserer …)
);

-- Påminnelser som er sendt for faste oppgaver i årshjulet (3 uker og 1 uke før frist)
CREATE TABLE IF NOT EXISTS annual_reminders_sent (
  id             INTEGER PRIMARY KEY,
  annual_item_id INTEGER NOT NULL REFERENCES annual_items(id) ON DELETE CASCADE,
  due_date       TEXT NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('3u','1u')),
  recipients     TEXT,
  sent_at        TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (annual_item_id, due_date, kind)
);

CREATE TABLE IF NOT EXISTS tasks (
  id             INTEGER PRIMARY KEY,
  title          TEXT NOT NULL,
  description    TEXT,
  due_date       TEXT,
  assignee_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  status         TEXT NOT NULL DEFAULT 'apen' CHECK (status IN ('apen','pagar','ferdig')),
  annual_item_id INTEGER REFERENCES annual_items(id) ON DELETE SET NULL,
  year           INTEGER,
  meeting_id     INTEGER REFERENCES meetings(id) ON DELETE SET NULL,
  category_id    INTEGER REFERENCES work_log_categories(id) ON DELETE SET NULL, -- kategori i arbeidsloggen når oppgaven er ferdig
  created_by     INTEGER REFERENCES users(id),
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS emails (
  id           INTEGER PRIMARY KEY,
  sender_id    INTEGER REFERENCES users(id),
  subject      TEXT NOT NULL,
  body         TEXT NOT NULL,
  recipients   TEXT NOT NULL,
  document_ids TEXT NOT NULL DEFAULT '[]',
  mode         TEXT NOT NULL DEFAULT 'vedlegg',
  status       TEXT NOT NULL,
  error        TEXT,
  sent_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Våpen og våpendeler
CREATE TABLE IF NOT EXISTS weapons (
  id               INTEGER PRIMARY KEY,
  kind             TEXT NOT NULL CHECK (kind IN ('rifle','del')),
  part_type        TEXT,               -- for våpendeler: pipe, sluttstykke, kasse …
  manufacturer     TEXT,
  model            TEXT,
  caliber          TEXT,
  serial_number    TEXT,
  card_number      TEXT,               -- våpenkortnummer
  card_holder      TEXT,               -- registrert innehaver iht. våpenkort
  card_document_id INTEGER REFERENCES documents(id) ON DELETE SET NULL,
  storage          TEXT,               -- oppbevaringssted
  status           TEXT NOT NULL DEFAULT 'aktiv' CHECK (status IN ('aktiv','utlant','service','avhendet')),
  acquired_date    TEXT,
  notes            TEXT,
  created_at       TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS ammo_types (
  id       INTEGER PRIMARY KEY,
  name     TEXT NOT NULL,
  caliber  TEXT,
  unit     TEXT NOT NULL DEFAULT 'skudd',
  price    REAL,                         -- standard salgspris per enhet
  min_stock INTEGER,
  active   INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS ammo_transactions (
  id           INTEGER PRIMARY KEY,
  ammo_type_id INTEGER NOT NULL REFERENCES ammo_types(id),
  kind         TEXT NOT NULL CHECK (kind IN ('kjop','salg','justering')),
  quantity     INTEGER NOT NULL,         -- positivt tall; fortegn utledes av kind (justering kan være negativ)
  unit_price   REAL,
  date         TEXT NOT NULL,
  member_id    INTEGER REFERENCES members(id) ON DELETE SET NULL,
  counterparty TEXT,                     -- leverandør, eller kjøper som ikke er medlem
  paid         INTEGER NOT NULL DEFAULT 0,
  note         TEXT,
  created_by   INTEGER REFERENCES users(id),
  created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS loans (
  id          INTEGER PRIMARY KEY,
  weapon_id   INTEGER NOT NULL REFERENCES weapons(id),
  member_id   INTEGER NOT NULL REFERENCES members(id),
  from_date   TEXT NOT NULL,
  to_date     TEXT,
  purpose     TEXT,
  text        TEXT NOT NULL,             -- ferdig utfylt erklæring (kan redigeres)
  status      TEXT NOT NULL DEFAULT 'aktiv' CHECK (status IN ('aktiv','returnert')),
  returned_at TEXT,
  emailed_at  TEXT,
  created_by  INTEGER REFERENCES users(id),
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Treninger og stevner
CREATE TABLE IF NOT EXISTS trainings (
  id          INTEGER PRIMARY KEY,
  title       TEXT NOT NULL,
  date        TEXT NOT NULL,
  start_time  TEXT,
  end_time    TEXT,
  location    TEXT,
  discipline  TEXT,
  leader      TEXT,                      -- skyteleder
  notes       TEXT,
  series      TEXT                       -- felles id for gjentakende treninger
);

CREATE TABLE IF NOT EXISTS competitions (
  id          INTEGER PRIMARY KEY,
  name        TEXT NOT NULL,
  date        TEXT NOT NULL,
  end_date    TEXT,
  location    TEXT,
  organizer   TEXT,
  own_event   INTEGER NOT NULL DEFAULT 0,
  signup_deadline TEXT,
  url         TEXT,
  notes       TEXT
);

CREATE TABLE IF NOT EXISTS competition_participants (
  competition_id INTEGER NOT NULL REFERENCES competitions(id) ON DELETE CASCADE,
  member_id      INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  class          TEXT,
  result         TEXT,
  PRIMARY KEY (competition_id, member_id)
);

-- Stillingsinstrukser: sjekklister per verv
CREATE TABLE IF NOT EXISTS checklists (
  id    INTEGER PRIMARY KEY,
  role  TEXT NOT NULL,
  title TEXT NOT NULL,
  sort  INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS checklist_items (
  id           INTEGER PRIMARY KEY,
  checklist_id INTEGER NOT NULL REFERENCES checklists(id) ON DELETE CASCADE,
  text         TEXT NOT NULL,
  sort         INTEGER NOT NULL DEFAULT 0,
  done_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  done_at      TEXT
);

-- SkytterNorge: Skytterboka (søkbar tekst per side) og kurs
CREATE TABLE IF NOT EXISTS reference_books (
  id          INTEGER PRIMARY KEY,
  title       TEXT NOT NULL,
  year        INTEGER,
  issuu_url   TEXT,
  document_id INTEGER REFERENCES documents(id) ON DELETE SET NULL,
  page_count  INTEGER,
  page_offset INTEGER NOT NULL DEFAULT 0,  -- PDF-side minus trykt sidetall
  indexed_at  TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS reference_pages (
  book_id INTEGER NOT NULL REFERENCES reference_books(id) ON DELETE CASCADE,
  page    INTEGER NOT NULL,
  text    TEXT NOT NULL,
  norm    TEXT NOT NULL,
  PRIMARY KEY (book_id, page)
);

CREATE TABLE IF NOT EXISTS courses (
  id              INTEGER PRIMARY KEY,
  title           TEXT NOT NULL,
  course_type     TEXT,
  date            TEXT NOT NULL,
  end_date        TEXT,
  start_time      TEXT,
  location        TEXT,
  organizer       TEXT,
  signup_deadline TEXT,
  url             TEXT,
  notes           TEXT,
  created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS course_participants (
  course_id INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  status    TEXT NOT NULL DEFAULT 'pameldt' CHECK (status IN ('pameldt','bestatt','ikke_bestatt','trukket')),
  PRIMARY KEY (course_id, member_id)
);

-- Standplasslederinstrukser per skyteprogram (bane/felt)
CREATE TABLE IF NOT EXISTS range_programs (
  id           INTEGER PRIMARY KEY,
  discipline   TEXT NOT NULL CHECK (discipline IN ('bane','felt','annet')),
  name         TEXT NOT NULL,
  description  TEXT,
  instruction  TEXT,                     -- teksten standplassleder leser/følger
  source       TEXT,                     -- f.eks. «Skytterboka 2027, s. 45»
  search_terms TEXT,                     -- søk i Skytterboka for dette programmet
  folder_id    INTEGER REFERENCES folders(id) ON DELETE SET NULL,
  reviewed_at  TEXT,
  reviewed_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_at   TEXT,
  updated_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  sort         INTEGER NOT NULL DEFAULT 0
);

-- Utvalg (stevneutvalg, ungdomsutvalg …) med medlemmer og verv i utvalget
CREATE TABLE IF NOT EXISTS committees (
  id          INTEGER PRIMARY KEY,
  name        TEXT NOT NULL UNIQUE COLLATE NOCASE,
  description TEXT,
  sort        INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS committee_members (
  committee_id INTEGER NOT NULL REFERENCES committees(id) ON DELETE CASCADE,
  member_id    INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  role         TEXT NOT NULL DEFAULT 'Medlem',
  PRIMARY KEY (committee_id, member_id)
);

CREATE TABLE IF NOT EXISTS activity_log (
  id         INTEGER PRIMARY KEY,
  user_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  action     TEXT NOT NULL,
  details    TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Arbeidslogg: hva som er gjort, når, av hvem – fra ferdige oppgaver eller skrevet inn direkte
CREATE TABLE IF NOT EXISTS work_log_categories (
  id          INTEGER PRIMARY KEY,
  name        TEXT NOT NULL UNIQUE,
  description TEXT,
  sort        INTEGER NOT NULL DEFAULT 0,
  active      INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS work_log (
  id             INTEGER PRIMARY KEY,               -- loggnummer
  done_date      TEXT NOT NULL,                     -- dato arbeidet ble utført (YYYY-MM-DD)
  category_id    INTEGER REFERENCES work_log_categories(id) ON DELETE SET NULL,
  performed_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  performed_name TEXT,                              -- navnet lagres også, så loggen tåler at brukeren slettes
  content        TEXT NOT NULL,
  reference      TEXT,                              -- bilagsnr., saksnr. o.l.
  task_id        INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
  task_title     TEXT,
  source         TEXT NOT NULL DEFAULT 'manuell' CHECK (source IN ('manuell','oppgave')),
  created_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  updated_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_at     TEXT
);
-- Påminnelser på forsiden (Skytterlagadmin velger hvilke som vises)
CREATE TABLE IF NOT EXISTS reminders (
  id                INTEGER PRIMARY KEY,
  text              TEXT NOT NULL,
  details           TEXT,
  active            INTEGER NOT NULL DEFAULT 1,
  sort              INTEGER NOT NULL DEFAULT 0,
  category_id       INTEGER REFERENCES work_log_categories(id) ON DELETE SET NULL, -- kategori når «Sjekket» føres i arbeidsloggen
  last_checked_at   TEXT,
  last_checked_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  last_checked_name TEXT,
  created_at        TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_worklog_date ON work_log(done_date);
CREATE INDEX IF NOT EXISTS idx_worklog_task ON work_log(task_id);

CREATE INDEX IF NOT EXISTS idx_docs_folder ON documents(folder_id);
CREATE INDEX IF NOT EXISTS idx_versions_doc ON document_versions(document_id);
CREATE INDEX IF NOT EXISTS idx_tasks_due ON tasks(due_date);
CREATE INDEX IF NOT EXISTS idx_items_meeting ON meeting_items(meeting_id);

-- Inngåtte avtaler og kontrakter
CREATE TABLE IF NOT EXISTS agreements (
  id           INTEGER PRIMARY KEY,
  title        TEXT NOT NULL,
  counterparty TEXT,                         -- avtalepart (kommune, utleier, leverandør …)
  category     TEXT,                         -- leie, sponsor, leverandør, samarbeid …
  signed_date  TEXT,
  start_date   TEXT,
  end_date     TEXT,
  notice       TEXT,                         -- oppsigelse/fornyelse, f.eks. «3 måneder før utløp»
  value        TEXT,                         -- beløp/vederlag som tekst
  description  TEXT,                         -- viktigste vilkår
  document_id  INTEGER REFERENCES documents(id) ON DELETE SET NULL,
  status       TEXT NOT NULL DEFAULT 'aktiv' CHECK (status IN ('aktiv','avsluttet')),
  created_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at   TEXT
);

-- Notater og e-poster (limt inn eller lastet opp som .eml fra f.eks. Outlook)
CREATE TABLE IF NOT EXISTS notes (
  id          INTEGER PRIMARY KEY,
  kind        TEXT NOT NULL DEFAULT 'notat' CHECK (kind IN ('notat','epost')),
  title       TEXT NOT NULL,
  body        TEXT,
  from_addr   TEXT,
  to_addr     TEXT,
  sent_at     TEXT,                          -- dato e-posten ble sendt (YYYY-MM-DD HH:MM)
  file_name   TEXT,                          -- opprinnelig filnavn ved opplasting
  created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Frister og viktige avtalepunkter på forsiden, markert fra møtesaker, møter, avtaler og notater
CREATE TABLE IF NOT EXISTS highlights (
  id          INTEGER PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('frist','avtalepunkt')),
  title       TEXT NOT NULL,
  due_date    TEXT,
  source_type TEXT NOT NULL CHECK (source_type IN ('sak','avtale','notat')),
  source_id   INTEGER NOT NULL,
  done_at     TEXT,
  done_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
-- Økonomi: bankkontoer og fond (saldo med dato), og ubetalte fakturaer. Hentes fra Tripletex eller føres inn av kasserer.
CREATE TABLE IF NOT EXISTS econ_accounts (
  id            INTEGER PRIMARY KEY,
  name          TEXT NOT NULL,
  kind          TEXT NOT NULL DEFAULT 'bank' CHECK (kind IN ('bank','fond')),
  ledger_number INTEGER,                 -- kontonummer i regnskapet (f.eks. 1920)
  balance       REAL,
  balance_date  TEXT,
  source        TEXT NOT NULL DEFAULT 'manuell',
  sort          INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS econ_invoices (
  id         INTEGER PRIMARY KEY,
  direction  TEXT NOT NULL CHECK (direction IN ('inn','ut')), -- inn = fra leverandør (vi skal betale), ut = til kunde/medlem (vi skal ha betalt)
  party      TEXT,
  number     TEXT,
  description TEXT,
  amount     REAL NOT NULL,              -- utestående beløp
  invoice_date TEXT,
  due_date   TEXT,
  paid_at    TEXT,
  source     TEXT NOT NULL DEFAULT 'manuell',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_econ_invoices_due ON econ_invoices(paid_at, due_date);

-- Budsjett per regnskapsår, med poster som knyttes til kontonumre i regnskapet
CREATE TABLE IF NOT EXISTS budgets (
  id           INTEGER PRIMARY KEY,
  year         INTEGER NOT NULL UNIQUE,   -- regnskapsåret (navngitt etter året det slutter i)
  status       TEXT NOT NULL DEFAULT 'utkast' CHECK (status IN ('utkast','vedtatt')),
  approved_on  TEXT,                      -- dato vedtatt på årsmøtet
  actual_as_of TEXT,                      -- dato for regnskapstall ført for hånd
  note         TEXT,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS budget_lines (
  id            INTEGER PRIMARY KEY,
  budget_id     INTEGER NOT NULL REFERENCES budgets(id) ON DELETE CASCADE,
  kind          TEXT NOT NULL CHECK (kind IN ('inntekt','kostnad')),
  name          TEXT NOT NULL,
  accounts      TEXT,                     -- f.eks. «3200, 3400-3440»
  amount        REAL NOT NULL DEFAULT 0,
  actual_manual REAL,                     -- regnskap hittil ført for hånd (uten Tripletex)
  note          TEXT,
  sort          INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_budget_lines ON budget_lines(budget_id, kind, sort);
CREATE TABLE IF NOT EXISTS budget_changes (
  id         INTEGER PRIMARY KEY,
  budget_id  INTEGER NOT NULL REFERENCES budgets(id) ON DELETE CASCADE,
  user_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  text       TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- Bevegelse per konto per måned fra Tripletex (rå verdi: inntekter er negative)
CREATE TABLE IF NOT EXISTS econ_ledger_months (
  account INTEGER NOT NULL,
  month   TEXT NOT NULL,                  -- YYYY-MM
  name    TEXT,
  amount  REAL NOT NULL,
  PRIMARY KEY (account, month)
);

-- Egne hendelser i kalenderen (som i Google Kalender), med ansvarlige som får e-post
CREATE TABLE IF NOT EXISTS calendar_events (
  id          INTEGER PRIMARY KEY,
  title       TEXT NOT NULL,
  starts_at   TEXT NOT NULL,            -- YYYY-MM-DD eller YYYY-MM-DDTHH:MM (norsk tid)
  ends_at     TEXT,
  all_day     INTEGER NOT NULL DEFAULT 0,
  location    TEXT,
  description TEXT,
  meet_url    TEXT,
  created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT
);
CREATE INDEX IF NOT EXISTS idx_calendar_events_start ON calendar_events(starts_at);
CREATE TABLE IF NOT EXISTS calendar_event_people (
  event_id INTEGER NOT NULL REFERENCES calendar_events(id) ON DELETE CASCADE,
  user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (event_id, user_id)
);
CREATE TABLE IF NOT EXISTS calendar_event_reminders_sent (
  event_id INTEGER NOT NULL REFERENCES calendar_events(id) ON DELETE CASCADE,
  start_date TEXT NOT NULL,
  kind     TEXT NOT NULL,                -- 3u / 1u
  recipients TEXT,
  sent_at  TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (event_id, start_date, kind)
);
-- Abonnerte kalendere (Outlook, Google m.fl.) via publisert ICS-lenke, og hendelsene derfra
CREATE TABLE IF NOT EXISTS calendar_feeds (
  id          INTEGER PRIMARY KEY,
  name        TEXT NOT NULL,
  url         TEXT NOT NULL,
  active      INTEGER NOT NULL DEFAULT 1,
  last_sync_at TEXT,
  last_error  TEXT,
  event_count INTEGER,
  created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS calendar_feed_events (
  id          INTEGER PRIMARY KEY,
  feed_id     INTEGER NOT NULL REFERENCES calendar_feeds(id) ON DELETE CASCADE,
  uid         TEXT NOT NULL,
  title       TEXT NOT NULL,
  date        TEXT NOT NULL,
  time        TEXT,
  end_date    TEXT,
  end_time    TEXT,
  all_day     INTEGER NOT NULL DEFAULT 0,
  location    TEXT,
  description TEXT
);
CREATE INDEX IF NOT EXISTS idx_feed_events_date ON calendar_feed_events(date);

CREATE INDEX IF NOT EXISTS idx_highlights_open ON highlights(done_at, due_date);
CREATE INDEX IF NOT EXISTS idx_highlights_source ON highlights(source_type, source_id);

-- Kommentarer på oppgaver, og varsler til dem som følger oppgaven
CREATE TABLE IF NOT EXISTS task_comments (
  id         INTEGER PRIMARY KEY,
  task_id    INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  user_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  body       TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_task_comments_task ON task_comments(task_id, id);

CREATE TABLE IF NOT EXISTS notifications (
  id         INTEGER PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL,
  actor_id   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  task_id    INTEGER REFERENCES tasks(id) ON DELETE CASCADE,
  comment_id INTEGER REFERENCES task_comments(id) ON DELETE CASCADE,
  text       TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  read_at    TEXT
);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, read_at);

-- Nøkkel som lar iOS-appen hente antall uleste varsler i bakgrunnen (bare antallet, ingen innhold)
CREATE TABLE IF NOT EXISTS app_badge_tokens (
  id           INTEGER PRIMARY KEY,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash   TEXT NOT NULL UNIQUE,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  last_used_at TEXT
);

-- Meldinger: grupper med saker. «styret» og «utvalg» er faste grupper som følger styret og utvalgene.
CREATE TABLE IF NOT EXISTS msg_groups (
  id           INTEGER PRIMARY KEY,
  name         TEXT NOT NULL,
  description  TEXT,
  kind         TEXT NOT NULL DEFAULT 'egen' CHECK (kind IN ('egen','styret','utvalg')),
  scope        TEXT,  -- 'styret' eller 'utvalg:<id>': hvilke deladministratorer som styrer gruppen
  committee_id INTEGER REFERENCES committees(id) ON DELETE SET NULL,
  created_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  archived_at  TEXT
);
-- Medlemmer lagt til for hånd (faste grupper får i tillegg styret/utvalget automatisk)
CREATE TABLE IF NOT EXISTS msg_group_members (
  group_id INTEGER NOT NULL REFERENCES msg_groups(id) ON DELETE CASCADE,
  user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (group_id, user_id)
);
-- Deladministratorer: kan opprette og styre grupper for styret ('styret') eller et utvalg ('utvalg:<id>')
CREATE TABLE IF NOT EXISTS msg_deladmins (
  scope   TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (scope, user_id)
);
CREATE TABLE IF NOT EXISTS msg_cases (
  id          INTEGER PRIMARY KEY,
  group_id    INTEGER NOT NULL REFERENCES msg_groups(id) ON DELETE CASCADE,
  title       TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'uavklart' CHECK (status IN ('uavklart','avklart')),
  created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  resolved_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  resolved_at TEXT,
  last_at     TEXT NOT NULL DEFAULT (datetime('now')),
  task_id     INTEGER REFERENCES tasks(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_msg_cases_group ON msg_cases(group_id, last_at);
CREATE TABLE IF NOT EXISTS msg_messages (
  id         INTEGER PRIMARY KEY,
  case_id    INTEGER NOT NULL REFERENCES msg_cases(id) ON DELETE CASCADE,
  user_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  kind       TEXT NOT NULL DEFAULT 'melding' CHECK (kind IN ('melding','system')),
  body       TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_msg_messages_case ON msg_messages(case_id, id);
CREATE TABLE IF NOT EXISTS msg_files (
  id            INTEGER PRIMARY KEY,
  message_id    INTEGER NOT NULL REFERENCES msg_messages(id) ON DELETE CASCADE,
  stored_name   TEXT NOT NULL,
  original_name TEXT NOT NULL,
  mime          TEXT,
  size          INTEGER
);
-- Hva hver bruker har lest i hver sak
CREATE TABLE IF NOT EXISTS msg_reads (
  case_id      INTEGER NOT NULL REFERENCES msg_cases(id) ON DELETE CASCADE,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  last_read_id INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (case_id, user_id)
);
`;

// Kategorier i arbeidsloggen (kan endres, skjules og utvides under Arbeidslogg → Kategorier)
const DEFAULT_WORK_LOG_CATEGORIES = [
  ['Medlemmer', 'Innmelding, utmelding, kontingent, medlemsregister og ungdomsarbeid.'],
  ['Økonomi og regnskap', 'Bokføring, bilag, fakturaer, bank og konto, disponenter og fullmakter, forsikring. Skriv aldri passord eller koder i loggen.'],
  ['Søknader og tilskudd', 'Momskompensasjon, lokale aktivitetsmidler (LAM), Grasrotandelen, kommunale tilskudd og sponsorer.'],
  ['Våpen, bane og anlegg', 'Våpen og ammunisjon, våpenkort og søknader til politiet, vedlikehold av bane, skiver og elektronikk, banegodkjenning og nøkler.'],
  ['Offentlige registre og rapporter', 'Brønnøysundregistrene, Idrettsregistreringen og rapporter til skyttersamlaget og DFS.'],
  ['Stevner og arrangement', 'Stevner, kurs og opplæring, dugnader og andre arrangementer.'],
  ['Styrearbeid', 'Møter, innkallinger, protokoller, oppfølging av vedtak, avtaler, styreappen og tilganger.'],
  ['Annet og diverse', 'Det som ikke passer i noen annen kategori.'],
];
// Påminnelser på forsiden: [tekst, forklaring, kategori i arbeidsloggen]
// Ansvarlige verv for de faste påminnelsene (kommaseparerte nøkler fra BOARD_ROLES)
const REMINDER_RESPONSIBLE = {
  'Er Tripletex ajour? Inngående fakturaer? Bokføring gjort av regnskapsfører?': 'kasserer',
  'Er MittDFS oppdatert? Nye medlemssøknader?': 'styreleder,nestleder',
  'Har alle medlemmer tilgang til lagets Spond?': 'kommunikasjonsansvarlig,ungdomsleder',
  'Er e-post- og SMS-grupper oppdatert med nye medlemmer?': 'sekretar,styreleder,nestleder',
};
const TRIPLETEX_REMINDER = ['Er Tripletex ajour? Inngående fakturaer? Bokføring gjort av regnskapsfører?',
  'Sjekk at inngående fakturaer er registrert og betalt eller godkjent i Tripletex, og at regnskapsfører har bokført bilagene.', 'Økonomi og regnskap'];

const DEFAULT_REMINDERS = [
  ['Har alle medlemmer tilgang til lagets Spond?', 'Sjekk at nye medlemmer er invitert, og at de som har sluttet, er fjernet.', 'Medlemmer'],
  ['Er MittDFS oppdatert? Nye medlemssøknader?', 'Behandle nye medlemssøknader i MittDFS, og les inn oppdatert medlemsliste under Medlemmer.', 'Medlemmer'],
  ['Er e-post- og SMS-grupper oppdatert med nye medlemmer?', 'Legg nye medlemmer inn i lagets e-postlister og SMS-grupper, og fjern dem som har sluttet.', 'Medlemmer'],
];

// Kategoriene fra v1.12.0 slås sammen til de nye (egne kategorier laget av laget røres ikke)
const OLD_WORK_LOG_CATEGORIES = {
  'Regnskap og bilag': 'Økonomi og regnskap',
  'Bank og betaling': 'Økonomi og regnskap',
  'Avtaler og forsikring': 'Økonomi og regnskap',
  'Kontingent og medlemsregister': 'Medlemmer',
  'Ungdom': 'Medlemmer',
  'Våpen og ammunisjon': 'Våpen, bane og anlegg',
  'Bane og anlegg': 'Våpen, bane og anlegg',
  'Rapportering og offentlige registre': 'Offentlige registre og rapporter',
  'Stevner og arrangementer': 'Stevner og arrangement',
  'Kurs og opplæring': 'Stevner og arrangement',
  'Styrearbeid og møter': 'Styrearbeid',
  'IT og tilganger': 'Styrearbeid',
  'Annet': 'Annet og diverse',
};

// [key, navn, foreldernøkkel]. Systemmapper med nøkkel brukes av appen og kan ikke slettes.
const DEFAULT_FOLDERS = [
  ['styremoter', 'Styremøter', null],
  ['storre-saker', 'Større saker', null],
  ['referat-eksterne', 'Møtereferat, eksterne', null],
  ['arsmoter', 'Årsmøter', null],
  ['innkallinger', 'Innkallinger', 'arsmoter'],
  ['arsrapport', 'Årsberetning', null],
  ['arsmeldinger', 'Årsmeldinger', null],
  ['vapenkort', 'Våpenkort', null],
  ['utlan', 'Utlånserklæringer', null],
  ['stillingsinstrukser', 'Stillingsinstrukser', null],
  ['skytterboka', 'Skytterboka', null],
  ['standplassleder', 'Standplasslederinstrukser', null],
  ['okonomi', 'Økonomi', null],
  ['lover', 'Lover og vedtekter', null],
  ['annet', 'Annet', null],
];

// Forslag til årshjul. Frister varierer mellom lag/kretser og over tid –
// styret bør kontrollere mot lagets lov, kretsens og DFS' gjeldende frister.
const DEFAULT_ANNUAL = [
  [1, null, 'Forberede årsmøtet', 'Årsberetning, regnskap, budsjett og innkomne saker. Kontroller frist for innkalling i lagets lov.', 'Leder / sekretær'],
  [1, null, 'Avslutte regnskapet for fjoråret', 'Klargjøre regnskap for revisjon.', 'Kasserer'],
  [1, null, 'Medlemskontingent', 'Sende ut kontingent og oppdatere medlemsregisteret.', 'Kasserer'],
  [2, null, 'Revisjon av regnskap', 'Revisor gjennomgår regnskapet før årsmøtet.', 'Kasserer'],
  [2, null, 'Årsmøte', 'Gjennomføre årsmøtet etter lagets lov. Protokoll signeres og arkiveres.', 'Leder'],
  [3, null, 'Konstituering av nytt styre', 'Første styremøte: fordele roller, signaturrett og tilganger i appen.', 'Leder'],
  [3, null, 'Oppdatere Brønnøysundregistrene', 'Melde endringer i styre og signaturrett etter årsmøtet.', 'Sekretær'],
  [3, null, 'Rapportere til krets/DFS', 'Årsberetning, tillitsvalgte og medlemstall iht. frister fra krets/DFS.', 'Sekretær'],
  [4, null, 'Banedugnad og klargjøring av skytebanen', 'Klargjøre skiver, standplass og anlegg for utendørssesongen.', 'Baneansvarlig'],
  [4, null, 'Sikkerhetsgjennomgang av skytebanen', 'Gå gjennom baneinstruks, sikkerhetsrutiner og skyteledere.', 'Baneansvarlig'],
  [5, null, 'Sesongstart utendørs', 'Terminliste, treningstider og skyteledere publiseres.', 'Leder'],
  [6, null, 'Påmelding til stevner', 'Følge opp påmelding til kretsstevner og Landsskytterstevnet.', 'Stevneansvarlig'],
  [8, null, 'Momskompensasjon', 'Levere grunnlag for momskompensasjon iht. frist fra DFS/krets.', 'Kasserer'],
  [9, null, 'Søknader om tilskudd', 'Kommunale/regionale tilskudd, Grasrotandelen m.m.', 'Kasserer'],
  [10, null, 'Innendørssesong', 'Planlegge innendørssesongen og ungdomsarbeid.', 'Leder'],
  [10, null, 'Valgkomiteen starter arbeidet', 'Valgkomiteen kartlegger hvem som er på valg.', 'Valgkomité'],
  [11, null, 'Budsjett og aktivitetsplan for neste år', 'Utkast til budsjett og plan til behandling i styret.', 'Kasserer / leder'],
  [12, null, 'Ferdighetsmerker og resultater', 'Registrere og rapportere resultater/ferdighetsmerker for sesongen.', 'Sekretær'],
  [12, null, 'Årsavslutning', 'Premieutdeling og oppsummering av året.', 'Styret'],
];

// Sjekklister fra lagets instrukser for tillitsvalgte (2026). Legges inn én gang, og bare
// for verv som ikke har sjekklister fra før.
const DEFAULT_CHECKLISTS = {
  vapenansvarlig: ['Våpenkontroll og internkontroll', [
    'Gyldig våpenkort ved utlån: låntaker har vist gyldig våpenkort for kaliberet før utlån eller overlevering av lagsvåpen',
    'Avstemming med register: lagets oversikt over lagsvåpen og våpendeler er avstemt mot Våpenregisteret i Brønnøysund',
    'Hovedtelling: fysisk telling av rifler, vitale våpendeler og patroner i alle kaliber før regnskapsavslutning 30.09',
    'Lagring og alarm: våpenrom, FG-godkjente skap og forsikringsgodkjent alarm fungerer, og tilgangslogg føres',
    'Hovedpuss: grundig puss og kontroll av mekanisk funksjon og sikkerhetsmekanismer på alle lagsvåpen',
  ]],
  ammunisjonsansvarlig: ['Ammunisjonskontroll og varetelling', [
    'Hovedtelling 30.09: fullstendig telling av varelager for patroner i alle kaliber til regnskapsavslutningen',
    'Regnskapsavstemming: inntekter fra ammunisjonssalg er avstemt mot bilag og kasseoppgjør sammen med kasserer',
  ]],
  ungdomsleder: ['Internkontroll i ungdomsarbeidet', [
    'Politiattest: gyldig barneomsorgsattest er innhentet for ungdomsleder og alle trenere/instruktører med ansvar for mindreårige',
    'Utstyr, lagsvåpen og ammunisjon: rekruttvåpen, remmer, jakker og hørselvern er kontrollert og tilpasset, og utlån er fulgt opp med våpen- og ammunisjonsansvarlig',
    'Trenerkompetanse: minst én ansvarlig instruktør på trening har DFS ungdomslederkurs eller tilsvarende',
    'Tilskudd og Frifond: søknad og rapportering for Frifond og kommunale tilskudd er levert innen fristen',
    'Kommunikasjon: terminliste, treningstider og stevneinformasjon er delt med skyttere og foresatte i god tid',
  ]],
  valgkomite: ['Valgkomiteens arbeid mot årsmøtet i november', [
    'Mai–juni (oppstart): komiteen har møttes og har oversikt over verv som står på valg',
    'Juli–august (kartlegging): kontakt med tillitsvalgte som står for tur til å fratre – gjenvalg eller avløsning er avklart',
    'September–oktober (nominasjon): ledige verv er besatt, og kandidatene har takket ja; kompetanse og kjønnsbalanse er vurdert',
    'November (innstilling): innstillingen er ferdig, godkjent i appen og sendt til styret med sakspapirene til årsmøtet',
    'Habilitet: medlemmer som selv er foreslått, eller er nær familie med en kandidat, har ikke deltatt i behandlingen av vervet',
  ]],
};

// Milepæler fra instruksene som legges inn i årshjulet (én gang).
const INSTRUCTION_ANNUAL = [
  [5, null, 'Valgkomiteen: oppstart', 'Møte i valgkomiteen og oversikt over verv som står på valg.', 'Valgkomité'],
  [7, null, 'Valgkomiteen: kartlegging', 'Dialog med sittende tillitsvalgte om gjenvalg eller avløsning.', 'Valgkomité'],
  [9, null, 'Valgkomiteen: nominasjon', 'Søk etter nye kandidater og avklaringer.', 'Valgkomité'],
  [11, null, 'Valgkomiteens innstilling', 'Ferdig valgliste til styret og årsmøtet i november.', 'Valgkomité'],
  [4, null, 'Vårklargjøring og innskyting av lagsvåpen', 'Innskyting bane 100 m / 200 m før utendørssesongen.', 'Våpenansvarlig'],
  [8, null, 'Hovedpuss av våpen og våpendeler', 'Hovedpuss og kontroll av alle lagsvåpen (juli–september).', 'Våpenansvarlig'],
  [9, 30, 'Hovedtelling av våpen, deler og ammunisjon', 'Fysisk telling av rifler, vitale våpendeler og patroner i alle kaliber til regnskapsavslutningen 30.09.', 'Våpenansvarlig / ammunisjonsansvarlig'],
  [8, null, 'Innkjøp av ammunisjon til innendørssesongen', 'Sikre tilstrekkelig lager av .22 LR til 15 m (august–desember).', 'Ammunisjonsansvarlig'],
  [10, 1, 'Frifond-rapportering', 'Frist for rapportering av Frifond-midler.', 'Ungdomsleder'],
  [10, null, 'Ungdom: nytt skytterår og Skyteskole 1', 'Ungdomsutvalgets årsberetning ferdigstilles. Oppstart innendørs 15 m og høstens Skyteskole 1.', 'Ungdomsleder'],
  [11, null, 'Ungdomsutvalget konstitueres', 'Fordele treneroppgaver og hente inn politiattester for nye instruktører.', 'Ungdomsleder'],
];

// Standardmal for utlånserklæring. Laget bør erstatte denne med gjeldende mal fra
// MittDFS (Administrasjon → Innstillinger → Utlånsmal), slik at ordlyden er oppdatert.
const DEFAULT_LOAN_TEMPLATE = `ERKLÆRING OM UTLÅN AV VÅPEN

Utlåner: {lag}

Låntaker
Navn: {navn}
Fødselsdato: {fodselsdato}
Skytter-ID: {skytterid}
Adresse: {adresse}

Våpen/våpendel
Type: {vapentype}
Fabrikat/modell: {fabrikat}
Kaliber: {kaliber}
Serienummer: {serienummer}
Våpenkortnummer: {vapenkort}

Utlånsperiode: {fra} – {til}
Formål: {formal}

Låntaker bekrefter å ha lest og forstått gjeldende regler for oppbevaring, transport og bruk av
skytevåpen, og at våpenet kun skal brukes til det formålet som er oppgitt. Våpenet skal oppbevares
forsvarlig og leveres tilbake til utlåner innen utlånsperiodens slutt.

Sted/dato: ______________________ {dato}

______________________________          ______________________________
Utlåner ({lag})                          Låntaker ({navn})
`;

// Standard programliste – kan endres i appen. Instrukstekstene fylles inn fra Skytterboka / DFS.
const DEFAULT_RANGE_PROGRAMS = [
  ['bane', 'Grunnlag / innledende', 'Ordinært baneprogram, liggende/stående/knestående etter klasse.', 'standplassleder grunnlag'],
  ['bane', 'Omgang', 'Omganger i baneskyting.', 'standplassleder omgang'],
  ['bane', 'Finale', 'Finaleskyting.', 'standplassleder finale'],
  ['bane', 'Stang', 'Stangskyting.', 'standplassleder stang'],
  ['bane', 'Felthurtig', 'Felthurtig på bane.', 'standplassleder felthurtig'],
  ['bane', 'Innskyting og prøveskudd', 'Innskyting / prøveserier før konkurranse og trening.', 'standplassleder prøveskudd'],
  ['felt', 'Feltskyting – standplass', 'Kommandoer og prosedyre ved hvert hold i feltløypa.', 'standplassleder feltskyting'],
  ['felt', 'Feltskyting – skifte og forflytning mellom hold', 'Våpenhåndtering ved forflytning mellom standplasser.', 'standplassleder forflytning'],
  ['annet', 'Trening og rekrutt', 'Trening, rekrutt- og ungdomsskyting.', 'standplassleder trening'],
];

function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON;');
  if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);
  migrate(db);
  seed(db);
  return db;
}

/** Oppgraderinger av eksisterende databaser. */
function migrate(db) {
  // v1.7.0: standplasslederinstruksen for bane gjelder også innendørs 15 m / 50 m – fjern det
  // tomme innendørsprogrammet (beholdes hvis laget har lagt inn tekst eller dokumenter)
  const indoor = db.prepare("SELECT id, folder_id FROM range_programs WHERE discipline = 'annet' AND name = 'Innendørs / miniatyr 15 m' AND (instruction IS NULL OR TRIM(instruction) = '')").get();
  if (indoor && !(indoor.folder_id && db.prepare('SELECT 1 FROM documents WHERE folder_id = ?').get(indoor.folder_id))) {
    db.prepare('DELETE FROM range_programs WHERE id = ?').run(indoor.id);
  }
  // v1.6.0: «Årsrapport» heter nå «Årsberetning»
  db.exec("UPDATE folders SET name = 'Årsberetning' WHERE key = 'arsrapport' AND name = 'Årsrapport'");
  // v1.5.0: nytt tilgangsnivå «valg» (valgkomité) – SQLite kan ikke endre CHECK, så users-tabellen bygges om
  const usersSql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'").get().sql;
  if (!usersSql.includes("'valg'")) {
    const createSql = SCHEMA.match(/CREATE TABLE IF NOT EXISTS users \([\s\S]*?\n\);/)[0]
      .replace('CREATE TABLE IF NOT EXISTS users', 'CREATE TABLE users_new');
    db.exec('PRAGMA foreign_keys = OFF;');
    try {
      tx(db, () => {
        db.exec(createSql);
        const cols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name).join(', ');
        db.exec(`INSERT INTO users_new (${cols}) SELECT ${cols} FROM users`);
        db.exec('DROP TABLE users');
        db.exec('ALTER TABLE users_new RENAME TO users');
      });
    } finally {
      db.exec('PRAGMA foreign_keys = ON;');
    }
  }
  // v1.11.0: tofaktorinnlogging
  const cols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  if (!cols.includes('totp_secret')) db.exec('ALTER TABLE users ADD COLUMN totp_secret TEXT');
  if (!cols.includes('totp_enabled')) db.exec('ALTER TABLE users ADD COLUMN totp_enabled INTEGER NOT NULL DEFAULT 0');
  if (!cols.includes('totp_last_step')) db.exec('ALTER TABLE users ADD COLUMN totp_last_step INTEGER');
  if (!cols.includes('totp_recovery')) db.exec('ALTER TABLE users ADD COLUMN totp_recovery TEXT');
  // v1.14.0: hver aktivitet i årshjulet ligger i en ring (styret eller et verv)
  if (!db.prepare('PRAGMA table_info(annual_items)').all().some((c) => c.name === 'ring')) {
    db.exec('ALTER TABLE annual_items ADD COLUMN ring TEXT');
  }
  // v2.1.0: møtemal – sakstype, automatisk innhold, ansvarlig og frist per sak, oppmøte og møteledelse
  const addCols = (table, defs) => {
    const have = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    for (const [name, def] of defs) if (!have.includes(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${def}`);
  };
  addCols('meeting_items', [['kind', "TEXT NOT NULL DEFAULT 'vedtak'"], ['auto', 'TEXT'], ['responsible', 'TEXT'], ['due_date', 'TEXT'], ['followed_up_at', 'TEXT']]);
  addCols('meeting_attendees', [['status', "TEXT NOT NULL DEFAULT 'innkalt'"], ['role', 'TEXT']]);
  addCols('meetings', [['chair', 'TEXT'], ['secretary', 'TEXT']]);
  addCols('reminders', [['responsible', 'TEXT']]); // ansvarlige verv, kommaseparert (f.eks. «styreleder,nestleder»)
  addCols('competitions', [['discipline', 'TEXT']]); // bane, felt, skogslop … (se src/member-stats.js)
  addCols('msg_groups', [['direct', 'INTEGER NOT NULL DEFAULT 0']]); // 1 = direktemelding mellom to personer
  addCols('notifications', [['case_id', 'INTEGER REFERENCES msg_cases(id) ON DELETE CASCADE']]); // varsel om melding i en sak
  // v1.12.0: oppgaver kan ha kategori i arbeidsloggen
  if (!db.prepare('PRAGMA table_info(tasks)').all().some((c) => c.name === 'category_id')) {
    db.exec('ALTER TABLE tasks ADD COLUMN category_id INTEGER REFERENCES work_log_categories(id) ON DELETE SET NULL');
  }
}

function seed(db) {
  // Opprett manglende systemmapper (også i eksisterende databaser etter oppgradering)
  const ins = db.prepare('INSERT INTO folders (key, name, parent_id, sort) VALUES (?, ?, ?, ?)');
  DEFAULT_FOLDERS.forEach(([key, name, parent], i) => {
    if (db.prepare('SELECT 1 FROM folders WHERE key = ?').get(key)) return;
    const parentId = parent ? db.prepare('SELECT id FROM folders WHERE key = ?').get(parent).id : null;
    const taken = db.prepare('SELECT id FROM folders WHERE parent_id IS ? AND name = ?').get(parentId, name);
    if (taken) db.prepare('UPDATE folders SET key = ? WHERE id = ?').run(key, taken.id);
    else ins.run(key, name, parentId, i);
  });
  // Programliste for standplasslederinstrukser (selve instrukstekstene legges inn av laget fra DFS sine kilder)
  if (!db.prepare('SELECT 1 FROM range_programs LIMIT 1').get()) {
    const insP = db.prepare('INSERT INTO range_programs (discipline, name, description, search_terms, sort) VALUES (?, ?, ?, ?, ?)');
    DEFAULT_RANGE_PROGRAMS.forEach(([d, n, desc, terms], i) => insP.run(d, n, desc, terms, i));
  }
  if (!db.prepare('SELECT 1 FROM reference_books LIMIT 1').get()) {
    db.prepare('INSERT INTO reference_books (title, year, issuu_url) VALUES (?, ?, ?)')
      .run('Skytterboka 2027', 2027, 'https://issuu.com/dfs.no/docs/skytterboka_2027');
  }
  if (!db.prepare('SELECT 1 FROM ammo_types LIMIT 1').get()) {
    const ins = db.prepare('INSERT INTO ammo_types (name, caliber, unit) VALUES (?, ?, ?)');
    ins.run('6,5×55 (DFS-patron)', '6,5×55', 'skudd');
    ins.run('.22 LR', '.22 LR', 'skudd');
  }
  if (getSetting(db, 'loan_template') == null) setSetting(db, 'loan_template', DEFAULT_LOAN_TEMPLATE);
  const hasAnnual = db.prepare('SELECT COUNT(*) AS n FROM annual_items').get().n;
  if (!hasAnnual) {
    const ins = db.prepare('INSERT INTO annual_items (month, day, title, description, responsible) VALUES (?, ?, ?, ?, ?)');
    for (const row of DEFAULT_ANNUAL) ins.run(...row);
  }
  if (!getSetting(db, 'seed_arbeidslogg_v2')) {
    tx(db, () => {
      const insC = db.prepare('INSERT OR IGNORE INTO work_log_categories (name, description, sort) VALUES (?, ?, ?)');
      DEFAULT_WORK_LOG_CATEGORIES.forEach(([n, d], i) => insC.run(n, d, (i + 1) * 10));
      const byName = (n) => db.prepare('SELECT id FROM work_log_categories WHERE name = ?').get(n);
      for (const [oldName, newName] of Object.entries(OLD_WORK_LOG_CATEGORIES)) {
        const old = byName(oldName);
        if (!old) continue;
        const target = byName(newName).id;
        db.prepare('UPDATE work_log SET category_id = ? WHERE category_id = ?').run(target, old.id);
        db.prepare('UPDATE tasks SET category_id = ? WHERE category_id = ?').run(target, old.id);
        db.prepare('DELETE FROM work_log_categories WHERE id = ?').run(old.id);
      }
      DEFAULT_WORK_LOG_CATEGORIES.forEach(([n], i) => db.prepare('UPDATE work_log_categories SET sort = ? WHERE name = ?').run((i + 1) * 10, n));
      setSetting(db, 'seed_arbeidslogg_v2', '1');
    });
  }
  if (!getSetting(db, 'seed_paminnelser_v1')) {
    tx(db, () => {
      DEFAULT_REMINDERS.forEach(([text, details, cat], i) => {
        const c = db.prepare('SELECT id FROM work_log_categories WHERE name = ?').get(cat);
        db.prepare('INSERT INTO reminders (text, details, sort, category_id) VALUES (?, ?, ?, ?)').run(text, details, (i + 1) * 10, c ? c.id : null);
      });
      setSetting(db, 'seed_paminnelser_v1', '1');
    });
  }
  // Vervhistorikk: dagens verv blir startpunktet (fra-året kan rettes av administrator)
  if (!getSetting(db, 'seed_vervhistorikk_v1')) {
    tx(db, () => {
      db.prepare(`INSERT INTO role_terms (member_id, role, from_date, source)
                  SELECT r.member_id, r.role, date('now'), 'start' FROM member_roles r
                  WHERE NOT EXISTS (SELECT 1 FROM role_terms t WHERE t.member_id = r.member_id AND t.role = r.role AND t.to_date IS NULL)`).run();
      setSetting(db, 'seed_vervhistorikk_v1', '1');
    });
  }
  // Økonomi: driftskonto og fond i DNB som utgangspunkt (navn og kontonummer kan endres av kasserer)
  if (!getSetting(db, 'seed_okonomi_v1')) {
    tx(db, () => {
      if (!db.prepare('SELECT 1 FROM econ_accounts').get()) {
        db.prepare("INSERT INTO econ_accounts (name, kind, ledger_number, sort) VALUES ('Driftskonto DNB', 'bank', 1920, 10), ('Fond DNB', 'fond', NULL, 20)").run();
      }
      setSetting(db, 'seed_okonomi_v1', '1');
    });
  }
  // v2: påminnelse om regnskapet (Tripletex) først, og ansvarlige verv på de faste påminnelsene
  if (!getSetting(db, 'seed_paminnelser_v2')) {
    tx(db, () => {
      const [text, details, cat] = TRIPLETEX_REMINDER;
      if (!db.prepare("SELECT 1 FROM reminders WHERE text LIKE '%Tripletex%'").get()) {
        const c = db.prepare('SELECT id FROM work_log_categories WHERE name = ?').get(cat);
        const first = db.prepare('SELECT COALESCE(MIN(sort), 10) AS n FROM reminders').get().n;
        db.prepare('INSERT INTO reminders (text, details, sort, category_id) VALUES (?, ?, ?, ?)').run(text, details, first - 5, c ? c.id : null);
      }
      for (const [t, roles] of Object.entries(REMINDER_RESPONSIBLE)) {
        db.prepare('UPDATE reminders SET responsible = ? WHERE text = ? AND responsible IS NULL').run(roles, t);
      }
      setSetting(db, 'seed_paminnelser_v2', '1');
    });
  }
  if (!getSetting(db, 'seed_instrukser_v1')) {
    tx(db, () => {
      for (const [role, [title, items]] of Object.entries(DEFAULT_CHECKLISTS)) {
        if (db.prepare('SELECT 1 FROM checklists WHERE role = ?').get(role)) continue;
        const id = db.prepare('INSERT INTO checklists (role, title) VALUES (?, ?)').run(role, title).lastInsertRowid;
        items.forEach((t, i) => db.prepare('INSERT INTO checklist_items (checklist_id, text, sort) VALUES (?, ?, ?)').run(id, t, i));
      }
      for (const row of INSTRUCTION_ANNUAL) {
        if (!db.prepare('SELECT 1 FROM annual_items WHERE title = ?').get(row[2])) {
          db.prepare('INSERT INTO annual_items (month, day, title, description, responsible) VALUES (?, ?, ?, ?, ?)').run(...row);
        }
      }
      setSetting(db, 'seed_instrukser_v1', '1');
    });
  }
  // Plasser aktiviteter uten ring ut fra teksten i «Ansvarlig»
  for (const it of db.prepare('SELECT id, responsible FROM annual_items WHERE ring IS NULL').all()) {
    db.prepare('UPDATE annual_items SET ring = ? WHERE id = ?').run(ringFromText(it.responsible), it.id);
  }
}

/** Kjør fn inne i en transaksjon. */
/** Kjører fn i en transaksjon. Nøstede kall bruker savepoint, så de kan kombineres. */
function tx(db, fn) {
  if (db.isTransaction) {
    db.exec('SAVEPOINT tx_inner');
    try {
      const r = fn();
      db.exec('RELEASE tx_inner');
      return r;
    } catch (e) {
      db.exec('ROLLBACK TO tx_inner');
      db.exec('RELEASE tx_inner');
      throw e;
    }
  }
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

function getSetting(db, key, fallback = null) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

function setSetting(db, key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, value == null ? null : String(value));
}

function logActivity(db, userId, action, details) {
  db.prepare('INSERT INTO activity_log (user_id, action, details) VALUES (?, ?, ?)')
    .run(userId ?? null, action, details ?? null);
}

function folderIdByKey(db, key) {
  const f = db.prepare('SELECT id FROM folders WHERE key = ?').get(key);
  return f ? f.id : null;
}

/** Finn eller opprett undermappe med gitt navn under systemmappen parentKey. */
function ensureSubfolder(db, parentKey, name) {
  const parentId = folderIdByKey(db, parentKey);
  const existing = db.prepare('SELECT id FROM folders WHERE parent_id IS ? AND name = ?').get(parentId, name);
  if (existing) return existing.id;
  const sort = db.prepare('SELECT COALESCE(MAX(sort), 0) + 1 AS n FROM folders WHERE parent_id IS ?').get(parentId).n;
  return Number(db.prepare('INSERT INTO folders (parent_id, name, sort) VALUES (?, ?, ?)').run(parentId, name, sort).lastInsertRowid);
}

module.exports = { openDb, DEFAULT_WORK_LOG_CATEGORIES, tx, getSetting, setSetting, logActivity, folderIdByKey, ensureSubfolder, DEFAULT_LOAN_TEMPLATE };
