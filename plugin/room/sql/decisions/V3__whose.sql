-- Whose word a decision is, by the words shared/knowledge.json holds: the Owner's of the seat that recorded it, or that
-- seat's own. A row kept before the room asked was recorded as the Owner's; the row of a withdrawal says nothing by it.
ALTER TABLE decisions ADD COLUMN whose TEXT NOT NULL DEFAULT 'owner';
