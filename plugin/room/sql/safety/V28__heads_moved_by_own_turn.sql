-- A writer's work is the head a turn of its own last moved HEAD to, not where its last turn ended, as another writer's commit in the same tree may have moved HEAD; an ACCEPT of a writer no turn of which moved HEAD keeps no head.
ALTER TABLE seats RENAME COLUMN ended_head TO moved_head;
CREATE TABLE accepts_kept (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  accepter TEXT NOT NULL,
  task TEXT NOT NULL,
  writer TEXT NOT NULL,
  base TEXT NOT NULL,
  head TEXT,
  done_at TEXT
) STRICT;
INSERT INTO accepts_kept (id, at, accepter, task, writer, base, head, done_at)
  SELECT id, at, accepter, task, writer, base, head, done_at FROM accepts;
DROP TABLE accepts;
ALTER TABLE accepts_kept RENAME TO accepts;
CREATE INDEX accepts_open ON accepts (accepter, task) WHERE done_at IS NULL;
CREATE INDEX accepts_covered ON accepts (done_at) WHERE done_at IS NOT NULL;
