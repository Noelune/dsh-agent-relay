/**
 * Shared parsers for the member-secret tooling (sync-secrets, add-member).
 * Understands the self-use broker YAML layout: top-level sections, two-space
 * agent entries under `agents:`, four-space properties with flow-style
 * `[a, b]` lists. Deliberately text-level: edits preserve formatting and
 * comments, and secret values never pass through a full YAML rewrite.
 */

import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'

const TRANSACTION_VERSION = 1

function removeIfExists(path) {
  try {
    unlinkSync(path)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
}

function syncFile(path) {
  // Windows FlushFileBuffers requires write access even when no bytes change.
  const fd = openSync(path, process.platform === 'win32' ? 'r+' : 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

function writeRestricted(path, text, mode = 0o600) {
  writeFileSync(path, text, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
  chmodSync(path, mode)
  syncFile(path)
}

function writeMarker(path, record) {
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    writeRestricted(temporary, `${JSON.stringify(record)}\n`)
    renameSync(temporary, path)
  } catch (error) {
    removeIfExists(temporary)
    throw error
  }
}

function transactionError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

function normalizeEntries(files, transactionId) {
  if (!Array.isArray(files) || files.length === 0) {
    throw transactionError('SECRET_TRANSACTION_INVALID', 'secret transaction has no files')
  }
  const seen = new Set()
  return files.map((file, index) => {
    if (!file || typeof file.path !== 'string' || typeof file.content !== 'string') {
      throw transactionError('SECRET_TRANSACTION_INVALID', 'secret transaction file is invalid')
    }
    const target = resolve(file.path)
    if (seen.has(target)) throw transactionError('SECRET_TRANSACTION_INVALID', 'secret transaction has duplicate files')
    seen.add(target)
    const stat = statSync(target)
    if (!stat.isFile()) throw transactionError('SECRET_TRANSACTION_INVALID', 'secret transaction target is not a file')
    const backup = resolve(file.backupPath || `${target}.bak-secret-${transactionId}-${index}`)
    const temporary = `${target}.tmp-secret-${transactionId}-${index}`
    if (seen.has(backup) || seen.has(temporary)) throw transactionError('SECRET_TRANSACTION_INVALID', 'secret transaction paths overlap')
    seen.add(backup)
    seen.add(temporary)
    return {
      target,
      temporary,
      backup,
      existed: true,
      mode: stat.mode & 0o7777,
      content: file.content,
      validate: typeof file.validate === 'function' ? file.validate : null,
    }
  })
}

function markerEntries(entries) {
  return entries.map(({ target, temporary, backup, existed, mode }) => ({
    target, temporary, backup, existed, mode,
  }))
}

function readTransactionMarker(markerPath) {
  let record
  try {
    record = JSON.parse(readFileSync(markerPath, 'utf8'))
  } catch {
    throw transactionError('SECRET_TRANSACTION_RECOVERY_FAILED', 'secret transaction marker is invalid')
  }
  if (record?.version !== TRANSACTION_VERSION || !Array.isArray(record.entries)) {
    throw transactionError('SECRET_TRANSACTION_RECOVERY_FAILED', 'secret transaction marker is invalid')
  }
  return record
}

function copyRestored(source, target, mode) {
  copyFileSync(source, target)
  chmodSync(target, mode)
}

function restoreEntries(entries, { tolerateMissingBackup = false } = {}) {
  for (const entry of entries) {
    if (entry.existed) {
      if (!existsSync(entry.backup)) {
        if (tolerateMissingBackup && existsSync(entry.target)) {
          removeIfExists(entry.temporary)
          continue
        }
        throw transactionError('SECRET_TRANSACTION_RECOVERY_FAILED', 'secret transaction backup is missing')
      }
      copyRestored(entry.backup, entry.target, entry.mode)
    } else {
      removeIfExists(entry.target)
    }
    removeIfExists(entry.temporary)
  }
}

function cleanupEntries(entries) {
  for (const entry of entries) removeIfExists(entry.temporary)
}

export function transactionMarkerPath(primaryPath) {
  return resolve(`${primaryPath}.secret-transaction.json`)
}

export function recoverSecretFiles({ markerPath }) {
  const marker = resolve(markerPath)
  if (!existsSync(marker)) return false
  const record = readTransactionMarker(marker)
  const entries = record.entries
  try {
    if (record.state === 'committed') cleanupEntries(entries)
    else restoreEntries(entries)
    removeIfExists(marker)
    return true
  } catch {
    throw transactionError('SECRET_TRANSACTION_RECOVERY_FAILED', 'secret transaction recovery failed')
  }
}

export function preserveTextFormat(original, lines) {
  const eol = original.includes('\r\n') ? '\r\n' : '\n'
  return lines.join(eol)
}

export function appendTextLine(original, line) {
  const eol = original.includes('\r\n') ? '\r\n' : '\n'
  if (original === '') return `${line}${eol}`
  return `${original}${original.endsWith(eol) ? '' : eol}${line}${eol}`
}

export function commitSecretFiles({ files, markerPath, hooks = {} }) {
  const transactionId = randomUUID()
  const entries = normalizeEntries(files, transactionId)
  const marker = resolve(markerPath || transactionMarkerPath(entries[0].target))
  if (entries.some((entry) => [entry.target, entry.temporary, entry.backup].includes(marker))) {
    throw transactionError('SECRET_TRANSACTION_INVALID', 'secret transaction marker overlaps a file')
  }
  const markerRecord = {
    version: TRANSACTION_VERSION,
    state: 'prepared',
    entries: markerEntries(entries),
  }
  let markerCreated = false
  let committed = false
  try {
    writeMarker(marker, markerRecord)
    markerCreated = true
    entries.forEach((entry, index) => {
      hooks.beforeBackup?.({ index, target: entry.target, backup: entry.backup })
      if (existsSync(entry.backup)) throw transactionError('SECRET_TRANSACTION_FAILED', 'secret transaction backup exists')
      copyFileSync(entry.target, entry.backup)
      chmodSync(entry.backup, entry.mode)
      syncFile(entry.backup)
      hooks.beforeWrite?.({ index, target: entry.target, temporary: entry.temporary })
      writeRestricted(entry.temporary, entry.content)
    })

    for (const [index, entry] of entries.entries()) {
      hooks.beforeVerify?.({ index, phase: 'staged', target: entry.target })
      const staged = readFileSync(entry.temporary, 'utf8')
      if (entry.validate && !entry.validate(staged)) throw transactionError('SECRET_TRANSACTION_FAILED', 'secret transaction verification failed')
    }

    for (const [index, entry] of entries.entries()) {
      hooks.beforeRename?.({ index, target: entry.target, temporary: entry.temporary })
      try {
        renameSync(entry.temporary, entry.target)
      } catch (error) {
        if (!['EEXIST', 'EPERM', 'ENOTEMPTY'].includes(error?.code)) throw error
        removeIfExists(entry.target)
        renameSync(entry.temporary, entry.target)
      }
      chmodSync(entry.target, entry.mode)
      hooks.afterRename?.({ index, target: entry.target })
    }

    for (const [index, entry] of entries.entries()) {
      hooks.beforeVerify?.({ index, phase: 'committed', target: entry.target })
      const committedText = readFileSync(entry.target, 'utf8')
      if (entry.validate && !entry.validate(committedText)) throw transactionError('SECRET_TRANSACTION_FAILED', 'secret transaction verification failed')
    }

    writeMarker(marker, { ...markerRecord, state: 'committed' })
    committed = true
    cleanupEntries(entries)
    removeIfExists(marker)
    return { backupPaths: entries.map((entry) => entry.backup), markerPath: marker }
  } catch {
    if (committed) throw transactionError('SECRET_TRANSACTION_CLEANUP_PENDING', 'secret transaction cleanup pending')
    try {
      restoreEntries(entries, { tolerateMissingBackup: true })
      if (markerCreated) removeIfExists(marker)
    } catch {
      throw transactionError('SECRET_TRANSACTION_RECOVERY_FAILED', 'secret transaction recovery pending')
    }
    throw transactionError('SECRET_TRANSACTION_FAILED', 'secret transaction failed')
  }
}

function splitList(body) {
  const t = body.trim()
  return t ? t.split(',').map((s) => s.trim()).filter(Boolean) : []
}

/**
 * Parse the `agents:` section of the broker YAML.
 * Returns { lines, agents, sectionEnd } where `agents` maps name → record of
 * line indexes/prefixes (for in-place edits) and `sectionEnd` is the index at
 * which a new agent block should be inserted.
 */
export function parseYamlAgents(text) {
  const lines = text.split(/\r?\n/)
  const agents = new Map()
  let inAgents = false
  let current = null
  let sectionEnd = lines.length
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (/^agents:\s*$/.test(line)) {
      inAgents = true
      current = null
      sectionEnd = lines.length
      continue
    }
    if (!inAgents) continue
    if (/^[A-Za-z_][\w-]*:/.test(line)) {
      // next top-level section ends the agents block
      inAgents = false
      sectionEnd = i
      continue
    }
    const entry = line.match(/^  ([A-Za-z0-9_-]+):\s*$/)
    if (entry) {
      current = entry[1]
      agents.set(current, {
        secretLineIndex: -1, secretPrefix: '', secret: null,
        readLineIndex: -1, readPrefix: '', readTargets: [],
        writeLineIndex: -1, writePrefix: '', writeTargets: [],
      })
      sectionEnd = i + 1
      continue
    }
    if (!current) continue
    const rec = agents.get(current)
    const ms = line.match(/^(\s+secret:\s*)(\S.*?)\s*$/)
    if (ms) {
      rec.secretLineIndex = i; rec.secretPrefix = ms[1]; rec.secret = ms[2]
      sectionEnd = i + 1
      continue
    }
    const mr = line.match(/^(\s+allowed_read_targets:\s*)\[([^\]]*)\]\s*$/)
    if (mr) {
      rec.readLineIndex = i; rec.readPrefix = mr[1]; rec.readTargets = splitList(mr[2])
      sectionEnd = i + 1
      continue
    }
    const mw = line.match(/^(\s+allowed_write_targets:\s*)\[([^\]]*)\]\s*$/)
    if (mw) {
      rec.writeLineIndex = i; rec.writePrefix = mw[1]; rec.writeTargets = splitList(mw[2])
      sectionEnd = i + 1
      continue
    }
  }
  return { lines, agents, sectionEnd }
}

