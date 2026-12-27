-- The commit a seat's hand-in was read from: the newest head an ACCEPT took that its branch held past its start, else its start.
ALTER TABLE seats ADD COLUMN handed_base TEXT;
UPDATE seats SET handed_base = start_head WHERE handed_digest IS NOT NULL;
