-- A write scope is a JSON list of paths and globs, given as such at the call; a scope written as words before stays in the issue's notes.

UPDATE issues
SET notes = notes || CASE WHEN notes = '' THEN '' ELSE char(10) END || '[write scope, as written before scopes were paths] ' || write_scope
WHERE write_scope != '';
UPDATE issues SET write_scope = '[]';
