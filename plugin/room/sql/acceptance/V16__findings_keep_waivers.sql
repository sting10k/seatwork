-- A blocking finding an ACCEPT kept: why, from the waiver of the seat that accepted, and when.
ALTER TABLE findings ADD COLUMN waived TEXT;
ALTER TABLE findings ADD COLUMN waived_by TEXT;
ALTER TABLE findings ADD COLUMN waived_at TEXT;
