-- The write scopes a hand-in in a tree other seats share was read under, and those an ACCEPT took its range by: the seat's own and the others', as JSON; null when no other seat there held one.
ALTER TABLE seats ADD COLUMN handed_cut TEXT;
ALTER TABLE accepts ADD COLUMN cut TEXT;
