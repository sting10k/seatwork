-- The hand-in check's findings and when a DONE named a hand-in unjudged are no longer kept: nothing reads them since the hand-in check and the done gate went.
DROP TABLE IF EXISTS findings;
DROP INDEX handins_open;
ALTER TABLE handins DROP COLUMN told_at;
CREATE INDEX handins_open ON handins (owner, verdict);
