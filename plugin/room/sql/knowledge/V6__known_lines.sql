-- A line resting only on mail a seat sent or was sent tells that seat nothing new: it is kept and read, and wakes
-- no one for it.

-- known_to: a JSON array of the seats that sent or were sent every mail the line rests on; empty for a line that
-- rests on anything else
ALTER TABLE timeline_lines ADD COLUMN known_to TEXT NOT NULL DEFAULT '[]';
