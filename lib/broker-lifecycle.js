/**
 * Managed broker lifecycle: validate health and ownership before spawning the
 * bundled broker, then stop only the child this plugin started (no orphan
 * process, no OS-level service).
 *
 * Extracted from lib/index.js (2026-08-29 stabilization split).
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pidAlive } from './lease.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const PID_OWNER = 'dsh-agent-relay'
const DEFAULT_STARTUP_TIMEOUT_MS = 15_000
const DEFAULT_PORT_PROBE_TIMEOUT_MS = 300
let recordSequence = 0

function defaultCommandLine(pid) {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ')
  } catch {
    return ''
  }
}

export function createBrokerLifecycle({
  cfg,
  diag = () => {},
  getClient,
  spawnProcess = spawn,
  isPidAlive = pidAlive,
  isProcessAlive = pidAlive,
  readCommandLine = defaultCommandLine,
  isPortOccupied = defaultPortOccupied,
  sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms)),
}) {
  let managedBroker = null // spawned child process (only when the plugin started it)
  let managedRecord = null
  let ensurePromise = null
  let disposed = false
  let startLock = null
  const pidPath = cfg.brokerPidPath || join(dirname(cfg.brokerConfigPath), 'broker.pid')
  const lockPath = cfg.brokerLockPath || `${pidPath}.lock`
  const configPath = resolve(String(cfg.brokerConfigPath || ''))
  const endpoint = String(cfg.endpoint || '')
  const startupTimeoutMs = Number.isFinite(Number(cfg.brokerStartupTimeoutMs))
    ? Math.max(1, Number(cfg.brokerStartupTimeoutMs))
    : DEFAULT_STARTUP_TIMEOUT_MS
  const healthProbeTimeoutMs = Math.min(startupTimeoutMs, 1000)
  const portProbeTimeoutMs = Number.isFinite(Number(cfg.brokerPortProbeTimeoutMs))
    ? Math.max(1, Number(cfg.brokerPortProbeTimeoutMs))
    : DEFAULT_PORT_PROBE_TIMEOUT_MS

  function brokerIndexPath() {
    return join(HERE, '..', 'broker', 'src', 'index.js')
  }

  function readJsonFile(path) {
    try {
      const value = JSON.parse(readFileSync(path, 'utf8'))
      return value && typeof value === 'object' && !Array.isArray(value)
        ? { state: 'record', value }
        : { state: 'invalid' }
    } catch (error) {
      return error?.code === 'ENOENT' ? { state: 'free' } : { state: 'invalid' }
    }
  }

  function readPidRecord() {
    const result = readJsonFile(pidPath)
    return result.state === 'record' ? result.value : null
  }

  function readLockRecord() {
    const result = readJsonFile(lockPath)
    return result.state === 'record' ? result.value : null
  }

  function validPid(value) {
    const pid = Number(value)
    return Number.isInteger(pid) && pid > 0 ? pid : null
  }

  function pidIsAlive(pid, checker = isPidAlive) {
    const value = validPid(pid)
    if (!value) return false
    try { return checker(value) === true } catch { return null }
  }

  function ownsPidRecord(record) {
    return record?.owner === PID_OWNER
      && validPid(record.pid) !== null
      && resolve(String(record.configPath || '')) === configPath
      && String(record.endpoint || '') === endpoint
  }

  function samePidRecord(expected, current) {
    if (!ownsPidRecord(current) || validPid(current.pid) !== validPid(expected?.pid)) return false
    if (expected?.token || current?.token) return expected?.token === current?.token
    return true
  }

  function removeOwnedPid(record) {
    if (!ownsPidRecord(record)) return false
    const current = readPidRecord()
    if (!current || !samePidRecord(record, current)) return false
    try {
      unlinkSync(pidPath)
      return true
    } catch (error) {
      if (error?.code !== 'ENOENT') diag('managed broker PID cleanup failed')
      return false
    }
  }

  function makePidRecord(child) {
    const pid = validPid(child?.pid)
    if (!pid) return null
    return {
      owner: PID_OWNER,
      pid,
      configPath,
      endpoint,
      startedAt: Date.now(),
      token: `${process.pid}-${Date.now()}-${++recordSequence}`,
    }
  }

  function writePidRecord(record) {
    if (!record) return null
    try {
      mkdirSync(dirname(pidPath), { recursive: true })
      writeFileSync(pidPath, JSON.stringify(record), { encoding: 'utf8', flag: 'wx' })
      return record
    } catch (error) {
      if (error?.code === 'EEXIST') diag('managed broker PID file is occupied; refusing to replace it')
      else diag('managed broker PID write failed')
      return null
    }
  }

  function inspectPid() {
    const result = readJsonFile(pidPath)
    if (result.state === 'free') return { state: 'free' }
    if (result.state !== 'record') {
      diag('broker PID file is invalid; refusing to replace it')
      return { state: 'blocked' }
    }
    const record = result.value
    const alive = pidIsAlive(record.pid)
    if (alive === null) {
      diag('broker PID liveness probe failed; refusing to replace it')
      return { state: 'blocked' }
    }
    if (!ownsPidRecord(record)) return alive ? { state: 'blocked' } : { state: 'foreign-stale' }
    if (!alive) {
      return removeOwnedPid(record) ? { state: 'free' } : { state: 'blocked' }
    }
    let commandLine = ''
    try { commandLine = readCommandLine(validPid(record.pid)) || '' } catch {}
    if (typeof commandLine !== 'string') commandLine = String(commandLine)
    if (commandLine && (!commandLine.includes(brokerIndexPath()) || !commandLine.includes(configPath))) {
      return removeOwnedPid(record) ? { state: 'free' } : { state: 'blocked' }
    }
    return { state: 'active', record }
  }

  function readStartLock() {
    const result = readJsonFile(lockPath)
    return result.state === 'record' ? result.value : null
  }

  function sameStartLock(expected, current) {
    return current?.owner === PID_OWNER
      && current?.token === expected?.token
      && resolve(String(current.configPath || '')) === configPath
      && String(current.endpoint || '') === endpoint
  }

  function releaseStartLock(record = startLock) {
    if (!record) return false
    const current = readStartLock()
    if (!sameStartLock(record, current)) {
      if (startLock === record) startLock = null
      return false
    }
    try {
      unlinkSync(lockPath)
      if (startLock === record) startLock = null
      return true
    } catch (error) {
      if (error?.code !== 'ENOENT') diag('managed broker startup lock cleanup failed')
      if (startLock === record) startLock = null
      return false
    }
  }

  function acquireStartLock() {
    const record = {
      owner: PID_OWNER,
      pid: process.pid,
      configPath,
      endpoint,
      token: `${process.pid}-${Date.now()}-${++recordSequence}`,
    }
    try {
      mkdirSync(dirname(lockPath), { recursive: true })
      writeFileSync(lockPath, JSON.stringify(record), { encoding: 'utf8', flag: 'wx' })
      startLock = record
      return record
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        diag('managed broker startup lock failed')
        return null
      }
      const existing = readStartLock()
      const alive = existing && validPid(existing.pid) !== null
        ? pidIsAlive(existing.pid, isProcessAlive)
        : null
      if (alive === false) {
        if (sameStartLock(existing, existing)) {
          try { unlinkSync(lockPath) } catch {}
          return acquireStartLock()
        }
      }
      if (alive === null && existing) diag('managed broker startup lock liveness probe failed; skipping duplicate start')
      diag('managed broker startup already in progress; skipping duplicate start')
      return null
    }
  }

  async function waitForHealth(client, child = null) {
    const deadline = Date.now() + startupTimeoutMs
    while (Date.now() < deadline) {
      if (disposed || (child && managedBroker !== child)) return false
      const health = await probeHealth(client, Math.min(healthProbeTimeoutMs, Math.max(1, deadline - Date.now())))
      if (isRelayHealth(health)) return true
      await sleep(500)
    }
    return false
  }

  /** Spawn the bundled broker process (only called when it is not reachable). */
  function spawnBroker() {
    if (disposed) return null
    try {
      if (!existsSync(brokerIndexPath())) {
        diag('broker not bundled (no broker/src/index.js) — skipping manage-broker')
        return null
      }
      if (!existsSync(cfg.brokerConfigPath)) {
        diag('broker config not found: ' + cfg.brokerConfigPath + ' — skipping manage-broker')
        return null
      }
      const child = spawnProcess(process.execPath, [brokerIndexPath(), '--config', cfg.brokerConfigPath], {
        stdio: 'ignore',
        windowsHide: true,
      })
      managedBroker = child
      const record = makePidRecord(child)
      if (!record) {
        managedBroker = null
        try { child.kill() } catch {}
        diag('managed broker returned an invalid PID')
        return null
      }
      child.on('exit', (code) => {
        if (managedBroker === child) managedBroker = null
        if (managedRecord === record) managedRecord = null
        removeOwnedPid(record)
        diag('managed broker exited (' + code + ')')
      })
      child.on('error', () => {
        if (managedBroker === child) managedBroker = null
        if (managedRecord === record) managedRecord = null
        removeOwnedPid(record)
        diag('managed broker failed to start')
      })
      if (child.exitCode !== null || child.signalCode) return null
      if (!writePidRecord(record)) {
        if (managedBroker === child) managedBroker = null
        try { child.kill() } catch {}
        return null
      }
      managedRecord = record
      diag('spawned managed broker: ' + brokerIndexPath() + ' --config ' + cfg.brokerConfigPath)
      return { child, record }
    } catch (e) {
      diag('spawnBroker failed: ' + e.message)
      return null
    }
  }

  /** Ensure the broker is reachable; spawn it (managed) when it is not. */
  async function ensureBrokerOnce() {
    if (disposed) return
    const client = getClient()
    if (!client || !cfg.manageBroker) return
    if (await hasRelayHealth(client, healthProbeTimeoutMs)) {
      inspectPid()
      return
    }
    if (disposed) return

    const existing = inspectPid()
    if (existing.state === 'blocked' || existing.state === 'foreign-stale') {
      diag('broker PID file is not owned by this plugin; refusing to replace it')
      return
    }
    if (existing.state === 'active') {
      if (await waitForHealth(client)) diag('managed broker became reachable')
      else diag('managed broker did not become reachable within ' + Math.ceil(startupTimeoutMs / 1000) + 's — inbox worker will retry')
      return
    }

    if (await portIsOccupied()) {
      diag('broker endpoint port is occupied; refusing to spawn')
      return
    }
    if (disposed) return

    const lock = acquireStartLock()
    if (!lock) return
    try {
      if (disposed) return
      if (await hasRelayHealth(client, healthProbeTimeoutMs)) return
      const lockedExisting = inspectPid()
      if (lockedExisting.state === 'blocked' || lockedExisting.state === 'foreign-stale') return
      if (lockedExisting.state === 'active') {
        if (await waitForHealth(client)) diag('managed broker became reachable')
        return
      }
      if (await portIsOccupied()) {
        diag('broker endpoint port is occupied; refusing to spawn')
        return
      }
      const started = spawnBroker()
      if (!started) return
      if (await waitForHealth(client, started.child)) diag('managed broker became reachable')
      else if (managedBroker === started.child) diag('managed broker did not become reachable within ' + Math.ceil(startupTimeoutMs / 1000) + 's — inbox worker will retry')
    } finally {
      releaseStartLock(lock)
    }
  }

  async function portIsOccupied() {
    try { return await isPortOccupied(endpoint, portProbeTimeoutMs) }
    catch {
      diag('broker endpoint port probe failed; refusing to spawn')
      return true
    }
  }

  async function ensureBroker() {
    if (disposed) return
    if (!ensurePromise) ensurePromise = ensureBrokerOnce().finally(() => { ensurePromise = null })
    return ensurePromise
  }

  function dispose() {
    disposed = true
    releaseStartLock()
    if (managedBroker) {
      const child = managedBroker
      const record = managedRecord
      try { child.kill() } catch { /* ignore */ }
      removeOwnedPid(record)
      managedBroker = null
      managedRecord = null
    }
  }

  return { ensureBroker, dispose }
}

