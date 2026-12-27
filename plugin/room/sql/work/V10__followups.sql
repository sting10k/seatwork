-- Follow-ups: what outlives a run, kept until a seat closes it; and the worktrees the room made, keyed by their folder.
-- from_task: the task key of the seat it came from; card and closed_card: the run card it was filed and closed under;
-- null where the room had none. Open ones are read oldest first and closed ones by when they closed, each from its index.

CREATE TABLE followups (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 500),
  text TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('finding', 'owner', 'workaround', 'next')),
  from_task TEXT,
  card INTEGER,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  closed_at TEXT,
  closed_by TEXT,
  closed_card INTEGER,
  close_reason TEXT,
  CHECK ((closed_at IS NULL) = (closed_by IS NULL) AND (closed_at IS NULL) = (close_reason IS NULL))
) STRICT;
CREATE INDEX followups_open ON followups (created_at, id) WHERE closed_at IS NULL;
CREATE INDEX followups_open_by_kind ON followups (kind, created_at, id) WHERE closed_at IS NULL;
CREATE INDEX followups_closed ON followups (closed_at) WHERE closed_at IS NOT NULL;

-- name: unique in the project; branch: null for one made before names; workspace: the app's, null for one made by hand;
-- made_by: the task key of the seat that made it, null once let go while the app left its folder on disk;
-- seat: the seat that started in it, null until one does.
CREATE TABLE worktrees (
  folder TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  branch TEXT,
  workspace TEXT,
  made_by TEXT,
  seat TEXT
) STRICT;
CREATE INDEX worktrees_by_maker ON worktrees (made_by, folder) WHERE made_by IS NOT NULL;
CREATE INDEX worktrees_on_disk ON worktrees (folder) WHERE made_by IS NULL;
CREATE INDEX worktrees_by_seat ON worktrees (seat) WHERE seat IS NOT NULL;

-- Each issue not closed becomes an open follow-up with its id: a finding where it was a bug or was found from another
-- issue, a next step otherwise; its words joined, each part under its name, its comments last, oldest first, each with its
-- author and time. Closed issues and their comments stay behind and go with them.
INSERT INTO followups (id, title, text, kind, from_task, card, created_by, created_at)
SELECT
  i.id,
  i.title,
  trim(
    i.description
    || CASE WHEN i.design != '' THEN char(10, 10) || 'Design:' || char(10) || i.design ELSE '' END
    || CASE WHEN i.notes != '' THEN char(10, 10) || 'Notes:' || char(10) || i.notes ELSE '' END
    || CASE WHEN i.acceptance_criteria != '' THEN char(10, 10) || 'Acceptance criteria:' || char(10) || i.acceptance_criteria ELSE '' END
    || coalesce(
      (SELECT char(10, 10) || 'Comments:' || char(10)
         || group_concat('[' || c.created_at || ' ' || c.author || '] ' || c.text, char(10) ORDER BY c.created_at, c.id)
       FROM comments c WHERE c.issue_id = i.id),
      ''
    ),
    char(10)
  ),
  CASE
    WHEN i.issue_type = 'bug'
      OR EXISTS (SELECT 1 FROM dependencies d WHERE d.issue_id = i.id AND d.type = 'discovered-from')
    THEN 'finding'
    ELSE 'next'
  END,
  NULL,
  NULL,
  i.created_by,
  i.created_at
FROM issues i
WHERE i.status != 'closed';

-- A worktree an issue was placed in is carried under the issue's id as its name, its placer as its maker.
INSERT OR IGNORE INTO worktrees (folder, name, branch, workspace, made_by, seat)
SELECT worktree, id, NULL, worktree_workspace, worktree_by, NULL FROM issues WHERE worktree IS NOT NULL;
