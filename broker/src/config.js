/**
 * Minimal YAML-subset configuration loader.
 *
 * Supports the subset used by this project's config files: nested mappings,
 * `key: value` scalars, inline arrays, `#` comments and quoted strings.
 * Unsupported YAML syntax is rejected instead of being silently reinterpreted.
 */
import { readFileSync, existsSync } from 'node:fs'

export const MAX_LEASE_SECONDS = 86_400

function stripComment(line) {
  let quote = null
  for (let index = 0; index < line.length; index++) {
    const char = line[index]
    if (quote) {
      if (quote === '"' && char === '\\') index++
      else if (quote === "'" && char === "'" && line[index + 1] === "'") index++
      else if (char === quote) quote = null
    } else if (char === '#') {
      return line.slice(0, index)
    } else if (char === '"' || char === "'") {
      if (index === 0 || /[\s:=,\[]/.test(line[index - 1])) quote = char
    }
  }
  return line
}

/**
 * @param {string} path - path to a YAML-subset file.
 * @returns {Record<string, unknown>} parsed configuration.
 */
export function loadConfig(path) {
  if (!existsSync(path)) throw new Error(`config file not found: ${path}`)
  const lines = readFileSync(path, 'utf8').split(/\r?\n/)
  const root = {}
  const stack = [{ indent: -1, value: root }]
  for (let i = 0; i < lines.length; i++) {
    const line = stripComment(lines[i]).trimEnd()
    if (!line) continue
    const indent = line.length - line.trimStart().length
    const m = /^([A-Za-z0-9_.-]+):\s*(.*)$/.exec(line.trim())
    if (!m) throw new Error(`config parse error at line ${i + 1}: expected "key: value"`)
    while (stack.length > 1 && indent <= stack.at(-1).indent) stack.pop()
    if (indent > 0 && stack.length === 1) {
      throw new Error(`config parse error at line ${i + 1}: nested key without section`)
    }
    const parent = stack.at(-1).value
    const [, key, rawValue] = m
    if (rawValue.trim() === '') {
      const child = {}
      parent[key] = child
      stack.push({ indent, value: child })
    } else {
      parent[key] = parseScalar(key, rawValue)
    }
  }
  return root
}

function parseScalar(key, raw) {
  const value = raw.trim()
  if (key === 'wake_argv' || (value.startsWith('[') && value.endsWith(']'))) {
    try {
      const parsed = JSON.parse(value)
      if (key === 'wake_argv' || parsed.every((item) => typeof item === 'string')) return parsed
    } catch {
      if (key === 'wake_argv') throw new Error('invalid wake_argv: expected an inline JSON array of strings')
    }
    const inner = value.slice(1, -1).trim()
    return inner.split(',').map((item) => item.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)
  }
  if (value === 'true') return true
  if (value === 'false') return false
  if (/^-?\d+$/.test(value)) return Number(value)
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    return value.slice(1, -1)
  }
  return value
}

/**
 * Normalize loaded config, apply defaults, and validate supported fields.
 */
