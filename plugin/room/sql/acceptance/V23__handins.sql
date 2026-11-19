-- A hand-in that went up, one row each: the task of its writer (the key of the writer's rotation chain) and the mail it went up in, the seat that wrote it, the task of the seat it went up to, when, the verdict on it (null: none yet) and when a DONE of that seat first named it unjudged; a verdict to any seat of the writer's chain judges its open rows.
DROP TABLE task_handins;
CREATE TABLE handins (
  task TEXT NOT NULL,
  report INTEGER NOT NULL,
  writer TEXT NOT NULL,
  owner TEXT NOT NULL,
  at TEXT NOT NULL,
  verdict TEXT,
  told_at TEXT,
  PRIMARY KEY (task, report)
) STRICT;
CREATE INDEX handins_open ON handins (owner, verdict, told_at);
CREATE INDEX handins_by_at ON handins (at);
