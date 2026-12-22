-- S5: the state of each webhook target (spec 3.9: after the last retry the hook is "failing" until
-- its next 2xx, and doctor shows it). The events themselves are outbox rows (004).
CREATE TABLE webhook_state (
  name TEXT PRIMARY KEY,
  failing_since TEXT,
  last_error TEXT,
  last_ok_at TEXT,
  last_dead_id TEXT
);
