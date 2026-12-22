-- S1: meta, devices, tokens (with scopes), agents. Spec 3.8.
CREATE TABLE meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  schema_version INTEGER NOT NULL,
  rev INTEGER NOT NULL DEFAULT 0,
  home_lat REAL,
  home_lon REAL
);
INSERT INTO meta (id, schema_version) VALUES (1, 0);

CREATE TABLE devices (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  tid TEXT,
  state TEXT NOT NULL CHECK (state IN ('active', 'pending_cosign', 'revoked')),
  created_at TEXT NOT NULL,
  last_seen_at TEXT,
  std_pub TEXT,
  bio_pub TEXT,
  keys_at TEXT,
  bio_cooldown_until TEXT,
  cosign_approval_id TEXT
);

CREATE TABLE agents (
  name TEXT PRIMARY KEY,
  monitored INTEGER NOT NULL DEFAULT 0 CHECK (monitored IN (0, 1)),
  offline_after_min INTEGER NOT NULL CHECK (offline_after_min BETWEEN 1 AND 1440),
  state TEXT NOT NULL DEFAULT 'unknown' CHECK (state IN ('online', 'offline', 'unknown')),
  last_heartbeat_at TEXT,
  last_activity_at TEXT,
  offline_since TEXT,
  last_offline_push_at TEXT,
  snooze_until TEXT
);

-- Only sha256(token) is stored, never the token. Agent tokens carry a JSON array of scopes.
CREATE TABLE tokens (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('device', 'agent')),
  name TEXT NOT NULL,
  sha256 TEXT NOT NULL UNIQUE CHECK (length(sha256) = 64),
  scopes TEXT CHECK ((kind = 'agent' AND scopes IS NOT NULL) OR (kind = 'device' AND scopes IS NULL)),
  device_id TEXT REFERENCES devices(id),
  created_at TEXT NOT NULL,
  revoked_at TEXT,
  CHECK ((kind = 'device') = (device_id IS NOT NULL))
);
CREATE INDEX tokens_name ON tokens (kind, name);
