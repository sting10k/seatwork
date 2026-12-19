-- A decision's detail: what a seat needs to apply its statement, kept as written, and its size as a seat's prompt lays it
-- (none: empty and zero), so a line and a list give the size without reading the text.
ALTER TABLE decisions ADD COLUMN detail TEXT NOT NULL DEFAULT '';
ALTER TABLE decisions ADD COLUMN detail_size INTEGER NOT NULL DEFAULT 0;
