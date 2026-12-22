-- Relay mode (UPLINK_PUSH=relay, relay spec v0.2): the ticket the app gets from Uplink Relay, kept with its push row.
-- The server cannot check the relay's signature. It keeps the ticket as an opaque string and reads only exp from it.
-- relay_state: why the ticket was dropped (relay_401, relay_410), for `uplink status`. NULL while a ticket is kept.
-- relay_retry_until: after a relay 429, no wake goes to this row before this time (no retry storm).
ALTER TABLE push_devices ADD COLUMN relay_ticket TEXT;
ALTER TABLE push_devices ADD COLUMN relay_exp INTEGER;
ALTER TABLE push_devices ADD COLUMN relay_state TEXT;
ALTER TABLE push_devices ADD COLUMN relay_state_at TEXT;
ALTER TABLE push_devices ADD COLUMN relay_retry_until TEXT;
