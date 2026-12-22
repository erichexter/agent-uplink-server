-- S6a: approvals, the audit chain, checkpoints, pair codes. Spec 3.8, 5.3, 5.6, 5.12.
CREATE TABLE approvals (
  id TEXT PRIMARY KEY,
  summary TEXT NOT NULL,
  details TEXT NOT NULL,
  risk_from_agent TEXT NOT NULL CHECK (risk_from_agent IN ('low', 'medium', 'high')),
  risk TEXT NOT NULL CHECK (risk IN ('low', 'medium', 'high')),
  risk_rule TEXT,
  requested_by TEXT NOT NULL,
  action_key TEXT,
  action_sha256 TEXT,
  idempotency_key TEXT,
  content_sha256 TEXT NOT NULL CHECK (length(content_sha256) = 64),
  level TEXT NOT NULL,
  require_biometric INTEGER NOT NULL CHECK (require_biometric IN (0, 1)),
  nonce TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'approved', 'denied', 'expired', 'cancelled')),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  closed_at TEXT,
  decision_device_id TEXT,
  decision_via TEXT,
  decision_key TEXT,
  decision_pub TEXT,
  decision_at_phone INTEGER,
  decision_signed_string TEXT,
  decision_sig TEXT,
  cancelled_reason TEXT,
  push_result TEXT,
  push_delivered INTEGER NOT NULL DEFAULT 0,
  push_failed INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX approvals_state ON approvals (state, expires_at);
CREATE INDEX approvals_created ON approvals (created_at);
-- idempotency_key is unique per (requested_by, key) while pending (5.3).
CREATE UNIQUE INDEX approvals_idempotency ON approvals (requested_by, idempotency_key)
  WHERE idempotency_key IS NOT NULL AND state = 'pending';

-- The source of truth for the audit chain. Rows are never updated or deleted by the server.
CREATE TABLE audit_events (
  seq INTEGER PRIMARY KEY,
  ts TEXT NOT NULL,
  event TEXT NOT NULL,
  approval_id TEXT,
  device_id TEXT,
  actor TEXT NOT NULL,
  state_before TEXT,
  state_after TEXT,
  data_json TEXT NOT NULL,
  prev_hash TEXT NOT NULL CHECK (length(prev_hash) = 64),
  hash TEXT NOT NULL CHECK (length(hash) = 64)
);

CREATE TABLE checkpoints (
  id INTEGER PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id),
  seq INTEGER NOT NULL,
  hash TEXT NOT NULL,
  at INTEGER NOT NULL,
  sig TEXT NOT NULL,
  received_at TEXT NOT NULL
);
CREATE INDEX checkpoints_device ON checkpoints (device_id, id);

-- Only sha256(code) is stored (spec 2.5). voided_at: another code was used, or recover ran.
-- png_path: a QR PNG on a tmpfs that the server deletes when the code is used, voided or expired.
CREATE TABLE pair_codes (
  id TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL UNIQUE CHECK (length(sha256) = 64),
  kind TEXT NOT NULL CHECK (kind IN ('first', 'add', 'upgrade', 'rekey-bio', 'recover')),
  device_id TEXT REFERENCES devices(id),
  name TEXT NOT NULL,
  tid TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  voided_at TEXT,
  png_path TEXT,
  used_device_id TEXT
);

-- doctor: when the server last saw a remote request from the Docker bridge gateway, and from any
-- other remote address. Times only; no address is stored.
ALTER TABLE meta ADD COLUMN peer_gateway_at TEXT;
ALTER TABLE meta ADD COLUMN peer_other_at TEXT;

-- A bio re-key that waits for a co-sign keeps the new key here until the approval (5.6).
ALTER TABLE devices ADD COLUMN pending_bio_pub TEXT;
