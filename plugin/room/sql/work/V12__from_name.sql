-- The name and role label the app showed for the seat a follow-up came from, kept from its making so they outlive the
-- seat's record; null where the room had none. A close may hold no reason, as a person closes one with or without.
-- The table is laid again for that, as SQLite changes no CHECK in place; its rows, keys and indexes stay as they were.

CREATE TABLE followups_v12 (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 500),
  text TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('finding', 'owner', 'workaround', 'next')),
  from_task TEXT,
  from_name TEXT,
  from_label TEXT,
  card INTEGER,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  closed_at TEXT,
  closed_by TEXT,
  closed_card INTEGER,
  close_reason TEXT,
  CHECK ((closed_at IS NULL) = (closed_by IS NULL) AND (closed_at IS NOT NULL OR close_reason IS NULL))
) STRICT;
INSERT INTO followups_v12 (id, title, text, kind, from_task, card, created_by, created_at, closed_at, closed_by, closed_card, close_reason)
SELECT id, title, text, kind, from_task, card, created_by, created_at, closed_at, closed_by, closed_card, close_reason
FROM followups;
DROP TABLE followups;
ALTER TABLE followups_v12 RENAME TO followups;
CREATE INDEX followups_open ON followups (created_at, id) WHERE closed_at IS NULL;
CREATE INDEX followups_open_by_kind ON followups (kind, created_at, id) WHERE closed_at IS NULL;
CREATE INDEX followups_closed ON followups (closed_at) WHERE closed_at IS NOT NULL;
