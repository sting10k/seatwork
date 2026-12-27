-- The timeline reads what reached a seat between two of its turns by when it was delivered: an index, so a read
-- costs what it returns, not the seat's whole mailbox.
CREATE INDEX deliveries_by_delivery ON deliveries (seat, delivered_at) WHERE delivered_at IS NOT NULL;
