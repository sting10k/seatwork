-- A card no longer holds issues: its size and rework are read from its ACCEPTs and git by the Maintainer's scripts.
-- person_after_at: the person's first words to a seat of the card's project within cards.json measure.ownerBackHours
-- after it closed done, NULL while none came; what the card's strata need of the ACCEPTs its DONE covered, kept at that
-- DONE as the ACCEPTs are swept before the card: writers, how many writers they took, base, the commit the oldest was
-- read from, worktree, 1 when a writer started outside the project root; NULL on a card no DONE closed; first, seq: a
-- card's place in its chain, for the card before it.
DROP TABLE run_card_issues;
ALTER TABLE run_cards DROP COLUMN later_issues;
ALTER TABLE run_cards ADD COLUMN person_after_at TEXT;
ALTER TABLE run_cards ADD COLUMN writers INTEGER;
ALTER TABLE run_cards ADD COLUMN base TEXT;
ALTER TABLE run_cards ADD COLUMN worktree INTEGER;
CREATE INDEX run_cards_done_by_project ON run_cards (project, closed_at) WHERE closed_by = 'done';
CREATE INDEX run_cards_by_chain ON run_cards (first, seq);
