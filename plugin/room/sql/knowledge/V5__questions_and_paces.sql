-- The watch list leaves the timeline: the narrator answers fixed questions of each episode, and the watching seat
-- sets how closely each Lead wakes it. The watches, their matches and the narrations told again without them go.
-- timeline_lines.kind now also holds ask and objection, lines the room writes from the narrator's answers.
DROP TABLE timeline_watches;
DROP TABLE timeline_matches;
DROP TABLE timeline_compare;
ALTER TABLE timeline_wakes DROP COLUMN match_ids;

-- seat: the Lead it paces; close: every narrated line about it wakes the watching seat, quiet: only its urgent fact
-- lines do; until: when it lapses; by: the seat that set it
CREATE TABLE timeline_paces (
  seat TEXT PRIMARY KEY,
  pace TEXT NOT NULL CHECK (pace IN ('close', 'quiet')),
  until TEXT NOT NULL,
  by TEXT NOT NULL,
  at TEXT NOT NULL
) STRICT, WITHOUT ROWID;
