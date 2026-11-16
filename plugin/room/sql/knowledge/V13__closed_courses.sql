-- when a report that closed a Lead's work went up, kept until a course is stated after it, so new work after it sets a
-- course rather than changing the one before
CREATE TABLE timeline_closes (
  seat TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (seat, at)
) STRICT, WITHOUT ROWID;
