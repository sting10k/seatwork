-- The ACCEPTs of a writer's work, read when it is given an issue in another worktree.
CREATE INDEX accepts_by_writer ON accepts (writer, head);
