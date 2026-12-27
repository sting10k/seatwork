-- The repository a seat started in, by its git common folder: where its handed-in commits are read once its worktree is gone.
ALTER TABLE seats ADD COLUMN repo TEXT;
