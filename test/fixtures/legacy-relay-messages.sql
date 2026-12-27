CREATE TABLE relay_messages (
  message_id TEXT PRIMARY KEY,
  root_id TEXT NOT NULL,
  origin TEXT NOT NULL,
  target TEXT NOT NULL,
  kind TEXT NOT NULL,
  body TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at REAL NOT NULL,
  expires_at REAL NOT NULL
);

INSERT INTO relay_messages (
  message_id, root_id, origin, target, kind, body, idempotency_key, status, created_at, expires_at
) VALUES (
  'legacy-fixture-message', 'legacy-fixture-root', 'hermes', 'codex', 'request',
  'legacy fixture body', 'legacy-fixture:key', 'queued', 1700000000, 4102444800
);
