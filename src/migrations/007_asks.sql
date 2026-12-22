-- S8 (spec 3.12): phone asks, the context pack, pack access per device, the app of a pair code.
-- Dedupe is per device: the key is (device_id, id), and id is also unique on its own, so an id
-- names one ask on the server and answer_ask by id stays exact.
CREATE TABLE asks (
  device_id TEXT NOT NULL REFERENCES devices(id),
  id TEXT NOT NULL UNIQUE,
  seq INTEGER NOT NULL UNIQUE,
  text TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('question', 'action')),
  attachments_json TEXT NOT NULL,
  topic_id TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT,
  received_at TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('open', 'answered', 'expired', 'cancelled')),
  answer_text TEXT,
  answer_short TEXT,
  answered_at TEXT,
  answered_by TEXT,
  late INTEGER NOT NULL DEFAULT 0 CHECK (late IN (0, 1)),
  changed_at TEXT NOT NULL,
  -- The seq that R17 last returned to the device (the asks= pending hint counts answers it has not returned yet).
  returned_seq INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (device_id, id)
);
CREATE INDEX asks_device_seq ON asks (device_id, seq);
CREATE INDEX asks_received ON asks (device_id, received_at);
CREATE INDEX asks_state ON asks (state, expires_at);

ALTER TABLE meta ADD COLUMN ask_seq INTEGER NOT NULL DEFAULT 0;

CREATE TABLE context_pack (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  json TEXT NOT NULL,
  etag TEXT NOT NULL CHECK (length(etag) = 64),
  bytes INTEGER NOT NULL,
  stored_at TEXT NOT NULL,
  stored_by TEXT NOT NULL
);

-- OFF for every device that exists before S8.
ALTER TABLE devices ADD COLUMN pack_access INTEGER NOT NULL DEFAULT 0 CHECK (pack_access IN (0, 1));

-- The app a pair code is for. A code for earshot makes a device with pack_access ON.
ALTER TABLE pair_codes ADD COLUMN app TEXT NOT NULL DEFAULT 'uplink' CHECK (app IN ('uplink', 'earshot'));
