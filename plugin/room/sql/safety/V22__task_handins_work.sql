-- The work a task's newest hand-in held, as the acceptance gate reads that task's: its digest, the commit it was read from, its cut, the folder and repository it was in, and when the hand-in check read it; null on a row kept before.
ALTER TABLE task_handins ADD COLUMN digest TEXT;
ALTER TABLE task_handins ADD COLUMN base TEXT;
ALTER TABLE task_handins ADD COLUMN cut TEXT;
ALTER TABLE task_handins ADD COLUMN cwd TEXT;
ALTER TABLE task_handins ADD COLUMN repo TEXT;
ALTER TABLE task_handins ADD COLUMN checked_at TEXT;
-- The task whose hand-in a row's work went up with, as a brief's that gave several does, a verdict on that hand-in judging it too; null for a hand-in of its own.
ALTER TABLE task_handins ADD COLUMN went_with TEXT;
CREATE INDEX task_handins_by_repo ON task_handins (repo, at);
