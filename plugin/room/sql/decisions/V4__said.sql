-- The addresses, in the room's record, of the person's messages a version's words come from (a JSON list; none for a row
-- kept before), and, where a version changed those alone, the version and time its words came with (null: its own), which a
-- seat's line goes on showing, so no seat's text changes with them.
ALTER TABLE decisions ADD COLUMN said TEXT NOT NULL DEFAULT '[]';
ALTER TABLE decisions ADD COLUMN words_version INTEGER;
ALTER TABLE decisions ADD COLUMN words_since TEXT;