export function normalizeConfig(loaded, options = {}) {
  const b = loaded.broker ?? {}
  const s = loaded.security ?? {}
  const onWarning = typeof options?.onWarning === 'function' ? options.onWarning : console.warn
  const secret = String(b.secret ?? '')
  if (!secret || secret === 'CHANGE_ME_RUN_SETUP_INIT') {
    throw new Error('broker.secret is not set — run "node setup/setup.js init" to generate a config.yaml')
  }
  if (s.admin_agents !== undefined && !Array.isArray(s.admin_agents)) {
    throw new Error('invalid security.admin_agents: expected an inline array')
  }
  const { healthzDetail = 'local' } = b
  if (!['local', 'full', 'minimal'].includes(healthzDetail)) {
    throw new Error('invalid broker.healthzDetail: expected local, full or minimal')
  }
  const config = {
    host: String(b.host ?? '127.0.0.1'),
    port: Number(b.port ?? 19121),
    healthzDetail,
    secret,
    messageTtlDays: Number(b.messageTtlDays ?? 7),
    persist: booleanConfig(b.persist, true, 'broker.persist'),
    // Only sqlite is supported. Keep the storage key so older configs continue
    // to load, but reject other values instead of silently choosing a fallback.
    storage: String(b.storage ?? 'sqlite').toLowerCase(),
    dataDir: String(b.dataDir ?? './data'),
    leaseSeconds: Number(b.leaseSeconds ?? 600),
    requireLeaseToken: booleanConfig(b.requireLeaseToken, false, 'broker.requireLeaseToken'),
    maxAttempts: Number(b.maxAttempts ?? 3),
    notifyFailedToSender: booleanConfig(b.notifyFailedToSender, true, 'broker.notifyFailedToSender'),
    adminAgents: new Set((s.admin_agents ?? []).map((item) => String(item).trim().toLowerCase()).filter(Boolean)),
    agents: normalizeAgents(loaded.agents, secret, onWarning),
  }
  if (b.tls !== undefined) {
    throw new Error('broker.tls is not supported — terminate TLS at a trusted reverse proxy')
  }
  if (!Number.isInteger(config.port) || config.port <= 0 || config.port > 65535) {
    throw new Error(`invalid broker.port: ${config.port}`)
  }
  validateInteger(config.messageTtlDays, 0, 'broker.messageTtlDays')
  validateInteger(config.leaseSeconds, 15, 'broker.leaseSeconds', MAX_LEASE_SECONDS)
  validateInteger(config.maxAttempts, 1, 'broker.maxAttempts')
  // Legacy `broker.rateLimit*` and `security.lock*` keys remain non-fatal so
  // existing config files continue to load without implying those controls run.
  if (config.storage !== 'sqlite') {
    throw new Error(`invalid broker.storage: ${config.storage} — only sqlite is supported since 0.7.0 (the jsonl fallback was removed)`)
  }
  return config
}

function booleanConfig(value, fallback, name) {
  if (value === undefined) return fallback
  if (typeof value === 'boolean') return value
  throw new Error(`invalid ${name}: expected true or false`)
}

function validateInteger(value, minimum, name, maximum = Number.MAX_SAFE_INTEGER) {
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`invalid ${name}: expected an integer between ${minimum} and ${maximum}`)
  }
}

function normalizeWakeArgv(value, name) {
  if (value === undefined) return null
  const argv = Array.isArray(value) ? [...value] : []
  if (!argv.length || argv.some((arg) => typeof arg !== 'string' || arg.includes('\0')) || !argv[0].trim()) {
    throw new Error(`invalid agents.${name}.wake_argv: expected a JSON array of NUL-free strings starting with an executable`)
  }
  return argv
}

