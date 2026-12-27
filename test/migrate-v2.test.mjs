import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)

test('migrate-v2 reports an actionable SQLite preflight when node:sqlite is unavailable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-migrate-preflight-'))
  const moduleUrl = pathToFileURL(join(repoRoot, 'setup', 'migrate-v2.mjs')).href
  const source = [
    "import Module from 'node:module'",
    'const originalLoad = Module._load',
    "Module._load = (request, parent, isMain) => request === 'node:sqlite' ? (() => { throw new Error('simulated Node 20') })() : originalLoad(request, parent, isMain)",
    `const { main } = await import(${JSON.stringify(moduleUrl)})`,
    `process.exitCode = await main(['--source', ${JSON.stringify(join(dir, 'missing.db'))}, '--data-dir', ${JSON.stringify(dir)}])`,
  ].join('\n')
  try {
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', source], { encoding: 'utf8' })
    assert.equal(result.status, 2, result.stderr || result.stdout)
    assert.match(result.stderr, /SQLite is unavailable/)
    assert.match(result.stderr, /Node\.js >=22\.13/)
    assert.match(result.stderr, /Node 24 recommended/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('migrate-v2 imports an old self-use DB and preserves state', { skip: !sqliteAvailable() }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-migrate-'))
  try {
    const sourceDb = join(dir, 'agent-relay.db')
    const { DatabaseSync } = require('node:sqlite')
    createSourceDatabase(sourceDb)
    const src = new DatabaseSync(sourceDb)
    const now = Date.now() / 1000
    insertSource(src, sourceRow('a'.repeat(32), 'r1', 'key:1', now, 'queued body', 'queued'))
    insertSource(src, sourceRow('b'.repeat(32), 'r2', 'key:2', now - 100, 'done body', 'completed', {
      execution_mode: 'write', topic: 't', attempts: 3, completed_at: now,
    }))
    src.close()

    const result = runMigration(sourceDb, dir)
    assert.equal(result.status, 0, result.stderr || result.stdout)
    assert.match(result.stdout, /migrated 2 message\(s\)/)
    assert.match(result.stdout, /backup=none \(new target\)/)

    const { createV2Store } = await import('../broker/src/store-v2.js')
    const store = createV2Store({ dataDir: dir, persist: true })
    const queued = store.get('a'.repeat(32))
    assert.equal(queued.status, 'queued')
    assert.equal(queued.origin, 'alpha')
    assert.equal(queued.target, 'beta')
    assert.equal(queued.kind, 'request')
    const done = store.get('b'.repeat(32))
    assert.equal(done.status, 'completed')
    assert.equal(done.attempts, 3)
    assert.equal(done.topic, 't')
    store.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('migrate-v2 imports the old-format SQLite fixture', { skip: !sqliteAvailable() }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-migrate-legacy-fixture-'))
  try {
    const sourceDb = join(dir, 'agent-relay.db')
    const { DatabaseSync } = require('node:sqlite')
    const source = new DatabaseSync(sourceDb)
    source.exec(readFileSync(join(repoRoot, 'test', 'fixtures', 'legacy-relay-messages.sql'), 'utf8'))
    source.close()

    const result = runMigration(sourceDb, dir)
    assert.equal(result.status, 0, result.stderr || result.stdout)
    assert.match(result.stdout, /migrated 1 message\(s\)/)

    const { createV2Store } = await import('../broker/src/store-v2.js')
    const store = createV2Store({ dataDir: dir, persist: true })
    const message = store.get('legacy-fixture-message')
    assert.equal(message.root_id, 'legacy-fixture-root')
    assert.equal(message.origin, 'hermes')
    assert.equal(message.target, 'codex')
    assert.equal(message.body, 'legacy fixture body')
    assert.equal(message.execution_mode, 'read')
    assert.equal(message.allow_shared_write, false)
    assert.equal(message.session_ref, '')
    assert.equal(message.lease_token, null)
    store.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('migrate-v2 maps an old source with optional columns missing', { skip: !sqliteAvailable() }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-migrate-missing-source-'))
  try {
    const sourceDb = join(dir, 'agent-relay.db')
    const { DatabaseSync } = require('node:sqlite')
    const src = new DatabaseSync(sourceDb)
    src.exec(`
      CREATE TABLE relay_messages (
        message_id TEXT PRIMARY KEY, root_id TEXT NOT NULL,
        origin TEXT NOT NULL, target TEXT NOT NULL, kind TEXT NOT NULL,
        body TEXT NOT NULL, idempotency_key TEXT NOT NULL, status TEXT NOT NULL,
        created_at REAL NOT NULL, expires_at REAL NOT NULL
      )
    `)
    const now = Date.now() / 1000
    src.prepare('INSERT INTO relay_messages VALUES (?,?,?,?,?,?,?,?,?,?)').run(
      'missing-optional', 'root-missing', 'alpha', 'beta', 'request', 'body',
      'missing:key', 'queued', now, now + 3600,
    )
    src.close()

    const result = runMigration(sourceDb, dir)
    assert.equal(result.status, 0, result.stderr || result.stdout)

    const { createV2Store } = await import('../broker/src/store-v2.js')
    const store = createV2Store({ dataDir: dir, persist: true })
    const message = store.get('missing-optional')
    assert.equal(message.execution_mode, 'read')
    assert.equal(message.session_ref, '')
    assert.equal(message.context, '')
    assert.equal(message.topic, '')
    assert.equal(message.attempts, 0)
    assert.equal(message.lease_token, null)
    store.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('migrate-v2 upgrades missing target columns, removes old index, backs up, and preserves rows', { skip: !sqliteAvailable() }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-migrate-old-target-'))
  try {
    const sourceDb = join(dir, 'agent-relay.db')
    const targetDb = join(dir, 'relay-v2.db')
    const { DatabaseSync } = require('node:sqlite')
    createSourceDatabase(sourceDb)
    const src = new DatabaseSync(sourceDb)
    const now = Date.now() / 1000
    insertSource(src, sourceRow('from-source', 'source-root', 'source:key', now, 'source body', 'queued'))
    src.close()

    const old = new DatabaseSync(targetDb)
    old.exec(`
      CREATE TABLE relay_v2_messages (
        message_id TEXT PRIMARY KEY, root_id TEXT NOT NULL, parent_id TEXT,
        origin TEXT NOT NULL, target TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL,
        session_ref TEXT, execution_mode TEXT NOT NULL DEFAULT 'read',
        context TEXT NOT NULL DEFAULT '', topic TEXT NOT NULL DEFAULT '',
        idempotency_key TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
        lease_until REAL, last_error TEXT, created_at REAL NOT NULL,
        expires_at REAL NOT NULL, completed_at REAL, notified_at REAL
      );
      CREATE UNIQUE INDEX idx_v2_idempotency ON relay_v2_messages(origin, idempotency_key);
      CREATE INDEX idx_v2_ready ON relay_v2_messages(target, status, expires_at, created_at);
    `)
    insertTargetOld(old, 'existing-target', 'existing-root', 'existing:key', now, 'existing body')
    old.close()

    const result = runMigration(sourceDb, dir)
    assert.equal(result.status, 0, result.stderr || result.stdout)
    assert.match(result.stdout, /backup=/)

    const backups = readdirSync(dir).filter((name) => name.includes('.bak-migrate-v2-'))
    assert.equal(backups.length, 1)
    assert.equal(existsSync(join(dir, backups[0])), true)
    const backup = new DatabaseSync(join(dir, backups[0]))
    assert.equal(backup.prepare('SELECT COUNT(*) AS n FROM relay_v2_messages').get().n, 1)
    assert.equal(new Set(backup.prepare('PRAGMA index_list(relay_v2_messages)').all().map((row) => row.name)).has('idx_v2_ready'), true)
    backup.close()

    const target = new DatabaseSync(targetDb)
    const columns = new Set(target.prepare('PRAGMA table_info(relay_v2_messages)').all().map((row) => row.name))
    assert.equal(columns.has('allow_shared_write'), true)
    assert.equal(columns.has('lease_token'), true)
    const indexes = new Set(target.prepare('PRAGMA index_list(relay_v2_messages)').all().map((row) => row.name))
    assert.equal(indexes.has('idx_v2_idempotency'), true)
    assert.equal(indexes.has('idx_v2_claim'), true)
    assert.equal(indexes.has('idx_v2_ready'), false)
    assert.equal(target.prepare('SELECT COUNT(*) AS n FROM relay_v2_messages').get().n, 2)
    assert.equal(target.prepare('SELECT body FROM relay_v2_messages WHERE message_id=?').get('existing-target').body, 'existing body')
    target.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('migrate-v2 is idempotent and keeps migrated data on rerun', { skip: !sqliteAvailable() }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-migrate-rerun-'))
  try {
    const sourceDb = join(dir, 'agent-relay.db')
    const { DatabaseSync } = require('node:sqlite')
    createSourceDatabase(sourceDb)
    const src = new DatabaseSync(sourceDb)
    const now = Date.now() / 1000
    insertSource(src, sourceRow('rerun-message', 'rerun-root', 'rerun:key', now, 'keep me', 'completed', {
      attempts: 2, completed_at: now,
    }))
    src.close()

    const first = runMigration(sourceDb, dir)
    assert.equal(first.status, 0, first.stderr || first.stdout)
    const second = runMigration(sourceDb, dir)
    assert.equal(second.status, 0, second.stderr || second.stdout)
    assert.match(second.stdout, /migrated 0 message\(s\)/)
    assert.match(second.stdout, /1 duplicate idempotency row\(s\) skipped/)

    const target = new DatabaseSync(join(dir, 'relay-v2.db'))
    assert.equal(target.prepare('SELECT COUNT(*) AS n FROM relay_v2_messages').get().n, 1)
    const row = target.prepare('SELECT status, attempts, body FROM relay_v2_messages WHERE message_id=?').get('rerun-message')
    assert.equal(row.status, 'completed')
    assert.equal(row.attempts, 2)
    assert.equal(row.body, 'keep me')
    target.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

function createSourceDatabase(path) {
  const { DatabaseSync } = require('node:sqlite')
  const db = new DatabaseSync(path)
  db.exec(`
    CREATE TABLE relay_messages (
      message_id TEXT PRIMARY KEY, root_id TEXT NOT NULL, parent_id TEXT,
      origin TEXT NOT NULL, target TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL,
      session_ref TEXT, execution_mode TEXT NOT NULL DEFAULT 'read',
      context TEXT NOT NULL DEFAULT '', topic TEXT NOT NULL DEFAULT '',
      idempotency_key TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
      lease_until REAL, last_error TEXT, created_at REAL NOT NULL,
      expires_at REAL NOT NULL, completed_at REAL, notified_at REAL
    )
  `)
  db.close()
}

function sourceRow(message_id, root_id, idempotency_key, now, body, status, extra = {}) {
  return {
    message_id, root_id, parent_id: null, origin: 'alpha', target: 'beta', kind: 'request', body,
    session_ref: 's', execution_mode: 'read', context: '', topic: '', idempotency_key, status,
    attempts: 0, lease_until: null, last_error: null, created_at: now, expires_at: now + 3600,
    completed_at: null, notified_at: null, ...extra,
  }
}

function insertSource(db, row) {
  const columns = [
    'message_id', 'root_id', 'parent_id', 'origin', 'target', 'kind', 'body', 'session_ref',
    'execution_mode', 'context', 'topic', 'idempotency_key', 'status', 'attempts', 'lease_until',
    'last_error', 'created_at', 'expires_at', 'completed_at', 'notified_at',
  ]
  db.prepare(`INSERT INTO relay_messages (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
    .run(...columns.map((column) => row[column]))
}

function insertTargetOld(db, message_id, root_id, idempotency_key, now, body) {
  const columns = [
    'message_id', 'root_id', 'parent_id', 'origin', 'target', 'kind', 'body', 'session_ref',
    'execution_mode', 'context', 'topic', 'idempotency_key', 'status', 'attempts', 'lease_until',
    'last_error', 'created_at', 'expires_at', 'completed_at', 'notified_at',
  ]
  db.prepare(`INSERT INTO relay_v2_messages (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
    .run(message_id, root_id, null, 'alpha', 'beta', 'request', body, 's', 'read', '', '', idempotency_key,
      'queued', 0, null, null, now, now + 3600, null, null)
}

function runMigration(source, dataDir) {
  return spawnSync(process.execPath, ['setup/migrate-v2.mjs', '--source', source, '--data-dir', dataDir], {
    cwd: repoRoot,
    encoding: 'utf8',
  })
}

function sqliteAvailable() {
  try {
    require('node:sqlite')
    return true
  } catch {
    return false
  }
}
