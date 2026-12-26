-- The addresses, in the room's record, of the person's messages a version's words come from: a JSON list, none for a row
-- kept before.
ALTER TABLE decisions ADD COLUMN said TEXT NOT NULL DEFAULT '[]';
