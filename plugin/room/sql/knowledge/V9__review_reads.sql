-- What the decision model read in a review a Lead got, at the ACCEPT it sent past it: whether the review asks for no
-- change, asked for one that was answered since, or asked for one nothing answered. The room's line under the Lead's
-- DONE and the narrator's objections rest on it, never on the review's words.

-- id: the review's mail id; seat: the Lead; accept_id: the mail of the ACCEPT the read was made at;
-- read: no_change, answered or open; at: when it was read
CREATE TABLE timeline_reviews (
  id INTEGER PRIMARY KEY,
  seat TEXT NOT NULL,
  accept_id INTEGER NOT NULL,
  read TEXT NOT NULL CHECK (read IN ('no_change', 'answered', 'open')),
  at TEXT NOT NULL
) STRICT;
CREATE INDEX timeline_reviews_by_at ON timeline_reviews (at);
