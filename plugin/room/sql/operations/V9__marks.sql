-- marks: when the district last did a thing a period counts from, by its name (digest: the last day's look at
-- what the operator can act on), so a restart neither repeats nor puts it off; one row a name.
CREATE TABLE marks (
  name TEXT PRIMARY KEY,
  at TEXT NOT NULL
);
