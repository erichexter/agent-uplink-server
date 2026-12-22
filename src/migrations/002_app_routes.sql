-- S2a: the tables behind the app routes. Spec 3.8.
CREATE TABLE push_devices (
  token TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id),
  environment TEXT NOT NULL,
  bundle TEXT NOT NULL,
  device TEXT,
  platform TEXT,
  registered_at TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  inactive_reason TEXT,
  inactive_at TEXT
);
CREATE INDEX push_devices_owner ON push_devices (device_id, bundle, environment, active);

CREATE TABLE locations (
  id INTEGER PRIMARY KEY,
  received_at TEXT NOT NULL,
  device_id TEXT NOT NULL REFERENCES devices(id),
  tid TEXT,
  tst INTEGER,
  lat REAL NOT NULL,
  lon REAL NOT NULL,
  acc REAL,
  vel REAL,
  batt INTEGER,
  item_json TEXT NOT NULL
);
CREATE INDEX locations_received ON locations (received_at);

CREATE TABLE alerts (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('notify', 'question', 'agent_health', 'security')),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  choices_json TEXT,
  level TEXT NOT NULL,
  requested_by TEXT,
  sent_at TEXT NOT NULL,
  expires_at TEXT,
  push_result TEXT,
  delivered INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  CHECK (title != '' OR body != '')
);
CREATE INDEX alerts_sent ON alerts (sent_at);

CREATE TABLE answers (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  alert_id TEXT REFERENCES alerts(id),
  choice TEXT NOT NULL,
  at INTEGER NOT NULL,
  received_at TEXT NOT NULL,
  via TEXT NOT NULL,
  late INTEGER NOT NULL DEFAULT 0 CHECK (late IN (0, 1)),
  device_id TEXT REFERENCES devices(id),
  UNIQUE (alert_id, choice, at)
);

CREATE TABLE uploads (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  stored_path TEXT NOT NULL UNIQUE,
  bytes INTEGER NOT NULL,
  type TEXT,
  instructions TEXT,
  sha256 TEXT NOT NULL,
  received_at TEXT NOT NULL,
  device_id TEXT NOT NULL REFERENCES devices(id),
  acked_at TEXT,
  acked_by TEXT,
  ack_note TEXT
);
CREATE INDEX uploads_device_day ON uploads (device_id, received_at);
