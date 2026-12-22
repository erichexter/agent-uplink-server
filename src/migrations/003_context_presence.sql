-- S2b: context members, presence, visits. Spec 3.6-3.8.
ALTER TABLE meta ADD COLUMN context_tid TEXT;
ALTER TABLE meta ADD COLUMN context_updated_at TEXT;

-- One row per member, overwritten on each receipt. Values never go to logs.
CREATE TABLE context_members (
  name TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  received_at TEXT NOT NULL,
  tst INTEGER,
  tid TEXT
);

-- Current state, one row, overwritten (no history here; history is `visits`).
CREATE TABLE presence (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  status TEXT NOT NULL DEFAULT 'unknown' CHECK (status IN ('home', 'away', 'driving', 'unknown')),
  since TEXT,
  pending_status TEXT,
  pending_count INTEGER NOT NULL DEFAULT 0,
  lat REAL,
  lon REAL,
  batt INTEGER,
  last_seen TEXT,
  place_id TEXT
);
INSERT INTO presence (id) VALUES (1);

CREATE TABLE visits (
  id INTEGER PRIMARY KEY,
  lat REAL NOT NULL,
  lon REAL NOT NULL,
  status TEXT NOT NULL,
  place_id TEXT,
  arrived_at TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  batt INTEGER
);
CREATE INDEX visits_last_seen ON visits (last_seen);
