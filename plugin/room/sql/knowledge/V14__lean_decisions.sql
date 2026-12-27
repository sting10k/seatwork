-- Decisions are read in prompts and lists only: no seat is told one, so nothing keeps what a seat was shown; the
-- person's words a decision rested on stay in the record, not copied; no topic is matched against others; and no
-- course line names the decisions a seat recorded in a turn.
DROP TABLE decision_sources;
DROP TABLE shown;
DROP TRIGGER decisions_ai;
DROP TRIGGER decisions_ad;
DROP TABLE decisions_fts;
DROP INDEX decisions_by_recorder;
