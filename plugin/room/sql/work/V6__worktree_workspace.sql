-- The app's workspace on a worktree the room made for an issue, archived when the worktree is let go.
-- The index finds the issue of a folder, so the guard knows a seat started in a worktree the room made.

ALTER TABLE issues ADD COLUMN worktree_workspace TEXT;
CREATE INDEX issues_by_worktree_path ON issues (worktree) WHERE worktree IS NOT NULL;
