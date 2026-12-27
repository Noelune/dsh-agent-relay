#!/usr/bin/env node
/**
 * Migrate a self-use Python broker's message database into the Node broker's
 * v2 store (relay-v2.db).
 *
 * Usage:
 *   node setup/migrate-v2.mjs --source <self-use agent-relay.db> --data-dir <repo broker dataDir>
 *
 * The broker store owns the target schema and its in-place upgrades. This
 * command only validates the source, maps rows, backs up an existing target,
 * and verifies the result.
 */
import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { createV2Store } from '../broker/src/store-v2.js'

const require = createRequire(import.meta.url)
const SOURCE_TABLE = 'relay_messages'
const TARGET_TABLE = 'relay_v2_messages'
const USAGE = 'usage: node setup/migrate-v2.mjs --source <agent-relay.db> --data-dir <repo dataDir>'

const SOURCE_COLUMNS = [
  'message_id', 'root_id', 'parent_id', 'origin', 'target', 'kind', 'body',
  'session_ref', 'execution_mode', 'allow_shared_write', 'context', 'topic',
  'idempotency_key', 'status', 'attempts', 'lease_until', 'lease_token',
  'last_error', 'created_at', 'expires_at', 'completed_at', 'notified_at',
]
const REQUIRED_SOURCE_COLUMNS = [
  'message_id', 'root_id', 'origin', 'target', 'kind', 'body',
  'idempotency_key', 'status', 'created_at', 'expires_at',
]
const REQUIRED_TARGET_COLUMNS = [
  'message_id', 'root_id', 'parent_id', 'origin', 'target', 'kind', 'body',
  'session_ref', 'execution_mode', 'allow_shared_write', 'context', 'topic',
  'idempotency_key', 'status', 'attempts', 'lease_until', 'lease_token',
  'last_error', 'created_at', 'expires_at', 'completed_at', 'notified_at',
]

function parseArgs(argv) {
  const out = {}
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--source') out.source = argv[++index]
    else if (argv[index] === '--data-dir') out.dataDir = argv[++index]
    else if (argv[index] === '--help') out.help = true
  }
  return out
}

function quoteIdentifier(name) {
  return `"${String(name).replaceAll('"', '""')}"`
}

export function requireSQLite() {
  try {
    const sqlite = require('node:sqlite')
    if (typeof sqlite.DatabaseSync !== 'function') throw new Error('DatabaseSync is unavailable')
    return sqlite.DatabaseSync
  } catch {
    throw new Error(
      'SQLite is unavailable. migrate-v2 requires Node.js >=22.13 with built-in node:sqlite; '
      + 'use Node 22.13+ (Node 24 recommended), verify with `node --version`, and rerun.',
    )
  }
}

function tableColumns(db, tableName) {
  return new Set(db.prepare(`PRAGMA table_info(${quoteIdentifier(tableName)})`).all().map((row) => String(row.name)))
}

function readSource(src) {
  const columns = tableColumns(src, SOURCE_TABLE)
  if (!columns.size) {
    throw new Error(`source database is missing table ${SOURCE_TABLE}`)
  }
  const missing = REQUIRED_SOURCE_COLUMNS.filter((column) => !columns.has(column))
  if (missing.length) {
    throw new Error(`source table ${SOURCE_TABLE} is missing required columns: ${missing.join(', ')}`)
  }
  const rows = src.prepare(`SELECT * FROM ${quoteIdentifier(SOURCE_TABLE)}`).all()
  for (let index = 0; index < rows.length; index += 1) {
    const missingValue = REQUIRED_SOURCE_COLUMNS.find((column) => rows[index][column] === null || rows[index][column] === undefined)
    if (missingValue) {
      throw new Error(`source row ${index + 1} is missing required value: ${missingValue}`)
    }
  }
  return { columns, rows }
}

function defaultValue(column) {
  if (column === 'execution_mode') return 'read'
  if (column === 'session_ref' || column === 'context' || column === 'topic') return ''
  if (column === 'attempts') return 0
  if (column === 'allow_shared_write') return 0
  return null
}

function mapRow(row, sourceColumns) {
  const mapped = {}
  for (const column of SOURCE_COLUMNS) {
    if (!sourceColumns.has(column) || row[column] === undefined || row[column] === null) {
      mapped[column] = defaultValue(column)
    } else {
      mapped[column] = column === 'allow_shared_write' ? (row[column] ? 1 : 0) : row[column]
    }
  }
  return mapped
}

function targetBackupPath(targetPath) {
  const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14)
  return `${targetPath}.bak-migrate-v2-${stamp}-${randomBytes(4).toString('hex')}`
}

