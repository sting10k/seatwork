-- shown_to: the seats a read of the timeline showed a line, so a plain read passes what a narrowed one already showed
ALTER TABLE timeline_lines ADD COLUMN shown_to TEXT NOT NULL DEFAULT '[]';
