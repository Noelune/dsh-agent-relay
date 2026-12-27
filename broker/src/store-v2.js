/**
 * v2 message store — full lifecycle, SQLite-backed.
 *
 * State machine: queued →(pull) leased →(ack completed) completed
 *                        └→(ack retry) queued (attempts+1; >= max → failed)
 *                queued/leased →(expires_at reached) expired
 *                failed/expired →(admin requeue) queued
 *
 * The database is the *only* copy of message state. Until this rewrite an
 * in-memory Map was the working copy and SQLite a mirror written on every
 * transition, which meant two answers to "what is the state of this message"
 * and a restart-dependent difference between them. Rows are now read and
 * written through one set of statements, so the queue has a single truth and
 * the broker keeps no per-message memory at all.
 *
 * `persist: false` selects `:memory:` rather than a second code path: the
 * statements, the state machine and the cleanup rules are identical in tests
 * and in production, which is the whole point of having one store.
 */
import { mkdirSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { PRESENCE_STALE_SECONDS } from './protocol.js'
import { ensureV2Schema, V2_MESSAGE_COLUMNS_SQL } from './schema.js'

const require = createRequire(import.meta.url)
// Loaded defensively so that an old Node reports *why* it failed instead of a
// bare MODULE_NOT_FOUND; there is no second storage engine to fall back to.
const DatabaseSync = (() => {
  try {
    return require('node:sqlite').DatabaseSync
  } catch {
    return null
  }
})()

const STATUS = {
  QUEUED: 'queued',
  LEASED: 'leased',
  COMPLETED: 'completed',
  FAILED: 'failed',
  EXPIRED: 'expired',
}
const RETENTION_SECONDS = 30 * 86400
const RECENT_WINDOW_SECONDS = 7 * 86400
const MAX_PRESENCE_ENTRIES = 1024
const QUEUE_STATS_TTL_MS = 1000

const COLUMNS = V2_MESSAGE_COLUMNS_SQL

const QUEUE_COUNTS = `SELECT target, status, COUNT(*) AS n, MIN(created_at) AS oldest FROM relay_v2_messages`

export function createV2Store({ dataDir, persist = true, leaseSeconds = 600, maxAttempts = 3, requireLeaseToken = false }) {
  // node:sqlite ships with Node >= 22.13; there is no second storage engine.
  if (typeof DatabaseSync !== 'function') {
    throw new Error('node:sqlite is unavailable — the broker requires Node >= 22.13 (built-in SQLite)')
  }
  const maxAttemptsValue = Math.max(1, Number(maxAttempts))
  const leaseSecondsValue = Math.max(15, Number(leaseSeconds))
  const requireLeaseTokenValue = requireLeaseToken === true
  // Process-local presence and counters — queue metrics, not message state, so
  // they deliberately stay out of the table. `lastPullAt` backs presence and the
  // on-demand wake gate; a restart only makes it conservative (it re-wakes a
  // recipient rather than assuming someone is polling).
  const lastPullAt = new Map()
  const counters = { messages_created: 0, messages_duplicate: 0, pulls: 0, acks_completed: 0, acks_retry: 0 }
  let failureRevision = 0
  let queueSnapshot

  function prunePresence(now) {
    const cutoff = Number(now) - PRESENCE_STALE_SECONDS
    for (const [target, seenAt] of lastPullAt) {
      if (seenAt <= cutoff) lastPullAt.delete(target)
    }
  }

  function notePull(target, now) {
    prunePresence(now)
    if (!lastPullAt.has(target) && lastPullAt.size >= MAX_PRESENCE_ENTRIES) {
      let oldestTarget
      let oldestSeenAt = Infinity
      for (const [candidate, seenAt] of lastPullAt) {
        if (seenAt < oldestSeenAt) {
          oldestTarget = candidate
          oldestSeenAt = seenAt
        }
      }
      if (oldestTarget !== undefined) lastPullAt.delete(oldestTarget)
    }
    lastPullAt.set(target, now)
  }

  if (persist) mkdirSync(dataDir, { recursive: true })
  const db = new DatabaseSync(persist ? join(dataDir, 'relay-v2.db') : ':memory:')
  // synchronous stays at SQLite's FULL default: this is a durable queue, and a
  // benchmark that says otherwise is measuring a 3,000-message backlog that no
  // local circle ever builds (one fsync per commit is ~2 ms, and the pull path
  // batches its claims into a single commit — see `tx`).
  db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=2000;')
  ensureV2Schema(db)

  // Prepared once: the pull/ack path runs these per request.
  const stmt = {
    get: db.prepare(`SELECT ${COLUMNS} FROM relay_v2_messages WHERE message_id=?`),
    byIdem: db.prepare('SELECT message_id FROM relay_v2_messages WHERE origin=? AND idempotency_key=?'),
    insert: db.prepare(`INSERT INTO relay_v2_messages(${COLUMNS}) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`),
    // Claim one ready message and hand it back, in a single statement. The
    // token is a fresh delivery credential (v3): tokened acks and renewals must
    // match it while the lease is active. Tokenless acks remain enabled for
    // legacy clients by default; strict mode rejects missing tokens, and
    // conditional updates still reject stale transitions.
    // `idx_v2_claim` walks the selection in delivery order.
    claim: db.prepare(`
      UPDATE relay_v2_messages
         SET status='leased', attempts=attempts+1, lease_until=?, lease_token=?
       WHERE message_id = (
         SELECT message_id FROM relay_v2_messages
          WHERE target=? AND status='queued' AND expires_at>=? AND attempts<?
            AND (? IS NULL OR root_id=?)
          ORDER BY created_at, message_id LIMIT 1)
      RETURNING ${COLUMNS}`),
    expire: db.prepare(`
      UPDATE relay_v2_messages SET status='expired', lease_until=NULL, lease_token=NULL
       WHERE status IN ('queued', 'leased') AND expires_at < ?`),
    reclaim: db.prepare(`
      UPDATE relay_v2_messages SET status='queued', lease_until=NULL, lease_token=NULL
       WHERE status='leased' AND lease_until IS NOT NULL AND lease_until < ?`),
    exhaust: db.prepare(`
      UPDATE relay_v2_messages
         SET status='failed', lease_until=NULL, lease_token=NULL,
             completed_at=COALESCE(completed_at, ?),
             last_error=COALESCE(last_error, 'attempts exhausted without acknowledgement')
       WHERE status IN ('queued', 'leased') AND attempts >= ? AND attempts > 0`),
    purge: db.prepare(`
      DELETE FROM relay_v2_messages
       WHERE status IN ('completed', 'expired', 'failed') AND COALESCE(completed_at, created_at) < ?`),
    complete: db.prepare(`
      UPDATE relay_v2_messages SET status='completed', lease_until=NULL, lease_token=NULL,
             completed_at=?, last_error=NULL
       WHERE message_id=? AND target=? AND status='leased'
         AND lease_until IS NOT NULL AND lease_until>=?
         AND (?='' OR lease_token=?)`),
    retryQueue: db.prepare(`
      UPDATE relay_v2_messages SET status='queued', lease_until=NULL, lease_token=NULL, last_error=?
       WHERE message_id=? AND target=? AND status='leased'
         AND lease_until IS NOT NULL AND lease_until>=?
         AND (?='' OR lease_token=?)`),
    retryFail: db.prepare(`
      UPDATE relay_v2_messages SET status='failed', lease_until=NULL, lease_token=NULL,
             completed_at=?, last_error=?
       WHERE message_id=? AND target=? AND status='leased'
         AND lease_until IS NOT NULL AND lease_until>=?
         AND (?='' OR lease_token=?)`),
    renew: db.prepare(`
      UPDATE relay_v2_messages SET lease_until=?
       WHERE message_id=? AND target=? AND status='leased'
         AND lease_until IS NOT NULL AND lease_until>=?
         AND lease_token=?`),
    requeue: db.prepare(`
      UPDATE relay_v2_messages
         SET status='queued', attempts=0, lease_until=NULL, lease_token=NULL, notified_at=NULL,
             last_error=COALESCE(last_error, 'requeued by operator')
       WHERE message_id=? AND status IN ('leased', 'failed', 'expired', 'completed')`),
    cancel: db.prepare(`
      UPDATE relay_v2_messages SET status='completed', lease_until=NULL, lease_token=NULL,
             completed_at=?, last_error=COALESCE(last_error, 'cancelled by operator')
       WHERE message_id=? AND status IN ('queued', 'leased', 'failed', 'expired')`),
    notify: db.prepare('UPDATE relay_v2_messages SET notified_at=? WHERE message_id=? AND notified_at IS NULL'),
    failedToNotify: db.prepare(`
      SELECT ${COLUMNS} FROM relay_v2_messages
       WHERE kind='request' AND status IN ('failed', 'expired') AND notified_at IS NULL`),
    statusOne: db.prepare(`SELECT ${COLUMNS} FROM relay_v2_messages WHERE message_id=? AND (origin=? OR target=?)`),
    recent: db.prepare(`
      SELECT ${COLUMNS} FROM relay_v2_messages
       WHERE (origin=? OR target=?) AND created_at >= ?
       ORDER BY created_at DESC, message_id DESC LIMIT ?`),
    stuck: db.prepare(`
      SELECT ${COLUMNS} FROM relay_v2_messages
       WHERE target=? AND status IN ('queued', 'leased', 'failed', 'expired') AND created_at >= ?
       ORDER BY created_at DESC, message_id DESC LIMIT ?`),
    counts: db.prepare(`${QUEUE_COUNTS} GROUP BY target, status`),
    countsFor: db.prepare(`${QUEUE_COUNTS} WHERE target IN (SELECT value FROM json_each(?)) GROUP BY target, status`),
  }

  // -- rows in, records out ----------------------------------------------

  function record(row) {
    if (!row) return null
    return {
      message_id: row.message_id,
      root_id: row.root_id,
      parent_id: row.parent_id ?? null,
      origin: row.origin,
      target: row.target,
      kind: row.kind,
      body: row.body,
      session_ref: row.session_ref ?? '',
      execution_mode: row.execution_mode,
      allow_shared_write: Boolean(row.allow_shared_write),
      context: row.context ?? '',
      topic: row.topic ?? '',
      idempotency_key: row.idempotency_key,
      status: row.status,
      attempts: row.attempts,
      lease_until: row.lease_until ?? null,
      lease_token: row.lease_token ?? null,
      last_error: row.last_error ?? null,
      created_at: row.created_at,
      expires_at: row.expires_at,
      completed_at: row.completed_at ?? null,
      notified_at: row.notified_at ?? null,
    }
  }

  function summarize(m) {
    return {
      message_id: m.message_id,
      origin: m.origin,
      target: m.target,
      kind: m.kind,
      status: m.status,
      attempts: m.attempts,
      last_error: m.last_error ? String(m.last_error).slice(0, 300) : '',
      created_at: m.created_at,
      expires_at: m.expires_at,
      completed_at: m.completed_at ?? null,
      topic: m.topic || '',
    }
  }

  const select = (statement, ...args) => statement.all(...args).map(record)

  // -- lifecycle ---------------------------------------------------------

  /**
   * Run `body` as one write transaction. A pull is housekeeping plus up to
   * `limit` claims, and those must land together: otherwise a crash between two
   * statements could leave part of a batch leased, and — the reason it also
   * matters for speed — WAL mode fsyncs on every autocommitted statement, so a
   * pull of 8 messages would cost 9 commits instead of 1.
   */
  function tx(body) {
    const countersBefore = { ...counters }
    const revisionBefore = failureRevision
    db.exec('BEGIN IMMEDIATE')
    try {
      const out = body()
      db.exec('COMMIT')
      return out
    } catch (err) {
      try { db.exec('ROLLBACK') } catch { /* already unwound */ }
      Object.assign(counters, countersBefore)
      failureRevision = revisionBefore
      throw err
    }
  }

  /**
   * Bring the table up to date with `now`: expiry, lease recovery, exhausted
   * attempts, then retention. One set-based statement per rule replaces the
   * per-message JS loop, and terminal rows past retention leave with their
   * idempotency entry, so the unique index cannot grow without bound.
   */
  function sweep(now) {
    const expired = stmt.expire.run(now).changes
    stmt.reclaim.run(now)
    const exhausted = stmt.exhaust.run(now, maxAttemptsValue).changes
    stmt.purge.run(now - RETENTION_SECONDS)
    if (expired || exhausted) failureRevision += 1
  }

  function cleanup(now) {
    tx(() => sweep(now))
  }

  function create(message, idempotencyKey) {
    const origin = String(message.origin)
    const key = String(idempotencyKey)
    const existing = stmt.byIdem.get(origin, key)
    if (existing) {
      counters.messages_duplicate += 1
      return { message_id: existing.message_id, created: false }
    }
    stmt.insert.run(
      String(message.message_id), String(message.root_id ?? ''), message.parent_id ?? null,
      origin, String(message.target), String(message.kind), String(message.body ?? ''),
      String(message.session_ref ?? ''), String(message.execution_mode || 'read').toLowerCase(),
      message.allow_shared_write ? 1 : 0, String(message.context ?? ''), String(message.topic ?? ''),
      key, STATUS.QUEUED, 0, null, null, null,
      Number(message.created_at) || 0, Number(message.expires_at) || 0, null, null,
    )
    counters.messages_created += 1
    return { message_id: String(message.message_id), created: true }
  }

  function get(messageId) {
    return record(stmt.get.get(String(messageId)))
  }

  function pull(target, now, { limit = 8, leaseSeconds: requestedLease, matchRootId = '' } = {}) {
    notePull(target, now)
    counters.pulls += 1
    const leaseUntil = now + (requestedLease ?? leaseSecondsValue)
    // A targeted claim lets a caller wait for one specific conversation (the
    // synchronous `relay ask` handoff) without stealing the rest of its inbox,
    // which stays available to a normal poller.
    const wantedRoot = matchRootId ? String(matchRootId) : null
    const wanted = Math.max(1, Math.trunc(Number(limit) || 8))
    return tx(() => {
      sweep(now)
      const out = []
      for (let i = 0; i < wanted; i += 1) {
        const row = stmt.claim.get(leaseUntil, randomBytes(32).toString('base64url'), target, now, maxAttemptsValue, wantedRoot, wantedRoot)
        if (!row) break
        out.push(record(row))
      }
      return out
    })
  }

  function ack(messageId, target, outcome, error, now, leaseToken = '') {
    const suppliedLeaseToken = String(leaseToken ?? '')
    const m = get(messageId)
    if (!m || m.target !== target) {
      const err = new Error('message is not assigned to this agent')
      err.code = 'forbidden'
      throw err
    }
    if (!suppliedLeaseToken && requireLeaseTokenValue) {
      const err = new Error('lease_token is required')
      err.code = 'lease_mismatch'
      throw err
    }
    if (m.status !== STATUS.LEASED) {
      const err = new Error(suppliedLeaseToken ? 'lease is no longer active' : 'message is not currently leased')
      err.code = suppliedLeaseToken ? 'lease_mismatch' : 'bad_request'
      throw err
    }
    if (m.lease_until == null || m.lease_until < now || (suppliedLeaseToken && m.lease_token !== suppliedLeaseToken)) {
      const err = new Error('lease is no longer active')
      err.code = 'lease_mismatch'
      throw err
    }
    let changes
    if (outcome === 'completed') {
      changes = stmt.complete.run(now, m.message_id, target, now, suppliedLeaseToken, suppliedLeaseToken).changes
      if (changes !== 1) {
        const err = new Error('lease is no longer active')
        err.code = 'lease_mismatch'
        throw err
      }
      counters.acks_completed += 1
      return
    }
    if (outcome !== 'retry') {
      const err = new Error('invalid acknowledgement outcome')
      err.code = 'bad_request'
      throw err
    }
    const exhausted = m.attempts >= maxAttemptsValue
    if (exhausted) {
      changes = stmt.retryFail.run(now, String(error || 'retry exhausted').slice(0, 300), m.message_id, target, now, suppliedLeaseToken, suppliedLeaseToken).changes
    } else {
      changes = stmt.retryQueue.run(error ? String(error).slice(0, 300) : null, m.message_id, target, now, suppliedLeaseToken, suppliedLeaseToken).changes
    }
    if (changes !== 1) {
      const err = new Error('lease is no longer active')
      err.code = 'lease_mismatch'
      throw err
    }
    if (exhausted) failureRevision += 1
    counters.acks_retry += 1
  }

  /** Extend the delivery lease of a leased message (v3). Returns the new lease_until. */
  function renewLease(messageId, target, leaseToken, now, seconds) {
    const suppliedLeaseToken = String(leaseToken ?? '')
    const m = get(messageId)
    const active = m && m.target === target && Boolean(suppliedLeaseToken)
      && m.status === STATUS.LEASED && m.lease_token === suppliedLeaseToken
      && m.lease_until != null && m.lease_until >= now
    if (!active) {
      const err = new Error('lease is no longer active')
      err.code = 'lease_mismatch'
      throw err
    }
    const leaseUntil = now + Math.max(15, Math.min(Math.floor(Number(seconds) || leaseSecondsValue), 3600))
    const changes = stmt.renew.run(leaseUntil, m.message_id, target, now, suppliedLeaseToken).changes
    if (changes !== 1) {
      const err = new Error('lease is no longer active')
      err.code = 'lease_mismatch'
      throw err
    }
    return leaseUntil
  }

  /** Operator reset: attempts go back to zero so an exhausted message can run again. */
  function requeue(messageId) {
    return stmt.requeue.run(String(messageId)).changes > 0
  }

  function cancel(messageId, now) {
    return stmt.cancel.run(now, String(messageId)).changes > 0
  }

  // -- queries -----------------------------------------------------------

  function statusFor(agent, ids) {
    return (ids ?? []).map((raw) => {
      const message_id = String(raw)
      const m = record(stmt.statusOne.get(message_id, agent, agent))
      return m ? summarize(m) : { message_id, status: 'not_found', attempts: 0 }
    })
  }

  function recentFor(agent, now, limit = 20) {
    return select(stmt.recent, agent, agent, now - RECENT_WINDOW_SECONDS, Math.max(1, Math.trunc(Number(limit) || 20))).map(summarize)
  }

  function queryMessages(agent, filters) {
    const where = ['(origin=? OR target=?)']
    const args = [agent, agent]
    for (const [column, value, fold] of [
      ['message_id', filters.message_id, false], ['root_id', filters.root_id, false],
      ['origin', filters.origin, true], ['target', filters.target, true],
      ['kind', filters.kind, true], ['status', filters.status, true],
    ]) {
      if (value === undefined || value === null || value === '') continue
      where.push(`${column}=?`)
      args.push(fold ? String(value).toLowerCase() : String(value))
    }
    // `instr` is a literal substring match, like the old in-memory filter —
    // LIKE would treat a `%` or `_` in a topic as a wildcard.
    if (filters.topic) { where.push('instr(topic, ?) > 0'); args.push(String(filters.topic)) }
    const since = Number(filters.since) || 0
    if (since > 0) { where.push('created_at >= ?'); args.push(since) }
    const limit = Math.max(1, Math.min(Math.trunc(Number(filters.limit) || 50), 100))
    const sql = `SELECT ${COLUMNS} FROM relay_v2_messages WHERE ${where.join(' AND ')} ORDER BY created_at DESC, message_id DESC LIMIT ?`
    return select(db.prepare(sql), ...args, limit).map((m) => ({ ...summarize(m), body: m.body }))
  }

  /** Non-terminal messages targeting `agent` (for admin/status). */
  function stuckFor(agent, now, limit = 50) {
    const wanted = Math.max(1, Math.min(Math.trunc(Number(limit) || 50), 100))
    return select(stmt.stuck, agent, now - RECENT_WINDOW_SECONDS, wanted).map((m) => ({
      ...summarize(m), body_preview: String(m.body).slice(0, 120),
    }))
  }

  /** Requests that failed or expired and have not yet produced a notice. */
  function getFailedToNotify() {
    return select(stmt.failedToNotify)
  }

  /** Mark a message as notified exactly once. Returns false if already notified. */
  function markNotified(messageId, now) {
    return stmt.notify.run(now, String(messageId)).changes > 0
  }

  /**
   * Persist an undelivered notice and mark its source in one transaction.
   * `create` is idempotent on the notice key, so a notice inserted before a
   * broker restart is confirmed rather than duplicated before the source is
   * marked. The caller may wake the sender only when `shouldWake` is true.
   */
  function createAndMarkNotified(messageId, notice, idempotencyKey, now) {
    return tx(() => {
      const storedNotice = storeApi.create(notice, idempotencyKey)
      if (!storeApi.markNotified(messageId, now)) {
        const source = storeApi.get(messageId)
        if (source?.notified_at != null && storedNotice.created === false) {
          return { ...storedNotice, shouldWake: false }
        }
        const err = new Error('failed to mark undelivered notice source')
        err.code = 'notification_mark_failed'
        throw err
      }
      return { ...storedNotice, shouldWake: true }
    })
  }

  /** Per-agent queue counts (for /healthz, matching the self-use broker). */
  function queueStats(agentNames) {
    const names = agentNames == null ? null : [...new Set(agentNames)]
    const key = JSON.stringify(names)
    const now = performance.now()
    if (queueSnapshot?.key !== key || now >= queueSnapshot.expiresAt) {
      const rows = names === null ? stmt.counts.all() : stmt.countsFor.all(key)
      queueSnapshot = { key, rows, expiresAt: now + QUEUE_STATS_TTL_MS }
    }
    const grouped = queueSnapshot.rows
    const out = {}
    for (const name of names ?? new Set(grouped.map((row) => row.target))) {
      out[name] = { queued: 0, leased: 0, completed: 0, failed: 0, expired: 0, oldest_queued_at: null }
    }
    for (const row of grouped) {
      const q = out[row.target]
      if (!q || q[row.status] === undefined) continue
      q[row.status] += row.n
      if (row.status === STATUS.QUEUED && (q.oldest_queued_at === null || row.oldest < q.oldest_queued_at)) {
        q.oldest_queued_at = row.oldest
      }
    }
    return out
  }

  function close() {
    if (persist) {
      // Fold the WAL back into the database on a clean stop. Long runs are
      // covered by SQLite's own auto-checkpoint (1,000 pages); the incident this
      // guards against was a 136 KB database carrying a 3.5 MB WAL because the
      // process had been killed without ever checkpointing.
      try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)') } catch { /* best-effort */ }
    }
    try { db.close() } catch { /* already closed */ }
  }

  // No housekeeping timer lives here on purpose: `broker/src/index.js` sweeps
  // every 60 s, and it has to, because expiry also produces the "undelivered"
  // notices the store cannot send by itself — a second scheduler here would just
  // be another place holding the same rule. A message that expires while nobody
  // pulls reads as `queued` until that sweep runs; the claim path re-checks
  // `expires_at`, so it can never be delivered after its deadline, only marked
  // expired a little late.
  cleanup(Date.now() / 1000)

  const storeApi = {
    create, get, pull, ack, renewLease, requeue, cancel, statusFor, recentFor, queryMessages,
    getFailedToNotify, markNotified, createAndMarkNotified, stuckFor, queueStats, cleanup, close,
    get failureRevision() { return failureRevision },
    get lastPullAt() {
      prunePresence(Date.now() / 1000)
      return Object.fromEntries(lastPullAt)
    },
    get counters() { return { ...counters } },
  }
  return storeApi
}
