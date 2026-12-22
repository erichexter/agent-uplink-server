-- S4: the push log (budget counts) and the outbox (notifiers; webhooks join in S5). Spec 3.8, 3.10.
CREATE TABLE push_log (
  id INTEGER PRIMARY KEY,
  device_id TEXT NOT NULL,
  alert_id TEXT,
  level TEXT NOT NULL,
  status INTEGER,
  reason TEXT,
  sent INTEGER NOT NULL CHECK (sent IN (0, 1)),
  at TEXT NOT NULL
);
CREATE INDEX push_log_device ON push_log (device_id, sent, at);

CREATE TABLE outbox (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('webhook', 'notifier')),
  target TEXT NOT NULL,
  type TEXT NOT NULL,
  body_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at TEXT NOT NULL,
  done_at TEXT,
  dead_at TEXT,
  last_error TEXT
);
CREATE INDEX outbox_due ON outbox (done_at, dead_at, next_at);