function isRelayHealth(health) {
  return health?.ok !== false
    && Number(health?.protocol_version) >= 2
    && health?.storage === 'sqlite'
}

/** Resolve one health request without allowing a hung client to block startup. */
async function probeHealth(client, timeoutMs) {
  return new Promise((resolveHealth) => {
    let settled = false
    const timer = setTimeout(() => {
      settled = true
      resolveHealth(null)
    }, timeoutMs)
    Promise.resolve()
      .then(() => client.health())
      .then((health) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolveHealth(health)
      }, () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolveHealth(null)
      })
  })
}

async function hasRelayHealth(client, timeoutMs) {
  return isRelayHealth(await probeHealth(client, timeoutMs))
}

function defaultPortOccupied(endpoint, timeoutMs = DEFAULT_PORT_PROBE_TIMEOUT_MS) {
  let target
  try {
    target = new URL(endpoint)
  } catch {
    return Promise.resolve(false)
  }
  if (!['http:', 'https:'].includes(target.protocol)) return Promise.resolve(false)
  const host = target.hostname.replace(/^\[|\]$/g, '')
  const port = Number(target.port) || (target.protocol === 'https:' ? 443 : 80)
  return new Promise((resolveOccupied) => {
    let settled = false
    const socket = createConnection({ host, port })
    const finish = (occupied) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolveOccupied(occupied)
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}
