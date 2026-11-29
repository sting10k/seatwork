-- A project's timeline store: narrated and fact lines, courses, paces, wakes, flags, turns waiting on the narrator,
-- unread progress reports, closed courses, flushed reports, and cursors.
CREATE TABLE cursors (
  name TEXT PRIMARY KEY,
  last INTEGER NOT NULL
) STRICT;

CREATE TABLE timeline_lines (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  seat TEXT NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL,
  text TEXT NOT NULL,
  sources TEXT NOT NULL DEFAULT '[]',
  by_code INTEGER NOT NULL CHECK (by_code IN (0, 1)),
  kind TEXT NOT NULL,
  tier TEXT NOT NULL CHECK (tier IN ('store', 'soft', 'now')),
  merged_count INTEGER NOT NULL DEFAULT 1,
  truncated INTEGER NOT NULL DEFAULT 0 CHECK (truncated IN (0, 1)),
  model TEXT,
  known_to TEXT NOT NULL DEFAULT '[]',
  shown_to TEXT NOT NULL DEFAULT '[]'
) STRICT;
CREATE INDEX timeline_lines_by_at ON timeline_lines (at);
CREATE INDEX timeline_lines_by_kind ON timeline_lines (kind, id);
CREATE INDEX timeline_lines_by_seat ON timeline_lines (seat, at);

CREATE TABLE timeline_courses (
  seat TEXT PRIMARY KEY,
  now TEXT NOT NULL,
  since TEXT NOT NULL,
  line_id INTEGER
) STRICT, WITHOUT ROWID;

CREATE TABLE timeline_closes (
  seat TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (seat, at)
) STRICT, WITHOUT ROWID;

CREATE TABLE timeline_paces (
  seat TEXT PRIMARY KEY,
  pace TEXT NOT NULL CHECK (pace IN ('close', 'quiet')),
  until TEXT NOT NULL,
  by TEXT NOT NULL,
  at TEXT NOT NULL
) STRICT, WITHOUT ROWID;

CREATE TABLE timeline_flushed (
  seat TEXT NOT NULL,
  mail INTEGER NOT NULL,
  PRIMARY KEY (seat, mail)
) STRICT, WITHOUT ROWID;

CREATE TABLE timeline_wakes (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  tier TEXT NOT NULL CHECK (tier IN ('now', 'digest', 'soft', 'heartbeat')),
  reason TEXT NOT NULL,
  line_ids TEXT NOT NULL DEFAULT '[]',
  sent INTEGER NOT NULL CHECK (sent IN (0, 1)),
  acted INTEGER CHECK (acted IN (0, 1)),
  seat TEXT,
  mail_id INTEGER
) STRICT;
CREATE INDEX timeline_wakes_by_at ON timeline_wakes (at);
CREATE INDEX timeline_wakes_by_mail ON timeline_wakes (mail_id) WHERE mail_id IS NOT NULL;
CREATE INDEX timeline_wakes_by_tier ON timeline_wakes (tier, id);

CREATE TABLE timeline_flags (
  id INTEGER PRIMARY KEY,
  line_id INTEGER,
  source TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('wrong', 'missing')),
  why TEXT NOT NULL,
  by TEXT NOT NULL,
  at TEXT NOT NULL,
  scribe_model TEXT
) STRICT;
CREATE INDEX timeline_flags_by_at ON timeline_flags (at);

CREATE TABLE timeline_waiting (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  lead TEXT NOT NULL,
  episode TEXT,
  sources TEXT NOT NULL DEFAULT '[]',
  state TEXT NOT NULL CHECK (state IN ('queued', 'sent', 'failed')),
  job INTEGER,
  narrator TEXT,
  start_key TEXT,
  gone INTEGER NOT NULL DEFAULT 0 CHECK (gone IN (0, 1))
) STRICT;
CREATE INDEX timeline_waiting_by_state ON timeline_waiting (state, id);
CREATE INDEX timeline_waiting_by_lead ON timeline_waiting (lead);
CREATE INDEX timeline_waiting_by_at ON timeline_waiting (at);

CREATE TABLE timeline_unread (
  mail INTEGER NOT NULL,
  seat TEXT NOT NULL,
  line_id INTEGER NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (mail, seat, line_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX timeline_unread_by_at ON timeline_unread (at);
