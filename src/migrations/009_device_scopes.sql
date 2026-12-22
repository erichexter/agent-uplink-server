-- Device scopes. Before this, R5 POST /upload checked only the device token, so ANY active device
-- could upload files, also a keyless Earshot device. Now a device route that needs a scope checks it first.
--   upload       R5 POST /upload (25 MiB files). Uplink phones only.
--   diagnostics  POST /diagnostics (text logs, 256 KiB). Uplink phones and Earshot devices.
-- The column is a JSON array. The default is empty (fail closed): every insert names its scopes.
ALTER TABLE devices ADD COLUMN scopes TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(scopes) AND json_type(scopes) = 'array');

-- Existing devices. An Earshot device is one that a `pair --app earshot` code made (pair_codes.app), or one with
-- pack_access ON (`pair --app earshot --v1` sets it; no Uplink pairing does). Every other device is an Uplink phone
-- and keeps R5, so the live app keeps working.
UPDATE devices SET scopes = CASE
  WHEN pack_access = 1 OR id IN (SELECT used_device_id FROM pair_codes WHERE app = 'earshot' AND used_device_id IS NOT NULL)
    THEN '["diagnostics"]'
  ELSE '["upload","diagnostics"]'
END;

-- Diagnostics logs: apart from user files (no file, no uploads row, no upload webhook). Kept diagnostics.keep_days.
CREATE TABLE diagnostics (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id),
  text TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
  received_at TEXT NOT NULL,
  acked_at TEXT,
  acked_by TEXT
);
CREATE INDEX diagnostics_device_day ON diagnostics (device_id, received_at);
CREATE INDEX diagnostics_received ON diagnostics (received_at);

-- The agent scope `diagnostics` (list_diagnostics, get_diagnostics, ack_diagnostics) is NOT given to any existing
-- agent token: a new read right is never added silently. Only `uplink agent scope <name> add
-- diagnostics` (or `agent add/set --scopes`) gives it.
