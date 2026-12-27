/**
 * The store's contract since 2026-09-19: SQLite holds message state and there
 * is no second copy in the process. These tests pin the invariants that the old
 * "Map is the truth, the database is a mirror" design could not satisfy — if a
 * regression reintroduces in-memory state, the raw-connection assertions fail.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { ensureV2Schema } from '../broker/src/schema.js'
import { createV2Store } from '../broker/src/store-v2.js'

const require = createRequire(import.meta.url)
const { DatabaseSync } = require('node:sqlite')

function withStore(run, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-v2truth-'))
  const store = createV2Store({ dataDir: dir, persist: true, leaseSeconds: 600, maxAttempts: 3, ...options })
  try {
    return run(store, dir)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

function msg(over = {}) {
  const now = Date.now() / 1000
  return {
    message_id: `m-${Math.random().toString(36).slice(2, 10)}`, root_id: 'r1', parent_id: null,
    origin: 'alpha', target: 'beta', kind: 'request', body: 'x', session_ref: '',
    created_at: now, expires_at: now + 3600, execution_mode: 'read', context: '', topic: '', ...over,
  }
}

test('housekeeping, notices, claim and named queue stats use the intended index ranges', (context) => {
  const prepare = context.mock.method(DatabaseSync.prototype, 'prepare')
  withStore((store, dir) => {
    const statements = prepare.mock.calls.map(({ arguments: [sql] }) => sql)
    const raw = new DatabaseSync(join(dir, 'relay-v2.db'))
    try {
      function plan(pattern) {
        const sql = statements.find((text) => pattern.test(text))
        assert.ok(sql, `missing store statement: ${pattern}`)
        const params = Array.from(sql.matchAll(/\?/g), () => 1)
        return raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map((row) => row.detail).join('\n')
      }
      for (const [pattern, index] of [
        [/SET status='expired'/, 'idx_v2_expire'],
        [/lease_until < \?/, 'idx_v2_reclaim'],
        [/attempts >= \?/, 'idx_v2_exhaust'],
        [/DELETE FROM relay_v2_messages/, 'idx_v2_purge'],
        [/kind='request' AND status IN/, 'idx_v2_pending_notice'],
        [/RETURNING/, 'idx_v2_claim'],
      ]) {
        const details = plan(pattern)
        assert.match(details, new RegExp(`SEARCH .*INDEX ${index} `))
        assert.doesNotMatch(details, /SCAN relay_v2_messages/)
      }
      assert.match(plan(/COUNT\(\*\).*WHERE target IN/s), /SEARCH .*COVERING INDEX idx_v2_claim \(target=\?\)/)
    } finally {
      raw.close()
    }
  })
})

test('shared schema upgrade retires the legacy ready index idempotently', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-v2schema-'))
  const raw = new DatabaseSync(join(dir, 'relay-v2.db'))
  try {
    raw.exec(`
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
      CREATE INDEX idx_v2_ready ON relay_v2_messages(target, status, created_at);
      INSERT INTO relay_v2_messages(
        message_id, root_id, origin, target, kind, body, idempotency_key,
        status, created_at, expires_at
      ) VALUES ('legacy-schema', 'legacy-root', 'alpha', 'beta', 'request', 'x', 'legacy-key', 'queued', 1, 2);
    `)
    ensureV2Schema(raw)
    ensureV2Schema(raw)
    const indexes = new Set(raw.prepare('PRAGMA index_list(relay_v2_messages)').all().map((row) => String(row.name)))
    const columns = new Set(raw.prepare('PRAGMA table_info(relay_v2_messages)').all().map((row) => String(row.name)))
    assert.ok(indexes.has('idx_v2_claim'))
    assert.equal(indexes.has('idx_v2_ready'), false)
    assert.ok(columns.has('allow_shared_write'))
    assert.ok(columns.has('lease_token'))
    assert.equal(raw.prepare('SELECT body FROM relay_v2_messages WHERE message_id=?').get('legacy-schema').body, 'x')
  } finally {
    raw.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('queue stats reuse a bounded snapshot without leaking filters or mutable results', (context) => {
  let clock = 100
  context.mock.method(performance, 'now', () => clock)
  withStore((store, dir) => {
    const now = Date.now() / 1000
    store.create(msg({ message_id: 'stats-old', created_at: now - 5 }), 'stats-old')
    store.create(msg({ message_id: 'stats-new', created_at: now }), 'stats-new')
    store.create(msg({ target: 'gamma' }), 'stats-other')
    const first = store.queueStats(['beta', 'empty'])
    assert.deepEqual(Object.keys(first), ['beta', 'empty'])
    assert.equal(first.beta.queued, 2)
    assert.equal(first.beta.oldest_queued_at, now - 5)
    assert.equal(first.empty.queued, 0)
    first.beta.queued = 900
    const raw = new DatabaseSync(join(dir, 'relay-v2.db'))
    try {
      raw.exec("UPDATE relay_v2_messages SET status='completed' WHERE message_id='stats-old'")
    } finally {
      raw.close()
    }
    clock += 10
    assert.equal(store.queueStats(['beta', 'empty']).beta.queued, 2)
    clock += 1990
    const refreshed = store.queueStats(['beta', 'empty'])
    assert.equal(refreshed.beta.queued, 1)
    assert.equal(refreshed.beta.oldest_queued_at, now)
    assert.equal(refreshed.beta.completed, 1)
    assert.deepEqual(store.queueStats([]), {})
    assert.deepEqual(Object.keys(store.queueStats(['gamma'])), ['gamma'])
    assert.deepEqual(Object.keys(store.queueStats()).sort(), ['beta', 'gamma'])
  })
})

test('a pull writes the lease to the table: an outside connection sees exactly what the caller got', () => {
  withStore((store, dir) => {
    const created = store.create(msg({ message_id: 'm-lease' }), 'k-lease')
    assert.equal(created.created, true)
    const [leased] = store.pull('beta', Date.now() / 1000, { limit: 1 })
    assert.equal(leased.status, 'leased')
    assert.ok(leased.lease_token)

    // A separate connection is the only way to prove the row — not a process
    // cache — is what the puller was handed.
    const raw = new DatabaseSync(join(dir, 'relay-v2.db'))
    try {
      const row = raw.prepare('SELECT status, attempts, lease_token, lease_until FROM relay_v2_messages WHERE message_id=?').get('m-lease')
      assert.deepEqual({ ...row }, { status: 'leased', attempts: 1, lease_token: leased.lease_token, lease_until: leased.lease_until })
    } finally {
      raw.close()
    }
  })
})

test('ack rejects an expired lease before cleanup without changing its row', () => {
  withStore((store) => {
    const now = Date.now() / 1000
    store.create(msg({ message_id: 'm-expired-ack' }), 'k-expired-ack')
    const [leased] = store.pull('beta', now, { limit: 1, leaseSeconds: 15 })
    const expiredAt = leased.lease_until + 1

    for (const outcome of ['completed', 'retry']) {
      for (const token of ['', leased.lease_token]) {
        assert.throws(
          () => store.ack(leased.message_id, 'beta', outcome, 'late', expiredAt, token),
          (error) => error.code === 'lease_mismatch',
        )
      }
      const unchanged = store.get(leased.message_id)
      assert.equal(unchanged.status, 'leased')
      assert.equal(unchanged.lease_token, leased.lease_token)
      assert.equal(unchanged.lease_until, leased.lease_until)
    }
  }, { requireLeaseToken: true })
})

test('strict ack rejects stale and missing tokens after reclaim, while the current token succeeds', () => {
  withStore((store) => {
    const now = Date.now() / 1000
    for (const [index, outcome] of ['completed', 'retry'].entries()) {
      const messageId = `m-strict-ack-${index}`
      store.create(msg({ message_id: messageId }), `k-strict-ack-${index}`)
      const [first] = store.pull('beta', now + index, { limit: 1, leaseSeconds: 15 })
      const reclaimAt = first.lease_until + 1
      const [current] = store.pull('beta', reclaimAt, { limit: 1, leaseSeconds: 600 })
      assert.equal(current.message_id, messageId)
      assert.notEqual(current.lease_token, first.lease_token)

      for (const token of [first.lease_token, '']) {
        assert.throws(
          () => store.ack(messageId, 'beta', outcome, 'stale', reclaimAt, token),
          (error) => error.code === 'lease_mismatch',
        )
        const unchanged = store.get(messageId)
        assert.equal(unchanged.status, 'leased')
        assert.equal(unchanged.lease_token, current.lease_token)
        assert.equal(unchanged.lease_until, current.lease_until)
      }

      store.ack(messageId, 'beta', outcome, 'current', reclaimAt, current.lease_token)
      const settled = store.get(messageId)
      assert.equal(settled.status, outcome === 'completed' ? 'completed' : 'queued')
      assert.equal(settled.lease_token, null)
      assert.equal(settled.lease_until, null)
    }
  }, { requireLeaseToken: true })
})

test('configured lease and attempt minima match the store safety bounds', () => {
  withStore((store) => {
    const now = Date.now() / 1000
    store.create(msg({ message_id: 'm-minimums' }), 'k-minimums')
    const [leased] = store.pull('beta', now, { limit: 1 })
    assert.ok(leased.lease_until >= now + 15)

    store.ack(leased.message_id, 'beta', 'retry', 'one attempt is enough', now, leased.lease_token)
    assert.equal(store.get(leased.message_id).status, 'failed')
  }, { leaseSeconds: 14, maxAttempts: 0 })
})

test('idempotency preserves the original record and query pages cap at 100', () => {
  withStore((store) => {
    const now = Date.now() / 1000
    const original = msg({ message_id: 'm-idem-original', root_id: 'r-original', body: 'original' })
    assert.deepEqual(store.create(original, 'idem-original'), { message_id: original.message_id, created: true })

    const duplicate = store.create({ ...original, message_id: 'm-idem-duplicate', root_id: 'r-duplicate', body: 'changed' }, 'idem-original')
    assert.deepEqual(duplicate, { message_id: original.message_id, created: false })
    assert.equal(store.get('m-idem-duplicate'), null)
    assert.equal(store.get(original.message_id).root_id, original.root_id)

    assert.equal(store.create({ ...original, message_id: 'm-idem-other-key' }, 'idem-other-key').created, true)
    assert.equal(store.create({ ...original, message_id: 'm-idem-other-origin', origin: 'gamma' }, 'idem-original').created, true)

    for (let index = 0; index < 105; index += 1) {
      store.create(msg({
        message_id: `m-page-${index}`,
        root_id: `r-page-${index}`,
        created_at: now + index + 1,
        expires_at: now + 3600 + index,
      }), `idem-page-${index}`)
    }
    const page = store.queryMessages('alpha', { limit: 1000 })
    assert.equal(page.length, 100)
  })
})

test('renew rejects a stale worker after the row is reclaimed and re-leased', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-v2-renew-race-'))
  const { DatabaseSync } = require('node:sqlite')
  const originalPrepare = DatabaseSync.prototype.prepare
  const now = Date.now() / 1000
  const reclaimAt = now + 16
  let store
  let raw
  let currentLease
  let injected = false

  DatabaseSync.prototype.prepare = function (sql) {
    const statement = originalPrepare.call(this, sql)
    const normalized = String(sql).replace(/\s+/g, ' ').trim()
    if (!normalized.startsWith('UPDATE relay_v2_messages SET lease_until=? WHERE message_id=?')) return statement
    return {
      run: (...args) => {
        if (!injected) {
          injected = true
          raw = new DatabaseSync(join(dir, 'relay-v2.db'))
          raw.prepare("UPDATE relay_v2_messages SET status='queued', lease_until=NULL, lease_token=NULL WHERE message_id=?").run(args[1])
          ;[currentLease] = store.pull('beta', reclaimAt, { limit: 1, leaseSeconds: 600 })
        }
        return statement.run(...args)
      },
    }
  }

  try {
    store = createV2Store({ dataDir: dir, persist: true, leaseSeconds: 15, maxAttempts: 3, requireLeaseToken: true })
    store.create(msg({ message_id: 'm-renew-race', expires_at: now + 3600 }), 'k-renew-race')
    const [firstLease] = store.pull('beta', now, { limit: 1, leaseSeconds: 15 })

    assert.throws(
      () => store.renewLease('m-renew-race', 'beta', firstLease.lease_token, now, 300),
      (error) => error.code === 'lease_mismatch',
    )
    assert.ok(currentLease?.lease_token)
    const after = store.get('m-renew-race')
    assert.equal(after.lease_token, currentLease.lease_token)
    assert.equal(after.lease_until, currentLease.lease_until)
  } finally {
    DatabaseSync.prototype.prepare = originalPrepare
    try { raw?.close() } catch {}
    try { store?.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
})

test('notification transaction rolls back a post-mark fault, metrics, and idempotency key', () => {
  withStore((store) => {
    const now = Date.now() / 1000
    const sourceId = 'm-notice-partial'
    const noticeKey = `undelivered:${sourceId}`
    store.create(msg({
      message_id: sourceId,
      created_at: now - 120,
      expires_at: now - 60,
    }), 'k-notice-partial')
    store.cleanup(now)

    const notice = msg({
      message_id: 'm-notice-partial-reply',
      root_id: 'r-notice-partial',
      parent_id: sourceId,
      origin: 'beta',
      target: 'alpha',
      kind: 'reply',
      body: 'undelivered',
      created_at: now,
      expires_at: now + 7 * 86400,
    })
    const countersBefore = store.counters
    const revisionBefore = store.failureRevision
    const originalMarkNotified = store.markNotified
    let injected = true
    store.markNotified = (...args) => {
      const marked = originalMarkNotified(...args)
      if (injected) {
        injected = false
        throw new Error('injected post-mark failure')
      }
      return marked
    }

    try {
      assert.throws(
        () => store.createAndMarkNotified(sourceId, notice, noticeKey, now),
        /injected post-mark failure/,
      )
      assert.deepEqual(store.counters, countersBefore, 'rolled-back notice creation must not change metrics')
      assert.equal(store.failureRevision, revisionBefore, 'a failed transaction must not change failure revision')
      assert.equal(store.get(sourceId).notified_at, null, 'the source mark must roll back')
      assert.equal(store.queryMessages('alpha', { root_id: 'r-notice-partial', kind: 'reply' }).length, 0)
      assert.equal(store.getFailedToNotify().some((row) => row.message_id === sourceId), true)
    } finally {
      store.markNotified = originalMarkNotified
    }

    const settled = store.createAndMarkNotified(sourceId, notice, noticeKey, now)
    assert.equal(settled.shouldWake, true)
    assert.equal(store.queryMessages('alpha', { root_id: 'r-notice-partial', kind: 'reply' }).length, 1)
    assert.equal(store.getFailedToNotify().some((row) => row.message_id === sourceId), false)

    const duplicate = store.createAndMarkNotified(sourceId, notice, noticeKey, now)
    assert.equal(duplicate.shouldWake, false)
    assert.equal(store.queryMessages('alpha', { root_id: 'r-notice-partial', kind: 'reply' }).length, 1)
  })
})

test('state an outside connection writes is what the store reports: no in-memory copy', () => {
  withStore((store, dir) => {
    store.create(msg({ message_id: 'm-ext' }), 'k-ext')
    const raw = new DatabaseSync(join(dir, 'relay-v2.db'))
    raw.prepare("UPDATE relay_v2_messages SET status='failed', attempts=7, last_error='written elsewhere' WHERE message_id='m-ext'").run()
    raw.close()

    const m = store.get('m-ext')
    assert.equal(m.status, 'failed')
    assert.equal(m.attempts, 7)
    // statusFor reads the same row, so an admin panel and the queue cannot disagree.
    assert.equal(store.statusFor('alpha', ['m-ext'])[0].last_error, 'written elsewhere')
  })
})

test('retention removes rows from the table, not only from a cache', () => {
  withStore((store, dir) => {
    const now = Date.now() / 1000
    store.create(msg({ message_id: 'm-old' }), 'k-old')
    store.pull('beta', now, { limit: 1 })
    store.ack('m-old', 'beta', 'completed', null, now)
    const raw = new DatabaseSync(join(dir, 'relay-v2.db'))
    try {
      assert.equal(raw.prepare('SELECT COUNT(*) n FROM relay_v2_messages').get().n, 1)
      store.cleanup(now + 31 * 86400)
      assert.equal(raw.prepare('SELECT COUNT(*) n FROM relay_v2_messages').get().n, 0)
    } finally {
      raw.close()
    }
    assert.equal(store.get('m-old'), null)
    assert.deepEqual(store.queueStats(['beta']).beta, { queued: 0, leased: 0, completed: 0, failed: 0, expired: 0, oldest_queued_at: null })
  })
})

test('cleanup is set-based: bulk expiry and exhausted attempts land in one pass', () => {
  withStore((store) => {
    const now = Date.now() / 1000
    for (let i = 0; i < 20; i += 1) {
      store.create(msg({ message_id: `m-exp-${i}`, created_at: now - 7200, expires_at: now - 60 }), `k-exp-${i}`)
    }
    for (let i = 0; i < 5; i += 1) {
      store.create(msg({ message_id: `m-att-${i}` }), `k-att-${i}`)
      store.pull('beta', now, { limit: 1 })
      store.ack(`m-att-${i}`, 'beta', 'retry', 'boom', now)
      store.pull('beta', now, { limit: 1 })
      store.ack(`m-att-${i}`, 'beta', 'retry', 'boom', now)
      store.pull('beta', now, { limit: 1 })
      store.ack(`m-att-${i}`, 'beta', 'retry', 'boom', now)
    }
    store.cleanup(now + 1)
    const statuses = store.queryMessages('alpha', { limit: 100 }).map((m) => m.status)
    assert.equal(statuses.filter((s) => s === 'expired').length, 20)
    assert.equal(statuses.filter((s) => s === 'failed').length, 5)
    // Not one of them is claimable any more.
    assert.equal(store.pull('beta', now + 1, { limit: 8 }).length, 0)
  })
})

test('counters and presence are metrics, not message state, and survive no DB write', () => {
  withStore((store, dir) => {
    const now = Date.now() / 1000
    store.create(msg({ message_id: 'm-metrics' }), 'k-metrics')
    assert.equal(store.counters.messages_created, 1)
    store.create(msg({ message_id: 'm-metrics-2' }), 'k-metrics')
    assert.deepEqual(store.counters, { messages_created: 1, messages_duplicate: 1, pulls: 0, acks_completed: 0, acks_retry: 0 })
    store.pull('beta', now, { limit: 1 })
    assert.equal(store.counters.pulls, 1)
    assert.ok(Math.abs(store.lastPullAt.beta - now) < 2)

    // The database holds only messages: no metrics table appeared.
    const raw = new DatabaseSync(join(dir, 'relay-v2.db'))
    try {
      const tables = raw.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name)
      assert.deepEqual(tables, ['relay_v2_messages'])
    } finally {
      raw.close()
    }
  })
})
