const V2_MESSAGE_COLUMN_NAMES = [
  'message_id', 'root_id', 'parent_id', 'origin', 'target', 'kind', 'body',
  'session_ref', 'execution_mode', 'allow_shared_write', 'context', 'topic',
  'idempotency_key', 'status', 'attempts', 'lease_until', 'lease_token',
  'last_error', 'created_at', 'expires_at', 'completed_at', 'notified_at',
]

export const V2_MESSAGE_COLUMNS = Object.freeze([...V2_MESSAGE_COLUMN_NAMES])
export const V2_MESSAGE_COLUMNS_SQL = V2_MESSAGE_COLUMNS.join(', ')

// `idx_v2_claim` is (target, status, created_at) on purpose: two equality
// prefixes and then the index order *is* the delivery order, so a pull walks
// the index and stops once it has `limit` rows. The shape this replaces — a
// range test on expires_at ahead of created_at — made every claim re-sort all
// ready rows. `expires_at` stays a residual filter because `cleanup()` has
// already moved past-due rows to `expired`.
export const V2_SCHEMA = `
  CREATE TABLE IF NOT EXISTS relay_v2_messages (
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
  CREATE UNIQUE INDEX IF NOT EXISTS idx_v2_idempotency ON relay_v2_messages(origin, idempotency_key);
  CREATE INDEX IF NOT EXISTS idx_v2_claim ON relay_v2_messages(target, status, created_at);
  CREATE INDEX IF NOT EXISTS idx_v2_expire ON relay_v2_messages(expires_at)
    WHERE status IN ('queued', 'leased');
  CREATE INDEX IF NOT EXISTS idx_v2_reclaim ON relay_v2_messages(lease_until)
    WHERE status='leased' AND lease_until IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_v2_exhaust ON relay_v2_messages(attempts)
    WHERE status IN ('queued', 'leased') AND attempts > 0;
  CREATE INDEX IF NOT EXISTS idx_v2_purge ON relay_v2_messages(COALESCE(completed_at, created_at))
    WHERE status IN ('completed', 'expired', 'failed');
  CREATE INDEX IF NOT EXISTS idx_v2_pending_notice ON relay_v2_messages(status)
    WHERE kind='request' AND status IN ('failed', 'expired') AND notified_at IS NULL;
`

/**
 * Create or upgrade the v2 message schema in place.
 *
 * The base table intentionally omits the two v3 columns: ALTER TABLE below
 * adds them for both new databases and pre-v3 databases, preserving the
 * existing column order and upgrade behavior. This function is shared by the
 * broker and migration tooling so they cannot drift apart.
 */
export function ensureV2Schema(db) {
  db.exec(V2_SCHEMA)

  // lease_token / allow_shared_write came with the v3 protocol: add them to
  // databases created before they existed (a no-op on the current schema).
  const known = new Set(db.prepare('PRAGMA table_info(relay_v2_messages)').all().map((row) => String(row.name)))
  if (!known.has('allow_shared_write')) {
    db.exec('ALTER TABLE relay_v2_messages ADD COLUMN allow_shared_write INTEGER NOT NULL DEFAULT 0')
  }
  if (!known.has('lease_token')) {
    db.exec('ALTER TABLE relay_v2_messages ADD COLUMN lease_token TEXT')
  }

  // Retire the pre-rewrite index shape once. V2_SCHEMA already creates the
  // replacement above, so this is safe on every start.
  const indexes = new Set(db.prepare('PRAGMA index_list(relay_v2_messages)').all().map((row) => String(row.name)))
  if (indexes.has('idx_v2_ready')) db.exec('DROP INDEX idx_v2_ready')

  return db
}
