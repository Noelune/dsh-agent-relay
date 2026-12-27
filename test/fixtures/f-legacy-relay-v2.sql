CREATE TABLE relay_v2_messages (
  message_id TEXT PRIMARY KEY,
  root_id TEXT NOT NULL,
  parent_id TEXT,
  origin TEXT NOT NULL,
  target TEXT NOT NULL,
  kind TEXT NOT NULL,
  body TEXT NOT NULL,
  session_ref TEXT,
  execution_mode TEXT NOT NULL DEFAULT 'read',
  context TEXT NOT NULL DEFAULT '',
  topic TEXT NOT NULL DEFAULT '',
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_until REAL,
  last_error TEXT,
  created_at REAL NOT NULL,
  expires_at REAL NOT NULL,
  completed_at REAL,
  notified_at REAL
);
CREATE UNIQUE INDEX idx_v2_idempotency ON relay_v2_messages(origin, idempotency_key);
CREATE INDEX idx_v2_ready ON relay_v2_messages(target, status, expires_at, created_at);
INSERT INTO relay_v2_messages (
  message_id, root_id, parent_id, origin, target, kind, body, session_ref,
  execution_mode, context, topic, idempotency_key, status, attempts,
  lease_until, last_error, created_at, expires_at, completed_at, notified_at
) VALUES (
  'legacy-message-1', 'legacy-root-1', NULL, 'alpha', 'beta', 'request',
  'legacy fixture payload', 'legacy-session', 'read', '', 'legacy',
  'legacy-idempotency-1', 'queued', 0, NULL, NULL, 1700000000, 4102444800,
  NULL, NULL
);
