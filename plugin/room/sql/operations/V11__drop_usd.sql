-- The room counts turns and output tokens only, not reported dollars; a card seat keeps when its last turn ended.
DELETE FROM holds WHERE reason LIKE '%$%';
ALTER TABLE spend DROP COLUMN usd;
ALTER TABLE spend_roles DROP COLUMN usd;
ALTER TABLE run_card_seats ADD COLUMN last_turn_at TEXT;
UPDATE run_card_seats
   SET last_turn_at = (SELECT ss.at FROM spend_seats ss WHERE ss.seat = run_card_seats.seat)
 WHERE turns > 0
   AND card IN (SELECT id FROM run_cards WHERE closed_at IS NULL)
   AND (SELECT ss.at FROM spend_seats ss WHERE ss.seat = run_card_seats.seat) >=
       (SELECT rc.opened_at FROM run_cards rc WHERE rc.id = run_card_seats.card);
DROP INDEX run_card_seats_by_seat;
ALTER TABLE run_card_seats DROP COLUMN usd;
DROP TABLE spend_seats;
