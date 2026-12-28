import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, cpSync, writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createBrokerLifecycle } from '../lib/broker-lifecycle.js'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

function fakeChild(pid) {
  const child = new EventEmitter()
  child.pid = pid
  child.exitCode = null
  child.signalCode = null
  child.killed = false
  child.kill = () => { child.killed = true }
  return child
}

function lifecycleFixture({
  health,
  spawnProcess,
  endpoint = 'http://127.0.0.1:65534',
  isPidAlive = () => false,
  isProcessAlive = () => false,
  readCommandLine = () => '',
  isPortOccupied,
  brokerStartupTimeoutMs = 20,
}) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-manage-unit-'))
  const brokerConfigPath = join(dir, 'x1.yaml')
  const brokerPidPath = join(dir, 'x2.pid')
  writeFileSync(brokerConfigPath, 'x3', 'utf8')
  const logs = []
  const lifecycleOptions = {
    cfg: { manageBroker: true, endpoint, brokerConfigPath, brokerPidPath, brokerStartupTimeoutMs },
    diag: (message) => logs.push(message),
    getClient: () => ({ health }),
    spawnProcess,
    isPidAlive,
    isProcessAlive,
    readCommandLine,
    sleep: async () => {},
  }
  if (isPortOccupied) lifecycleOptions.isPortOccupied = isPortOccupied
  const lifecycle = createBrokerLifecycle(lifecycleOptions)
  return { dir, brokerConfigPath, brokerPidPath, endpoint, lifecycle, logs }
}

