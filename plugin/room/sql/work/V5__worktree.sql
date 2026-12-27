-- The git worktree a seat of the room was placed in for an issue, and the seat that placed it, kept until the room finds it removed.
-- Only an issue with one is in the index, by its placer, so a seat's pass reads its own alone.

ALTER TABLE issues ADD COLUMN worktree TEXT;
ALTER TABLE issues ADD COLUMN worktree_by TEXT;
CREATE INDEX issues_by_worktree ON issues (worktree_by, worktree) WHERE worktree IS NOT NULL;
