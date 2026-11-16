-- The decision model is gone: an incident is no longer read as a kind.
DROP INDEX IF EXISTS incidents_unasked;
ALTER TABLE incidents DROP COLUMN kind;
ALTER TABLE incidents DROP COLUMN asked;