function backupExistingTarget(targetPath, DatabaseSync) {
  if (!existsSync(targetPath)) return null
  if (!statSync(targetPath).isFile()) throw new Error(`target database is not a file: ${targetPath}`)

  const current = new DatabaseSync(targetPath)
  try {
    const checkpoint = current.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()
    if (checkpoint && Number(checkpoint.busy) > 0) {
      throw new Error(`target database is busy; stop the broker and retry: ${targetPath}`)
    }
  } finally {
    current.close()
  }

  const backupPath = targetBackupPath(targetPath)
  copyFileSync(targetPath, backupPath)
  return backupPath
}

function ensureTargetSchema(dataDir) {
  // AH integration point: once broker/src/schema.js is extracted, replace this
  // adapter with its schema/upgrade entry point. Until then createV2Store is the
  // current exported owner, so migrate-v2 contains no duplicate target DDL.
  const store = createV2Store({ dataDir, persist: true })
  store.close()
}

function inspectTarget(target) {
  const columns = tableColumns(target, TARGET_TABLE)
  const missingColumns = REQUIRED_TARGET_COLUMNS.filter((column) => !columns.has(column))
  if (missingColumns.length) {
    throw new Error(`target table ${TARGET_TABLE} is missing columns after schema upgrade: ${missingColumns.join(', ')}`)
  }

  const indexes = target.prepare(`PRAGMA index_list(${quoteIdentifier(TARGET_TABLE)})`).all()
  const byName = new Map(indexes.map((row) => [String(row.name), row]))
  if (!byName.has('idx_v2_idempotency') || !Number(byName.get('idx_v2_idempotency').unique)) {
    throw new Error(`target table ${TARGET_TABLE} is missing the unique idx_v2_idempotency index`)
  }
  if (!byName.has('idx_v2_claim')) {
    throw new Error(`target table ${TARGET_TABLE} is missing the idx_v2_claim index`)
  }
  if (byName.has('idx_v2_ready')) {
    throw new Error(`obsolete idx_v2_ready index remains on ${TARGET_TABLE}`)
  }
  return columns
}

function insertRows(target, rows, targetColumns) {
  const insertColumns = SOURCE_COLUMNS.filter((column) => targetColumns.has(column))
  const insert = target.prepare(
    `INSERT OR IGNORE INTO ${quoteIdentifier(TARGET_TABLE)} (${insertColumns.map(quoteIdentifier).join(', ')}) `
    + `VALUES (${insertColumns.map(() => '?').join(', ')})`,
  )
  let imported = 0
  let skipped = 0
  target.exec('BEGIN IMMEDIATE')
  try {
    for (const row of rows) {
      const info = insert.run(...insertColumns.map((column) => row[column]))
      if (info.changes > 0) imported += 1
      else skipped += 1
    }
    target.exec('COMMIT')
  } catch (error) {
    try { target.exec('ROLLBACK') } catch {}
    throw error
  }
  return { imported, skipped }
}

function validateRows(target, rows) {
  const byId = target.prepare(`SELECT message_id FROM ${quoteIdentifier(TARGET_TABLE)} WHERE message_id=?`)
  const byIdempotency = target.prepare(
    `SELECT message_id FROM ${quoteIdentifier(TARGET_TABLE)} WHERE origin=? AND idempotency_key=?`,
  )
  for (const row of rows) {
    if (!byId.get(row.message_id) && !byIdempotency.get(row.origin, row.idempotency_key)) {
      throw new Error(`target validation failed: source message ${row.message_id} is not present`)
    }
  }
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv)
  if (args.help || !args.source || !args.dataDir) {
    console.error(USAGE)
    return 2
  }

  let DatabaseSync
  try {
    DatabaseSync = requireSQLite()
  } catch (error) {
    console.error(`migrate-v2: ${error.message}`)
    return 2
  }
  if (!existsSync(args.source)) {
    console.error(`source database not found: ${args.source}`)
    return 2
  }

  const targetPath = join(args.dataDir, 'relay-v2.db')
  if (resolve(args.source) === resolve(targetPath)) {
    console.error('source and target database must be different files')
    return 2
  }
  mkdirSync(args.dataDir, { recursive: true })

  const src = new DatabaseSync(args.source, { readOnly: true })
  let source
  try {
    source = readSource(src)
  } finally {
    src.close()
  }
  const rows = source.rows.map((row) => mapRow(row, source.columns))

  const backupPath = backupExistingTarget(targetPath, DatabaseSync)
  ensureTargetSchema(args.dataDir)

  const target = new DatabaseSync(targetPath)
  let result
  try {
    const targetColumns = inspectTarget(target)
    result = insertRows(target, rows, targetColumns)
    validateRows(target, rows)
    target.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  } finally {
    target.close()
  }

  const backupMessage = backupPath ? `; backup=${backupPath}` : '; backup=none (new target)'
  console.log(
    `migrated ${result.imported} message(s) from ${args.source} -> ${targetPath} `
    + `(${result.skipped} duplicate idempotency row(s) skipped${backupMessage})`,
  )
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then((code) => { process.exitCode = code }).catch((error) => {
    console.error(`migrate-v2: ${error.message}`)
    process.exitCode = 1
  })
}
