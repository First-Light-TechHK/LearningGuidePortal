-- Charge one rolling-window admission per idempotency key and payload for ticket writes.
-- Existing rate hits still count. The fingerprint is optional for previous rows
-- and for the assistant limits that count each admitted attempt independently.
ALTER TABLE helpdesk_rate_hits ADD COLUMN IF NOT EXISTS request_fingerprint TEXT;
