-- The run cards: what each Lead run cost and how it ended, counted by the room as it happens, for the Maintainer's
-- scripts (dev side) to read; the words of their keys are plugin/shared/cards.json.

-- A Lead's run from its create, or its next work after a DONE, to its DONE: counts taken as they happen.
-- first: first seat of its rotation chain; seq: nth card of that chain; opened_by: create, above, own (the Lead's own turn, whoever prompted it) or below;
-- owner: seat or person; closed_by: done, archived or stale; head: the integrated head at DONE, when the done gate
-- read one; plugin: the plugin version at open; seams: the seam ids advertised, sorted, as JSON; timeline: off, shadow
-- or on, at open; later_issues: later issues linked discovered-from or related to one of the card's issues;
-- archived_at: when its Lead was archived, after which no event opens another card of its chain
CREATE TABLE run_cards (
  id INTEGER PRIMARY KEY,
  lead TEXT NOT NULL,
  first TEXT NOT NULL,
  seq INTEGER NOT NULL,
  opened_by TEXT NOT NULL,
  owner TEXT NOT NULL,
  project TEXT NOT NULL,
  opened_at TEXT NOT NULL,
  closed_at TEXT,
  closed_by TEXT,
  head TEXT,
  rotations INTEGER NOT NULL DEFAULT 0,
  plugin TEXT NOT NULL,
  seams TEXT NOT NULL,
  timeline TEXT NOT NULL,
  later_issues INTEGER NOT NULL DEFAULT 0,
  archived_at TEXT
) STRICT;
CREATE INDEX run_cards_by_lead ON run_cards (lead, id);
CREATE INDEX run_cards_by_opened ON run_cards (opened_at);
CREATE INDEX run_cards_by_closed ON run_cards (closed_at) WHERE closed_at IS NOT NULL;

-- Each seat that worked under a card: its stamp, its effort, its rounds. prompt_mark: the seat's prompt mark (role
-- page, skills, project instructions); room_mark: role page and skills only, comparable across projects
CREATE TABLE run_card_seats (
  card INTEGER NOT NULL REFERENCES run_cards (id) ON DELETE CASCADE,
  seat TEXT NOT NULL,
  role TEXT NOT NULL,
  spec TEXT,
  provider TEXT NOT NULL,
  model TEXT,
  thinking TEXT,
  prompt_mark TEXT,
  room_mark TEXT,
  turns INTEGER NOT NULL DEFAULT 0,
  usd REAL NOT NULL DEFAULT 0,
  out_tokens INTEGER NOT NULL DEFAULT 0,
  rounds INTEGER NOT NULL DEFAULT 0,
  rejects INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (card, seat)
) STRICT, WITHOUT ROWID;
CREATE INDEX run_card_seats_by_seat ON run_card_seats (seat);

-- Counts under keys built from typed values only, each filed under the role of the seat it happened on.
CREATE TABLE run_card_counts (
  card INTEGER NOT NULL REFERENCES run_cards (id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  key TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (card, role, key)
) STRICT, WITHOUT ROWID;

-- The issues a card's seats made or were given, as they stood; at: when it joined the card, so the first is known
CREATE TABLE run_card_issues (
  card INTEGER NOT NULL REFERENCES run_cards (id) ON DELETE CASCADE,
  project TEXT NOT NULL,
  issue TEXT NOT NULL,
  at TEXT NOT NULL,
  type TEXT NOT NULL,
  priority INTEGER NOT NULL,
  labels TEXT NOT NULL DEFAULT '[]',
  scope_paths INTEGER NOT NULL DEFAULT 0,
  worktree INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (card, issue)
) STRICT, WITHOUT ROWID;
CREATE INDEX run_card_issues_by_issue ON run_card_issues (project, issue);

-- A costly trigger the room's check saw fire, once per trigger and card, or per trigger and room-level fact. card: the
-- run card it fired on, none for a room-level fact; ref: the count key on the card that first met it, or
-- <incident id>@<time it came back>; seen_at: when the owner dismissed it on the Seatwork screen, NULL while it shows there
CREATE TABLE costly_fired (
  id INTEGER PRIMARY KEY,
  trigger TEXT NOT NULL,
  card INTEGER REFERENCES run_cards (id) ON DELETE SET NULL,
  ref TEXT NOT NULL,
  at TEXT NOT NULL,
  seen_at TEXT
) STRICT;
CREATE INDEX costly_fired_by_at ON costly_fired (at);
CREATE INDEX costly_fired_by_card ON costly_fired (card, trigger);
CREATE INDEX costly_fired_by_ref ON costly_fired (ref, trigger);
CREATE INDEX costly_fired_unseen ON costly_fired (id) WHERE seen_at IS NULL;
