-- The timeline: what the Leads of a project and the seats under them did, as lines a narrator seat wrote from the
-- record and lines the room wrote from facts it holds; the project's watch list, what matched it and the wakes that
-- followed. A line is never changed by the watch list: what matched lives apart. Every lookup has an index.

-- seat: the Lead a line is about, with its name and role as shown then; sources: a JSON array of record addresses;
-- reason_verified: 1 for a quoted reason found word for word in its sources, 0 for one that was not, NULL for none;
-- by_code: written by the room from a fact; kind: narrated, fact, course, missed, degraded or back;
-- tier: store, soft or now, what it woke; merged_count: identical fact lines seen in a row;
-- truncated: a source it rests on was cut; model: the narrator's model of a narrated line
CREATE TABLE timeline_lines (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  seat TEXT NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL,
  text TEXT NOT NULL,
  sources TEXT NOT NULL DEFAULT '[]',
  reason_verified INTEGER CHECK (reason_verified IN (0, 1)),
  by_code INTEGER NOT NULL CHECK (by_code IN (0, 1)),
  kind TEXT NOT NULL,
  tier TEXT NOT NULL CHECK (tier IN ('store', 'soft', 'now')),
  merged_count INTEGER NOT NULL DEFAULT 1,
  truncated INTEGER NOT NULL DEFAULT 0 CHECK (truncated IN (0, 1)),
  model TEXT
) STRICT;
CREATE INDEX timeline_lines_by_at ON timeline_lines (at);
CREATE INDEX timeline_lines_by_seat ON timeline_lines (seat, at);
CREATE INDEX timeline_lines_by_kind ON timeline_lines (kind, id);

-- a Lead's course as one line, since when, and the line that said it changed
CREATE TABLE timeline_courses (
  seat TEXT PRIMARY KEY,
  now TEXT NOT NULL,
  since TEXT NOT NULL,
  line_id INTEGER
) STRICT, WITHOUT ROWID;

-- seat: the Lead it watches, NULL for the whole project; now: 1 wakes at once, 0 waits for the soft tier;
-- by: the seat that set it; until: when it lapses, NULL never; default_id: a default of shared/timeline.json this
-- row removes, its text empty
CREATE TABLE timeline_watches (
  id INTEGER PRIMARY KEY,
  seat TEXT,
  text TEXT NOT NULL,
  now INTEGER NOT NULL CHECK (now IN (0, 1)),
  by TEXT NOT NULL,
  at TEXT NOT NULL,
  until TEXT,
  default_id TEXT
) STRICT;
CREATE INDEX timeline_watches_by_until ON timeline_watches (until) WHERE until IS NOT NULL;

-- a line, or the sources of a detail no line names, matched to a watch whose text is kept as it was;
-- seat: the Lead of the episode it was read in
CREATE TABLE timeline_matches (
  id INTEGER PRIMARY KEY,
  line_id INTEGER,
  sources TEXT NOT NULL DEFAULT '[]',
  watch_id TEXT NOT NULL,
  watch_text TEXT NOT NULL,
  now INTEGER NOT NULL CHECK (now IN (0, 1)),
  why TEXT NOT NULL,
  at TEXT NOT NULL,
  seat TEXT NOT NULL
) STRICT;
CREATE INDEX timeline_matches_by_at ON timeline_matches (at);
CREATE INDEX timeline_matches_by_line ON timeline_matches (line_id) WHERE line_id IS NOT NULL;

-- a wake the timeline caused: tier now, soft or heartbeat; sent 0 is one shadow mode only recorded;
-- acted: whether the woken turn sent a Lead a mail other than an ACK or asked the owner, NULL until read;
-- seat: the seat woken; mail_id: the mail that woke it
CREATE TABLE timeline_wakes (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  tier TEXT NOT NULL CHECK (tier IN ('now', 'soft', 'heartbeat')),
  reason TEXT NOT NULL,
  match_ids TEXT NOT NULL DEFAULT '[]',
  line_ids TEXT NOT NULL DEFAULT '[]',
  sent INTEGER NOT NULL CHECK (sent IN (0, 1)),
  acted INTEGER CHECK (acted IN (0, 1)),
  seat TEXT,
  mail_id INTEGER
) STRICT;
CREATE INDEX timeline_wakes_by_at ON timeline_wakes (at);
CREATE INDEX timeline_wakes_by_mail ON timeline_wakes (mail_id) WHERE mail_id IS NOT NULL;
CREATE INDEX timeline_wakes_by_tier ON timeline_wakes (tier, id);

-- a line read wrong, or a source whose story is missing, as the seat that checked it against the record says;
-- scribe_model: the narrator's model of the line, or in force when a story was missed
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

-- the same episodes narrated with and without the watch list, as JSON, to see whether the list bends the story
CREATE TABLE timeline_compare (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  episode_refs TEXT NOT NULL,
  with_watch TEXT NOT NULL,
  without_watch TEXT NOT NULL
) STRICT;
CREATE INDEX timeline_compare_by_at ON timeline_compare (at);
