-- A writer's newest hand-in of each task, by the thread the task goes by, with the HEAD it stood at and the verdict on it (null: none yet); the gate on closing an issue reads its own task's.
CREATE TABLE task_handins (
  seat TEXT NOT NULL,
  task TEXT NOT NULL,
  at TEXT NOT NULL,
  head TEXT,
  verdict TEXT,
  PRIMARY KEY (seat, task)
) STRICT;
CREATE INDEX task_handins_by_at ON task_handins (at);
