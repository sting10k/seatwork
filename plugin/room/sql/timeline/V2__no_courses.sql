-- The narrator is asked no course: a Lead's course, the closes that ended one, an archived Lead's mark on its waiting
-- turns and a plan's place go; every line, wait, flag, wake and reader's place stays.
DROP TABLE IF EXISTS timeline_courses;
DROP TABLE IF EXISTS timeline_closes;
DROP INDEX IF EXISTS timeline_waiting_by_lead;
ALTER TABLE timeline_waiting DROP COLUMN gone;
DELETE FROM cursors WHERE name LIKE 'timeline:plan:%';
