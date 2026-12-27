-- The Leads' turns given to the narrator and not told yet, kept so a restart of the room narrates them: written with
-- the cursors that took their mail, deleted with the lines of their narration.
-- lead: the Lead of the episode; episode: the episode as JSON, as last shown to the narrator, NULL once it failed;
-- sources: its record addresses, as a JSON array; state: queued, sent in the prompt in flight, or failed, kept until
-- the line that says the timeline is back counts it; job: the prompt it went in, its first row's id; narrator: the
-- seat that prompt went to; start_key: the key under which that seat was being started, NULL for a seat that stood;
-- gone: its Lead was archived, so its narration keeps no course
CREATE TABLE timeline_waiting (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  lead TEXT NOT NULL,
  episode TEXT,
  sources TEXT NOT NULL DEFAULT '[]',
  state TEXT NOT NULL CHECK (state IN ('queued', 'sent', 'failed')),
  job INTEGER,
  narrator TEXT,
  start_key TEXT,
  gone INTEGER NOT NULL DEFAULT 0 CHECK (gone IN (0, 1))
) STRICT;
CREATE INDEX timeline_waiting_by_state ON timeline_waiting (state, id);
CREATE INDEX timeline_waiting_by_lead ON timeline_waiting (lead);
CREATE INDEX timeline_waiting_by_at ON timeline_waiting (at);
