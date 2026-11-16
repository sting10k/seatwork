-- A seat's work is read as heads alone: the HEAD of its tree when a turn of it opened and when its last turn ended; an ACCEPT keeps the head the writer's last turn ended on and its start as base. The last head handed in is the last head known.
ALTER TABLE seats RENAME COLUMN handed_head TO ended_head;
ALTER TABLE seats ADD COLUMN turn_head TEXT;
ALTER TABLE seats DROP COLUMN handed_digest;
ALTER TABLE seats DROP COLUMN handed_at;
ALTER TABLE seats DROP COLUMN handed_cwd;
ALTER TABLE seats DROP COLUMN handed_base;
ALTER TABLE seats DROP COLUMN handed_cut;
ALTER TABLE seats DROP COLUMN verdict;
ALTER TABLE seats DROP COLUMN verdict_digest;
ALTER TABLE seats DROP COLUMN repo;
ALTER TABLE seats DROP COLUMN start_branch;
DROP INDEX IF EXISTS accepts_by_repo;
DROP INDEX IF EXISTS accepts_by_writer;
ALTER TABLE accepts DROP COLUMN repo;
ALTER TABLE accepts DROP COLUMN digest;
ALTER TABLE accepts DROP COLUMN cut;
