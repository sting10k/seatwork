-- A Lead's report sent up as progress tells its reader nothing until the room delivers it into a turn of that reader:
-- the lines resting on its turn wait here for that delivery, and a report the next one replaced tells nothing.
-- mail: the report's id; seat: a reader it went to; line_id: a line it tells that reader once delivered; at: when the
-- line was kept
CREATE TABLE timeline_unread (
  mail INTEGER NOT NULL,
  seat TEXT NOT NULL,
  line_id INTEGER NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (mail, seat, line_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX timeline_unread_by_at ON timeline_unread (at);

-- the decisions a seat recorded in one of its turns, read to name those that came with a mail it sent in that turn
CREATE INDEX decisions_by_recorder ON decisions (recorded_by, created_at);

-- when a kept turn ended, so a mail is placed in the turn that sent it even where the room lost that turn's start; null
-- for a mail
ALTER TABLE sources ADD COLUMN ended_at TEXT;
