-- down: the sender stood above this reader when the mail was posted. A rotated seat's brief is the mail from above
-- that started its turns: an index of only that mail, so a read costs what it returns, however much else the seat got.
ALTER TABLE deliveries ADD COLUMN down INTEGER NOT NULL DEFAULT 0 CHECK (down IN (0, 1));
CREATE INDEX deliveries_briefing ON deliveries (seat, message_id)
  WHERE down = 1 AND kind = 'to' AND quiet = 0 AND state IN ('delivered', 'read');
