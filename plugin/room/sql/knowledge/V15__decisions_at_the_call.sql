-- A decision is in force from the call that records it until it is replaced or withdrawn: nothing waits for a turn's
-- end, nothing has an end date, and nothing returns to force. What waited ends as never in force; what was in force
-- with an end date ends now, as nothing reads its date. The columns of the version asked against and of the dates go;
-- a decision's time is when it was recorded.
UPDATE decisions SET state = 'dropped', reason = 'it waited for its turn to end', closed_at = strftime('%Y-%m-%dT%H:%M:%fZ')
  WHERE state = 'pending';
UPDATE decisions SET state = 'expired', closed_at = strftime('%Y-%m-%dT%H:%M:%fZ')
  WHERE state = 'active' AND valid_until IS NOT NULL;
DROP INDEX decisions_pending;
DROP INDEX decisions_by_scope;
ALTER TABLE decisions DROP COLUMN base_version;
ALTER TABLE decisions DROP COLUMN valid_from;
ALTER TABLE decisions DROP COLUMN valid_until;
CREATE INDEX decisions_by_scope ON decisions (state, scope_key, created_at);
