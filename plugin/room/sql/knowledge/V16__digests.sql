-- A digest, the new lines the watching seat has not seen mailed to it, is kept beside the wakes, as a tier of its own.
-- SQLite widens a check only by making the table again. The place of the line once told where a turn opened goes.

CREATE TABLE timeline_wakes_digests (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  tier TEXT NOT NULL CHECK (tier IN ('now', 'digest', 'soft', 'heartbeat')),
  reason TEXT NOT NULL,
  line_ids TEXT NOT NULL DEFAULT '[]',
  sent INTEGER NOT NULL CHECK (sent IN (0, 1)),
  acted INTEGER CHECK (acted IN (0, 1)),
  seat TEXT,
  mail_id INTEGER
) STRICT;
INSERT INTO timeline_wakes_digests (id, at, tier, reason, line_ids, sent, acted, seat, mail_id)
  SELECT id, at, tier, reason, line_ids, sent, acted, seat, mail_id FROM timeline_wakes;
DROP TABLE timeline_wakes;
ALTER TABLE timeline_wakes_digests RENAME TO timeline_wakes;
CREATE INDEX timeline_wakes_by_at ON timeline_wakes (at);
CREATE INDEX timeline_wakes_by_mail ON timeline_wakes (mail_id) WHERE mail_id IS NOT NULL;
CREATE INDEX timeline_wakes_by_tier ON timeline_wakes (tier, id);

DELETE FROM cursors WHERE name LIKE 'timeline:told:%';
