-- Facts the room keeps of an issue, held apart from the words a seat may edit.
-- gaps: what the room found when it read what the issue lacks, null where it has not; a question the room opened about
-- another issue names it in question_of, and the index finds the open question of an issue.

ALTER TABLE issues ADD COLUMN gaps TEXT;
ALTER TABLE issues ADD COLUMN question_of TEXT;
CREATE INDEX issues_by_question ON issues (question_of) WHERE question_of IS NOT NULL;

-- What the room marked before these were kept: its own gaps line in the notes, and the questions it made under an issue.
UPDATE issues SET gaps = 'read' WHERE instr(notes, ' room] gaps: ') > 0;
UPDATE issues
SET question_of = (SELECT d.depends_on_id FROM dependencies d WHERE d.issue_id = issues.id AND d.type = 'parent-child')
WHERE created_by = 'room' AND issue_type = 'question';