/** Parse AGENT_RELAY_<NAME>_SECRET entries from a dotenv file (name lowercased). */
export function parseEnvSecrets(text) {
  const out = new Map()
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*AGENT_RELAY_([A-Za-z0-9_]+)_SECRET\s*=\s*(.*?)\s*$/)
    if (!m) continue
    let value = m[2]
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    out.set(m[1].toLowerCase(), value)
  }
  return out
}

/** Env var name for a member (dashes become underscores, like `my-agent`). */
export function envVarName(agent) {
  return `AGENT_RELAY_${agent.toUpperCase().replace(/-/g, '_')}_SECRET`
}

/** Env map key for a member: exact name first, dash→underscore fallback. */
export function envKeyFor(name, envSecrets) {
  if (envSecrets.has(name)) return name
  const flat = name.replace(/-/g, '_')
  return envSecrets.has(flat) ? flat : name
}

/**
 * Compare YAML agent secrets against .env secrets.
 * Returns { ok, drift, onlyYaml, onlyEnv } — member names only, no values.
 */
export function compareSecrets(yamlAgents, envSecrets) {
  const names = [...new Set([...yamlAgents.keys(), ...envSecrets.keys()])].sort()
  const drift = []
  const onlyYaml = []
  const onlyEnv = []
  let ok = 0
  for (const name of names) {
    const inYaml = yamlAgents.get(name)
    const inEnv = envSecrets.get(envKeyFor(name, envSecrets))
    if (inYaml?.secret != null && inEnv !== undefined) {
      if (inYaml.secret === inEnv) ok++
      else drift.push(name)
    } else if (inYaml?.secret != null) {
      onlyYaml.push(name)
    } else if (inEnv !== undefined) {
      onlyEnv.push(name)
    }
  }
  return { ok, drift, onlyYaml, onlyEnv }
}
