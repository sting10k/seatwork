-- The room's and each project's decisions, kept in one store at the room home: active ones in force from the call that
-- records them until superseded or withdrawn, closed ones kept until GC expires them, and day counts of changes.
CREATE TABLE decisions (
  id INTEGER PRIMARY KEY,
  action TEXT NOT NULL CHECK (action IN ('decide', 'withdraw')),
  scope_key TEXT NOT NULL,
  topic TEXT NOT NULL,
  statement TEXT NOT NULL,
  version INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'active', 'applied', 'dropped', 'superseded', 'expired', 'withdrawn')),
  recorded_by TEXT NOT NULL,
  supersedes INTEGER REFERENCES decisions (id) ON DELETE SET NULL,
  superseded_by INTEGER REFERENCES decisions (id) ON DELETE SET NULL,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL,
  closed_at TEXT
) STRICT;

CREATE UNIQUE INDEX decisions_in_force ON decisions (scope_key, topic) WHERE state = 'active';
CREATE INDEX decisions_by_scope ON decisions (state, scope_key, created_at);
CREATE INDEX decisions_closed ON decisions (closed_at) WHERE closed_at IS NOT NULL;
CREATE INDEX decisions_supersedes ON decisions (supersedes) WHERE supersedes IS NOT NULL;
CREATE INDEX decisions_superseded_by ON decisions (superseded_by) WHERE superseded_by IS NOT NULL;

CREATE TABLE tallies (
  day TEXT NOT NULL,
  name TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (day, name)
) STRICT, WITHOUT ROWID;
