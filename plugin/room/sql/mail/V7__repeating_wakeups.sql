-- A repeating wake-up, a seat's own: every, the minutes from one due time to the next, the first that long after it was set;
-- times, the most WAKEs it sends; fired, how many it sent. A wake-up set once has every and times NULL and is deleted when it fires.
ALTER TABLE wakeups ADD COLUMN every INTEGER CHECK (every > 0);
ALTER TABLE wakeups ADD COLUMN times INTEGER CHECK (times > 0);
ALTER TABLE wakeups ADD COLUMN fired INTEGER NOT NULL DEFAULT 0 CHECK (fired >= 0);