test('manage-broker replaces only its own stale PID record', async () => {
  const child = fakeChild(42)
  let spawned = 0
  const fixture = lifecycleFixture({
    health: async () => {
      if (!spawned) throw new Error('x5')
      return { ok: true, protocol_version: 3, storage: 'sqlite' }
    },
    spawnProcess: () => { spawned += 1; return child },
    isPidAlive: (pid) => pid === child.pid,
  })
  try {
    writeFileSync(fixture.brokerPidPath, JSON.stringify({
      owner: 'dsh-agent-relay', pid: 41, configPath: resolve(fixture.brokerConfigPath), endpoint: fixture.endpoint,
    }), 'utf8')
    await fixture.lifecycle.ensureBroker()
    assert.equal(spawned, 1)
    assert.equal(JSON.parse(readFileSync(fixture.brokerPidPath, 'utf8')).pid, child.pid)
    fixture.lifecycle.dispose()
    assert.equal(existsSync(fixture.brokerPidPath), false)
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test('manage-broker leaves an occupied port owner untouched', async () => {
  const server = createServer((_req, res) => { res.writeHead(503); res.end() })
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const address = server.address()
  const child = fakeChild(43)
  let spawned = 0
  const fixture = lifecycleFixture({
    endpoint: `http://127.0.0.1:${address.port}`,
    health: async () => { throw new Error('x6') },
    spawnProcess: () => {
      spawned += 1
      queueMicrotask(() => child.emit('error', new Error('x7')))
      return child
    },
  })
  try {
    await fixture.lifecycle.ensureBroker()
    assert.equal(spawned, 0)
    assert.equal(server.listening, true)
    assert.equal(child.killed, false)
    assert.equal(existsSync(fixture.brokerPidPath), false)
    const response = await fetch(fixture.endpoint)
    assert.equal(response.status, 503)
    assert.ok(fixture.logs.some((line) => line.includes('port is occupied')))
    assert.equal(address.address, '127.0.0.1')
  } finally {
    await new Promise((resolveClose) => server.close(resolveClose))
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test('manage-broker removes its PID after an abnormal child exit', async () => {
  const child = fakeChild(44)
  const fixture = lifecycleFixture({
    health: async () => { throw new Error('x8') },
    spawnProcess: () => {
      queueMicrotask(() => {
        child.exitCode = 1
        child.emit('exit', 1, null)
      })
      return child
    },
  })
  try {
    await fixture.lifecycle.ensureBroker()
    assert.equal(existsSync(fixture.brokerPidPath), false)
    assert.ok(fixture.logs.some((line) => line.includes('exited (1)')))
  } finally {
    fixture.lifecycle.dispose()
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test('manage-broker never removes or replaces a foreign live PID record', async () => {
  let spawned = 0
  const fixture = lifecycleFixture({
    health: async () => { throw new Error('x9') },
    spawnProcess: () => { spawned += 1; return fakeChild(45) },
    isPidAlive: (pid) => pid === 46,
  })
  try {
    writeFileSync(fixture.brokerPidPath, JSON.stringify({ owner: 'x1', pid: 46 }), 'utf8')
    await fixture.lifecycle.ensureBroker()
    assert.equal(spawned, 0)
    assert.equal(JSON.parse(readFileSync(fixture.brokerPidPath, 'utf8')).pid, 46)
  } finally {
    fixture.lifecycle.dispose()
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test('manage-broker keeps a live owned PID when command-line inspection fails', async () => {
  let spawned = 0
  const fixture = lifecycleFixture({
    health: async () => { throw new Error('x10') },
    spawnProcess: () => { spawned += 1; return fakeChild(46) },
    isPidAlive: (pid) => pid === 46,
    readCommandLine: () => { throw new Error('x11') },
    brokerStartupTimeoutMs: 1,
  })
  try {
    writeFileSync(fixture.brokerPidPath, JSON.stringify({
      owner: 'dsh-agent-relay', pid: 46, configPath: resolve(fixture.brokerConfigPath), endpoint: fixture.endpoint,
    }), 'utf8')
    await fixture.lifecycle.ensureBroker()
    assert.equal(spawned, 0)
    assert.equal(JSON.parse(readFileSync(fixture.brokerPidPath, 'utf8')).pid, 46)
  } finally {
    fixture.lifecycle.dispose()
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test('manage-broker keeps an owned PID when liveness inspection fails', async () => {
  let spawned = 0
  const fixture = lifecycleFixture({
    health: async () => { throw new Error('x1') },
    spawnProcess: () => { spawned += 1; return fakeChild(56) },
    isPidAlive: () => { throw new Error('x2') },
    isPortOccupied: async () => false,
  })
  const record = {
    owner: 'dsh-agent-relay',
    pid: 55,
    configPath: resolve(fixture.brokerConfigPath),
    endpoint: fixture.endpoint,
  }
  try {
    writeFileSync(fixture.brokerPidPath, JSON.stringify(record), 'utf8')
    await fixture.lifecycle.ensureBroker()
    assert.equal(spawned, 0)
    assert.deepEqual(JSON.parse(readFileSync(fixture.brokerPidPath, 'utf8')), record)
  } finally {
    fixture.lifecycle.dispose()
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test('manage-broker rejects a non-relay health response without spawning', async () => {
  const server = createServer((_req, res) => {
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ ok: true }))
  })
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const address = server.address()
  let spawned = 0
  const fixture = lifecycleFixture({
    endpoint: `http://127.0.0.1:${address.port}`,
    health: async () => ({ ok: true }),
    spawnProcess: () => { spawned += 1; return fakeChild(47) },
  })
  try {
    await fixture.lifecycle.ensureBroker()
    assert.equal(spawned, 0)
    assert.equal(existsSync(fixture.brokerPidPath), false)
    assert.ok(fixture.logs.some((line) => line.includes('port is occupied')))
  } finally {
    await new Promise((resolveClose) => server.close(resolveClose))
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test('manage-broker coalesces concurrent lifecycle instances through the PID lock', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-manage-concurrent-'))
  const brokerConfigPath = join(dir, 'x1.yaml')
  const brokerPidPath = join(dir, 'x2.pid')
  writeFileSync(brokerConfigPath, 'x3', 'utf8')
  const children = []
  let spawned = 0
  const spawnProcess = () => {
    spawned += 1
    const child = fakeChild(50 + spawned)
    children.push(child)
    return child
  }
  const makeLifecycle = () => createBrokerLifecycle({
    cfg: { manageBroker: true, endpoint: 'http://127.0.0.1:65534', brokerConfigPath, brokerPidPath, brokerStartupTimeoutMs: 5 },
    diag: () => {},
    getClient: () => ({ health: async () => { throw new Error('x8') } }),
    spawnProcess,
    isPidAlive: () => false,
    isProcessAlive: () => true,
    sleep: async () => {},
  })
  const first = makeLifecycle()
  const second = makeLifecycle()
  try {
    await Promise.all([first.ensureBroker(), second.ensureBroker()])
    assert.equal(spawned, 1)
    assert.equal(existsSync(brokerPidPath), true)
  } finally {
    first.dispose()
    second.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('manage-broker does not remove a replacement PID record with the same pid', async () => {
  const child = fakeChild(51)
  const fixture = lifecycleFixture({
    health: async () => { throw new Error('x9') },
    spawnProcess: () => child,
  })
  try {
    await fixture.lifecycle.ensureBroker()
    const replacement = {
      owner: 'dsh-agent-relay',
      pid: child.pid,
      configPath: resolve(fixture.brokerConfigPath),
      endpoint: 'http://127.0.0.1:65534',
      token: 'x1',
    }
    writeFileSync(fixture.brokerPidPath, JSON.stringify(replacement), 'utf8')
    child.emit('exit', 1, null)
    assert.deepEqual(JSON.parse(readFileSync(fixture.brokerPidPath, 'utf8')), replacement)
  } finally {
    fixture.lifecycle.dispose()
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test('manage-broker does not remove a replaced PID record during dispose', async () => {
  const child = fakeChild(54)
  let spawned = 0
  const fixture = lifecycleFixture({
    health: async () => { throw new Error('x1') },
    spawnProcess: () => { spawned += 1; return child },
    isPortOccupied: async () => false,
  })
  try {
    await fixture.lifecycle.ensureBroker()
    assert.equal(spawned, 1)
    assert.equal(existsSync(fixture.brokerPidPath), true)
    const replacement = {
      owner: 'dsh-agent-relay',
      pid: child.pid,
      configPath: resolve(fixture.brokerConfigPath),
      endpoint: fixture.endpoint,
      startedAt: Date.now() + 1,
    }
    writeFileSync(fixture.brokerPidPath, JSON.stringify(replacement), 'utf8')
    fixture.lifecycle.dispose()
    assert.deepEqual(JSON.parse(readFileSync(fixture.brokerPidPath, 'utf8')), replacement)
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test('manage-broker does not spawn after dispose wins the startup race', async () => {
  let releaseHealth
  const healthGate = new Promise((resolveHealth) => { releaseHealth = resolveHealth })
  let spawned = 0
  const fixture = lifecycleFixture({
    health: async () => healthGate,
    spawnProcess: () => { spawned += 1; return fakeChild(52) },
  })
  const pending = fixture.lifecycle.ensureBroker()
  fixture.lifecycle.dispose()
  releaseHealth({ ok: false })
  try {
    await pending
    assert.equal(spawned, 0)
    assert.equal(existsSync(fixture.brokerPidPath), false)
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test('manage-broker escapes a health probe that never settles', async () => {
  let spawned = 0
  const fixture = lifecycleFixture({
    health: () => new Promise(() => {}),
    spawnProcess: () => { spawned += 1; return fakeChild(53) },
    isPortOccupied: async () => false,
    brokerStartupTimeoutMs: 5,
  })
  try {
    const result = await Promise.race([
      fixture.lifecycle.ensureBroker().then(() => 'resolved'),
      new Promise((resolveResult) => setTimeout(() => resolveResult('timed out'), 100)),
    ])
    assert.equal(result, 'resolved')
    assert.equal(spawned, 1)
  } finally {
    fixture.lifecycle.dispose()
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test('plugin defaults use the shared endpoint and broker config path', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-index-config-'))
  const previousHome = process.env.HOME
  const previousUserProfile = process.env.USERPROFILE
  process.env.HOME = dir
  process.env.USERPROFILE = dir
  try {
    cpSync(join(repoRoot, 'lib'), join(dir, 'lib'), { recursive: true })
    const stubDir = join(dir, 'node_modules', '@deepseek-ai', 'dsh-tools')
    mkdirSync(stubDir, { recursive: true })
    writeFileSync(join(stubDir, 'index.js'), 'export function defineTool(d) { return d }\n')
    writeFileSync(join(stubDir, 'package.json'), JSON.stringify({ type: 'module', main: 'index.js' }))
    const { resolveConfig } = await import(pathToFileURL(join(dir, 'lib', 'index.js')).href)
    const defaults = resolveConfig({}, { env: {}, file: {} })
    assert.equal(defaults.endpoint, 'http://127.0.0.1:19121')
    assert.match(defaults.brokerConfigPath, /relay-broker[\\/]config-19121\.yaml$/)
    assert.match(defaults.brokerPidPath, /relay-broker[\\/]broker\.pid$/)
    const fromShared = resolveConfig({}, { env: {}, file: { endpoint: 'x1', agent: 'X2' } })
    assert.equal(fromShared.endpoint, 'x1')
    assert.equal(fromShared.agent, 'x2')
    const explicit = resolveConfig(
      { brokerConfigPath: 'x3', brokerPidPath: 'x4' },
      { env: { DSH_RELAY_BROKER_CONFIG: 'x5' }, file: { broker_config: 'x6' } },
    )
    assert.equal(explicit.brokerConfigPath, 'x3')
    assert.equal(explicit.brokerPidPath, 'x4')
    mkdirSync(join(dir, '.dsh', 'relay-broker'), { recursive: true })
    writeFileSync(join(dir, '.dsh', 'relay-broker', 'config.yaml'), 'x5', 'utf8')
    const legacy = resolveConfig({}, { env: {}, file: {} })
    assert.match(legacy.brokerConfigPath, /relay-broker[\\/]config\.yaml$/)
    assert.match(legacy.brokerPidPath, /relay-broker[\\/]broker\.pid$/)
    const customPort = resolveConfig({ endpoint: 'http://127.0.0.1:19122' }, { env: {}, file: {} })
    assert.match(customPort.brokerConfigPath, /relay-broker[\\/]config-19122\.yaml$/)

    mkdirSync(join(dir, '.dsh'), { recursive: true })
    const legacyConfig = {
      endpoint: 'x1',
      agent: 'X2',
      circle_members: ['X1', 'X2'],
      broker_config: join(dir, 'x1.yaml'),
      manage_broker: false,
      long_poll_seconds: '7',
    }
    writeFileSync(join(dir, '.dsh', 'agent-relay.json'), JSON.stringify(legacyConfig), 'utf8')
    const { loadFileConfig } = await import(pathToFileURL(join(dir, 'lib', 'relay-config.mjs')).href)
    const fromLegacyFixture = resolveConfig({}, { env: {}, file: loadFileConfig() })
    assert.equal(fromLegacyFixture.endpoint, 'x1')
    assert.equal(fromLegacyFixture.agent, 'x2')
    assert.deepEqual(fromLegacyFixture.circleMembers, ['x1', 'x2'])
    assert.equal(fromLegacyFixture.brokerConfigPath, legacyConfig.broker_config)
    assert.equal(fromLegacyFixture.manageBroker, false)
    assert.equal(fromLegacyFixture.longPollSeconds, 7)
  } finally {
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
    if (previousUserProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = previousUserProfile
    rmSync(dir, { recursive: true, force: true })
  }
})

function runHarness() {
  return new Promise((resolve) => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-manage-broker-'))
    try {
      cpSync(join(repoRoot, 'lib'), join(dir, 'lib'), { recursive: true })
      cpSync(join(repoRoot, 'broker'), join(dir, 'broker'), { recursive: true })
      const stubDir = join(dir, 'node_modules', '@deepseek-ai', 'dsh-tools')
      mkdirSync(stubDir, { recursive: true })
      writeFileSync(join(stubDir, 'index.js'), 'export function defineTool(d) { return d }\n')
      writeFileSync(join(stubDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-tools', version: '0.0.0-stub', type: 'module', main: 'index.js' }))
      cpSync(join(repoRoot, 'test-fixtures', 'manage-broker-run.mjs'), join(dir, 'run.mjs'))

      const child = spawn(process.execPath, ['run.mjs'], {
        cwd: dir,
        encoding: 'utf8',
        env: { PATH: process.env.PATH, HOME: dir, USERPROFILE: dir, SystemRoot: process.env.SystemRoot },
      })
      let stdout = ''
      let stderr = ''
      child.stdout.setEncoding('utf8').on('data', (c) => { stdout += c })
      child.stderr.setEncoding('utf8').on('data', (c) => { stderr += c })
      child.on('close', (status) => {
        rmSync(dir, { recursive: true, force: true })
        resolve({ status, stdout, stderr })
      })
      child.on('error', (err) => {
        rmSync(dir, { recursive: true, force: true })
        resolve({ status: -1, stdout, stderr: String(err.message) })
      })
    } catch (err) {
      resolve({ status: -1, stdout: '', stderr: String(err.message) })
    }
  })
}

test('plugin manage-broker spawns the bundled broker when it is unreachable', async () => {
  const result = await runHarness()
  assert.equal(result.status, 0, `harness failed (${result.status})\n${result.stdout}\n${result.stderr}`)
  assert.ok(result.stdout.includes('OK'), result.stdout)
}, { timeout: 60000 })
