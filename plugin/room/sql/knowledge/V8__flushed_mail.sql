-- The reports from below a Lead left unread that the narrator was given on their own, so neither a restart nor the
-- Lead's next turn gives them again; seat: the Lead, mail: the report's id
CREATE TABLE timeline_flushed (
  seat TEXT NOT NULL,
  mail INTEGER NOT NULL,
  PRIMARY KEY (seat, mail)
) STRICT, WITHOUT ROWID;
