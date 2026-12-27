-- The decision model is gone: the room no longer reads what an issue lacks or opens a question about it.
DROP INDEX IF EXISTS issues_by_question;
ALTER TABLE issues DROP COLUMN gaps;
ALTER TABLE issues DROP COLUMN question_of;