function isSimpleWakeCommand(command) {
  let quote = null
  for (let index = 0; index < command.length; index++) {
    const char = command[index]
    if (char === '\\' && quote !== "'") {
      index++
      if (index === command.length) return false
    } else if (quote) {
      if (quote === '"' && (char === '$' || char === '`')) return false
      if (char === quote) quote = null
    } else if (char === '"' || char === "'") {
      quote = char
    } else if (/[;&|<>`$()]/.test(char)) {
      return false
    }
  }
  return quote === null
}

function normalizeWakeCommand(value, name) {
  if (value === undefined || value === null) return null
  const field = `invalid agents.${name}.wake_command`
  const migration = 'migrate to wake_argv (inline JSON array)'
  if (typeof value !== 'string') throw new Error(`${field}: expected a string; ${migration}`)
  const command = value.trim()
  if (!command) throw new Error(`${field}: must not be empty; ${migration}`)
  if (command.length > 2000) throw new Error(`${field}: too long; ${migration}`)
  if (/[\0\r\n]/.test(value) || !isSimpleWakeCommand(command)) {
    throw new Error(`${field}: unsupported shell syntax or invalid quoting; ${migration}`)
  }
  return command
}

/**
 * Per-agent signing keys (v3 protocol). Each agent has a keyring:
 * `{ keyId: { secret, notAfter } }`. The default ring maps the id `legacy` to
 * the agent's single secret (or the shared broker secret), which is exactly
 * what v2 clients sign with — so one config serves both protocol generations.
 */
function normalizeAgents(loaded, sharedSecret, onWarning) {
  const out = new Map()
  const ownAuth = new Map() // name -> carries its own signing credential
  let sawMixedCase = false
  for (const [rawName, cfg] of Object.entries(loaded ?? {})) {
    const name = rawName.trim().toLowerCase()
    if (out.has(name)) throw new Error('invalid agents: duplicate agent name (names are case-insensitive)')
    if (rawName !== rawName.toLowerCase()) sawMixedCase = true
    const targets = cfg?.allowed_targets
    if (targets !== undefined && targets !== null && !Array.isArray(targets)) {
      throw new Error(`invalid agents.${name}.allowed_targets: expected an inline array`)
    }
    const read = cfg?.allowed_read_targets
    const cont = cfg?.allowed_continue_targets
    const write = cfg?.allowed_write_targets
    for (const [field, value] of [['allowed_read_targets', read], ['allowed_continue_targets', cont], ['allowed_write_targets', write]]) {
      if (value !== undefined && value !== null && !Array.isArray(value)) {
        throw new Error(`invalid agents.${name}.${field}: expected an inline array`)
      }
    }
    const secret = cfg?.secret === undefined ? null : String(cfg.secret)
    if (secret !== null && !secret) throw new Error(`invalid agents.${name}.secret: must not be empty`)
    let keys = null
    let hasOwnKeys = false
    if (cfg?.keys !== undefined && cfg?.keys !== null) {
      hasOwnKeys = true
      if (typeof cfg.keys !== 'object' || Array.isArray(cfg.keys)) {
        throw new Error(`invalid agents.${name}.keys: expected a mapping of key id to {secret, not_after?}`)
      }
      keys = {}
      for (const [keyId, keyCfg] of Object.entries(cfg.keys)) {
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(keyId)) throw new Error(`invalid agents.${name}.keys.${keyId}.key_id`)
        const keySecret = String(keyCfg?.secret ?? '')
        if (!keySecret) throw new Error(`invalid agents.${name}.keys.${keyId}.secret: must not be empty`)
        let notAfter = null
        if (keyCfg?.not_after !== undefined && keyCfg?.not_after !== null) {
          notAfter = Number(keyCfg.not_after)
          if (!Number.isFinite(notAfter) || notAfter <= 0) throw new Error(`invalid agents.${name}.keys.${keyId}.not_after: must be a unix timestamp`)
        }
        keys[keyId] = { secret: keySecret, notAfter }
      }
      if (!Object.keys(keys).length) throw new Error(`invalid agents.${name}.keys: must not be empty`)
    }
    // Normalize targeted-wake settings while retaining the legacy command field
    // so existing configurations remain loadable during the argv migration.
    const wakeArgv = normalizeWakeArgv(cfg?.wake_argv, name)
    const wakeCommand = normalizeWakeCommand(cfg?.wake_command, name)
    // Normalize target names to lowercase because the wire routes normalize
    // agent and target names before ACL checks.
    const lowerList = (items) => (Array.isArray(items) ? items.map((item) => String(item).trim().toLowerCase()) : null)
    const legacy = lowerList(targets)
    out.set(name, {
      secret,
      keys: keys ?? { legacy: { secret: secret ?? sharedSecret, notAfter: null } },
      allowedTargets: legacy,
      allowedReadTargets: Array.isArray(read) ? lowerList(read) : legacy,
      allowedContinueTargets: Array.isArray(cont) ? lowerList(cont) : legacy,
      allowedWriteTargets: Array.isArray(write) ? lowerList(write) : [],
      wakeArgv,
      wakeCommand,
    })
    ownAuth.set(name, secret !== null || hasOwnKeys)
  }
  const isolated = [...ownAuth.values()].some(Boolean)
  if (isolated && [...ownAuth.values()].some((has) => !has)) {
    throw new Error('invalid agents: per-agent authentication requires a secret for every configured agent')
  }
  if (sawMixedCase) onWarning('[relay-broker] mixed-case agent names are normalized to lowercase; migrate agent keys to lowercase')
  return Object.fromEntries(out)
}
