-- The branch a seat started on, as in a worktree the room made for it: where its commits are read once that worktree is gone.
ALTER TABLE seats ADD COLUMN start_branch TEXT;
