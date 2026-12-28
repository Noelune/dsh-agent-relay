import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { execPath } from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { loadConfig, normalizeConfig } from '../broker/src/config.js'
import { startBroker } from './helpers/broker.mjs'
import { checkBroker } from '../setup/health-probe.mjs'
import { resolveSetupPaths, runBootstrap, runSelfcheck as runSetupSelfcheck, startBroker as setupStartBroker } from '../setup/setup.js'
import { runSelfcheck } from '../setup/selfcheck.js'
import { runDoctor } from '../setup/doctor.mjs'
import { commitSecretFiles, recoverSecretFiles, transactionMarkerPath } from '../setup/secret-io.mjs'
import { main as runAddMember } from '../setup/add-member.mjs'
import { main as runSyncSecrets } from '../setup/sync-secrets.mjs'

// Regression tests for the member-secret tooling: sync-secrets.mjs and
// add-member.mjs must keep the broker YAML and the agent-side .env in
// agreement, and their YAML output must stay loadable by the broker's own
// config parser.

const SETUP_DIR = fileURLToPath(new URL('../setup/', import.meta.url))

function makeFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'relay-setup-tools-'))
  const config = join(dir, 'config.yaml')
  const env = join(dir, 'agents.env')
  writeFileSync(config, [
    'broker:',
    '  host: 127.0.0.1',
    '  port: 19121',
    '',
    'agents:',
    '  alpha:',
    '    secret: aaaa',
    '    allowed_read_targets: [beta]',
    '    allowed_write_targets: []',
    '  beta:',
    '    secret: bbbb',
    '    allowed_read_targets: [alpha]',
    '    allowed_write_targets: []',
    '',
  ].join('\n'))
  writeFileSync(env, 'AGENT_RELAY_ALPHA_SECRET=aaaa\nAGENT_RELAY_BETA_SECRET=bbbb\n')
  return { dir, config, env }
}

const run = (script, args) => spawnSync(execPath, [join(SETUP_DIR, script), ...args], { encoding: 'utf8' })

function makeTransactionFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'relay-secret-transaction-'))
  const config = join(dir, 'config.yaml')
  const env = join(dir, 'agents.env')
  const originalConfig = [
    '# keep this comment',
    'agents:',
    '  alpha:',
    '    secret: old-alpha',
    '    allowed_read_targets: [beta]',
    '    allowed_write_targets: []',
    '',
  ].join('\r\n')
  const originalEnv = '# keep env comment\r\nAGENT_RELAY_ALPHA_SECRET=old-alpha\r\n'
  const nextConfig = originalConfig.replace('old-alpha', 'new-alpha')
  const nextEnv = originalEnv.replace('old-alpha', 'new-alpha')
  writeFileSync(config, originalConfig, 'utf8')
  writeFileSync(env, originalEnv, 'utf8')
  chmodSync(config, 0o640)
  chmodSync(env, 0o600)
  return {
    dir,
    config,
    env,
    originalConfig,
    originalEnv,
    configMode: statSync(config).mode & 0o777,
    envMode: statSync(env).mode & 0o777,
    nextConfig,
    nextEnv,
    marker: transactionMarkerPath(config),
    configBackup: join(dir, 'config.backup'),
    envBackup: join(dir, 'env.backup'),
  }
}

function commitTransactionFixture(fixture, hooks = {}) {
  return commitSecretFiles({
    markerPath: fixture.marker,
    hooks,
    files: [
      { path: fixture.config, content: fixture.nextConfig, backupPath: fixture.configBackup, validate: (text) => text === fixture.nextConfig },
      { path: fixture.env, content: fixture.nextEnv, backupPath: fixture.envBackup, validate: (text) => text === fixture.nextEnv },
    ],
  })
}

function assertTransactionRestored(fixture) {
  assert.equal(readFileSync(fixture.config, 'utf8'), fixture.originalConfig)
  assert.equal(readFileSync(fixture.env, 'utf8'), fixture.originalEnv)
  assert.equal(statSync(fixture.config).mode & 0o777, fixture.configMode)
  assert.equal(statSync(fixture.env).mode & 0o777, fixture.envMode)
  assert.equal(existsSync(fixture.marker), false)
}

async function captureConsole(fn) {
  const output = []
  const originalLog = console.log
  const originalError = console.error
  console.log = (...args) => output.push(args.join(' '))
  console.error = (...args) => output.push(args.join(' '))
  try {
    return { result: await fn(), output: output.join('\n') }
  } finally {
    console.log = originalLog
    console.error = originalError
  }
}

test('setup CLI modules are import-safe with an isolated HOME', () => {
  const home = mkdtempSync(join(tmpdir(), 'relay-setup-import-home-'))
  const modules = ['add-member.mjs', 'sync-secrets.mjs', 'enable-wake.mjs', 'doctor.mjs']
    .map((script) => pathToFileURL(join(SETUP_DIR, script)).href)
  const source = [
    'process.exitCode = 17',
    `for (const moduleUrl of ${JSON.stringify(modules)}) await import(moduleUrl)`,
    'if (process.exitCode !== 17) throw new Error(`import changed exitCode: ${process.exitCode}`)',
    'process.exitCode = 0',
  ].join('; ')
  try {
    const result = spawnSync(execPath, ['--input-type=module', '--eval', source], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: { ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: join(home, 'AppData', 'Local') },
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr || result.stdout)
    assert.equal(result.stdout, '')
    assert.equal(result.stderr, '')
    assert.equal(existsSync(join(home, '.dsh')), false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('secret transaction commits both files while preserving text format, comments, and modes', () => {
  const fixture = makeTransactionFixture()
  try {
    const result = commitTransactionFixture(fixture, {
      beforeRename: ({ temporary }) => {
        assert.equal(statSync(temporary).mode & 0o777, fixture.envMode)
        assert.equal(statSync(fixture.marker).mode & 0o777, fixture.envMode)
      },
    })
    assert.deepEqual(result.backupPaths, [fixture.configBackup, fixture.envBackup])
    assert.equal(readFileSync(fixture.config, 'utf8'), fixture.nextConfig)
    assert.equal(readFileSync(fixture.env, 'utf8'), fixture.nextEnv)
    assert.match(readFileSync(fixture.config, 'utf8'), /# keep this comment/)
    assert.match(readFileSync(fixture.env, 'utf8'), /# keep env comment/)
    assert.equal(statSync(fixture.config).mode & 0o777, fixture.configMode)
    assert.equal(statSync(fixture.env).mode & 0o777, fixture.envMode)
    assert.equal(statSync(fixture.configBackup).mode & 0o777, fixture.configMode)
    assert.equal(statSync(fixture.envBackup).mode & 0o777, fixture.envMode)
    assert.equal(readFileSync(fixture.configBackup, 'utf8'), fixture.originalConfig)
    assert.equal(readFileSync(fixture.envBackup, 'utf8'), fixture.originalEnv)
    assert.equal(existsSync(fixture.marker), false)
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test('add-member preserves CRLF comments and file modes through the transaction', () => {
  const fixture = makeFixture()
  try {
    writeFileSync(fixture.config, `# preserve broker comment\r\n${readFileSync(fixture.config, 'utf8').replace(/\n/g, '\r\n')}`, 'utf8')
    writeFileSync(fixture.env, `# preserve env comment\r\n${readFileSync(fixture.env, 'utf8').replace(/\n/g, '\r\n')}`, 'utf8')
    chmodSync(fixture.config, 0o640)
    chmodSync(fixture.env, 0o600)
    fixture.configMode = statSync(fixture.config).mode & 0o777
    fixture.envMode = statSync(fixture.env).mode & 0o777
    const result = run('add-member.mjs', ['gamma', '--config', fixture.config, '--env', fixture.env])
    assert.equal(result.status, 0, result.stderr || result.stdout)
    const configText = readFileSync(fixture.config, 'utf8')
    const envText = readFileSync(fixture.env, 'utf8')
    assert.match(configText, /^# preserve broker comment\r\n/)
    assert.match(envText, /^# preserve env comment\r\n/)
    assert.equal(configText.includes('\r\n'), true)
    assert.equal(envText.includes('\r\n'), true)
    assert.equal(statSync(fixture.config).mode & 0o777, fixture.configMode)
    assert.equal(statSync(fixture.env).mode & 0o777, fixture.envMode)
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test('secret transaction rolls back when the first temporary write fails', () => {
  const fixture = makeTransactionFixture()
  try {
    assert.throws(
      () => commitTransactionFixture(fixture, { beforeWrite: ({ index }) => { if (index === 0) throw new Error('first write') } }),
      /secret transaction failed/,
    )
    assertTransactionRestored(fixture)
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test('secret transaction rolls back when the second temporary write fails', () => {
  const fixture = makeTransactionFixture()
  try {
    assert.throws(
      () => commitTransactionFixture(fixture, { beforeWrite: ({ index }) => { if (index === 1) throw new Error('second write') } }),
      /secret transaction failed/,
    )
    assertTransactionRestored(fixture)
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test('secret transaction rolls back when staged verification fails and does not log values', async () => {
  const fixture = makeFixture()
  try {
    writeFileSync(fixture.env, 'AGENT_RELAY_ALPHA_SECRET=aaaa\nAGENT_RELAY_BETA_SECRET=fake-secret-value\n')
    const captured = await captureConsole(() => runSyncSecrets(
      ['--apply', '--config', fixture.config, '--env', fixture.env],
      { transactionHooks: { beforeVerify: ({ phase }) => { if (phase === 'staged') throw new Error('verification fake-secret-value') } } },
    ))
    assert.equal(captured.result, 1)
    assert.doesNotMatch(captured.output, /fake-secret-value|aaaa|bbbb/)
    assert.equal(readFileSync(fixture.config, 'utf8').includes('secret: bbbb'), true)
    assert.equal(existsSync(transactionMarkerPath(fixture.config)), false)
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test('add-member rolls back both files on injected second write without logging the generated secret', async () => {
  const fixture = makeFixture()
  const originalConfig = readFileSync(fixture.config, 'utf8')
  const originalEnv = readFileSync(fixture.env, 'utf8')
  try {
    const captured = await captureConsole(() => runAddMember(
      ['gamma', '--config', fixture.config, '--env', fixture.env],
      { transactionHooks: { beforeWrite: ({ index }) => { if (index === 1) throw new Error('second write') } } },
    ))
    assert.equal(captured.result, 1)
    assert.doesNotMatch(captured.output, /[0-9a-f]{64}/i)
    assert.equal(readFileSync(fixture.config, 'utf8'), originalConfig)
    assert.equal(readFileSync(fixture.env, 'utf8'), originalEnv)
    assert.equal(existsSync(transactionMarkerPath(fixture.config)), false)
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test('secret transaction recovers both files through the next setup entrypoint after an exit between renames', async () => {
  const fixture = makeTransactionFixture()
  try {
    const secretIo = pathToFileURL(join(SETUP_DIR, 'secret-io.mjs')).href
    const source = [
      `import { commitSecretFiles } from ${JSON.stringify(secretIo)}`,
      `commitSecretFiles({ ...${JSON.stringify({
        markerPath: fixture.marker,
        files: [
          { path: fixture.config, content: fixture.nextConfig, backupPath: fixture.configBackup },
          { path: fixture.env, content: fixture.nextEnv, backupPath: fixture.envBackup },
        ],
      })}, hooks: { afterRename: ({ index }) => { if (index === 0) process.exit(42) } } })`,
    ].join('\n')
    const child = spawnSync(execPath, ['--input-type=module', '--eval', source], { encoding: 'utf8' })
    assert.equal(child.status, 42, child.stderr || child.stdout)
    assert.equal(child.stdout, '')
    assert.equal(child.stderr, '')
    assert.equal(existsSync(fixture.marker), true)
    const recovered = await captureConsole(() => runSyncSecrets(['--config', fixture.config, '--env', fixture.env]))
    assert.equal(recovered.result, 0)
    assert.doesNotMatch(recovered.output, /new-alpha|old-alpha/)
    assertTransactionRestored(fixture)
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test('secret transaction recovers after the final rename but before the commit marker', async () => {
  const fixture = makeTransactionFixture()
  try {
    const secretIo = pathToFileURL(join(SETUP_DIR, 'secret-io.mjs')).href
    const source = [
      `import { commitSecretFiles } from ${JSON.stringify(secretIo)}`,
      `commitSecretFiles({ ...${JSON.stringify({
        markerPath: fixture.marker,
        files: [
          { path: fixture.config, content: fixture.nextConfig, backupPath: fixture.configBackup },
          { path: fixture.env, content: fixture.nextEnv, backupPath: fixture.envBackup },
        ],
      })}, hooks: { afterRename: ({ index }) => { if (index === 1) process.exit(43) } } })`,
    ].join('\n')
    const child = spawnSync(execPath, ['--input-type=module', '--eval', source], { encoding: 'utf8' })
    assert.equal(child.status, 43, child.stderr || child.stdout)
    assert.equal(child.stdout, '')
    assert.equal(child.stderr, '')
    assert.equal(readFileSync(fixture.config, 'utf8'), fixture.nextConfig)
    assert.equal(readFileSync(fixture.env, 'utf8'), fixture.nextEnv)
    assert.equal(existsSync(fixture.marker), true)

    const recovered = await captureConsole(() => runSyncSecrets(['--config', fixture.config, '--env', fixture.env]))
    assert.equal(recovered.result, 0)
    assert.doesNotMatch(recovered.output, /new-alpha|old-alpha/)
    assertTransactionRestored(fixture)
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test('secret recovery refuses a prepared marker with a missing backup and a present target', () => {
  const fixture = makeTransactionFixture()
  try {
    writeFileSync(fixture.config, 'attacker-controlled replacement\n', 'utf8')
    writeFileSync(fixture.marker, JSON.stringify({
      version: 1,
      state: 'prepared',
      entries: [{
        target: fixture.config,
        temporary: join(fixture.dir, 'config.tmp-secret-missing-backup'),
        backup: join(fixture.dir, 'missing.backup'),
        existed: true,
        mode: 0o640,
      }],
    }), 'utf8')

    assert.throws(
      () => recoverSecretFiles({ markerPath: fixture.marker }),
      (error) => error?.code === 'SECRET_TRANSACTION_RECOVERY_FAILED',
    )
    assert.equal(readFileSync(fixture.config, 'utf8'), 'attacker-controlled replacement\n')
    assert.equal(existsSync(fixture.marker), true, 'keep the marker for manual recovery')
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

async function withHttpResponder(handler, fn) {
  const server = createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}`
  try {
    return await fn(url)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

async function makeHealthFixture() {
  const broker = await startBroker()
  const config = join(broker.dir, 'config.yaml')
  const env = join(broker.dir, 'agents.env')
  const adapter = join(broker.dir, 'adapter.py')
  const baseline = join(broker.dir, 'adapter-baseline.json')
  const adapterText = 'temporary adapter fixture\n'
  writeFileSync(config, [
    'broker:',
    '  host: 127.0.0.1',
    `  port: ${broker.port}`,
    `  secret: ${'a'.repeat(64)}`,
    '  storage: sqlite',
    '  persist: false',
    `  dataDir: ${broker.dir}`,
    '',
  ].join('\n'))
  writeFileSync(env, '')
  writeFileSync(join(broker.dir, 'relay-v2.db'), 'temporary storage fixture\n')
  writeFileSync(adapter, adapterText)
  writeFileSync(baseline, JSON.stringify({ sha256: createHash('sha256').update(adapterText).digest('hex') }))
  return { broker, config, env, adapter, baseline }
}

async function makeBootstrapFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'relay-bootstrap-tools-'))
  const portServer = createServer()
  await new Promise((resolve) => portServer.listen(0, '127.0.0.1', resolve))
  const port = portServer.address().port
  await new Promise((resolve) => portServer.close(resolve))
  const config = join(dir, 'config.yaml')
  writeFileSync(config, [
    'broker:',
    '  host: 127.0.0.1',
    `  port: ${port}`,
    `  secret: ${'a'.repeat(64)}`,
    '  storage: sqlite',
    '  persist: false',
    `  dataDir: ${join(dir, 'data')}`,
    '',
  ].join('\n'))
  return { dir, config }
}

async function stopBootstrap(result) {
  const pid = result?.start?.pid
  if (!pid) return
  try { process.kill(pid, 'SIGTERM') } catch { return }
  const deadline = Date.now() + 3000
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0)
      await new Promise((resolve) => setTimeout(resolve, 25))
    } catch {
      return
    }
  }
}

async function runAllHealthEntrances({ config, env, brokerUrl, dataDir, adapter, baseline }) {
  const setup = await runSetupSelfcheck({ configPath: config, brokerUrl, print: false })
  const standalone = await runSelfcheck({ configPath: config, brokerUrl, loadPlugin: false, print: false })
  const doctor = await runDoctor({
    broker: brokerUrl,
    config,
    envFile: env,
    dataDir,
    deployedAdapter: adapter,
    adapterBaseline: baseline,
  })
  return { setup, standalone, doctor }
}

test('sync-secrets: matching fixture exits 0 with ok=2', () => {
  const f = makeFixture()
  try {
    const r = run('sync-secrets.mjs', ['--config', f.config, '--env', f.env])
    assert.equal(r.status, 0, r.stderr || r.stdout)
    assert.match(r.stdout, /ok=2 drift=0/)
  } finally {
    rmSync(f.dir, { recursive: true, force: true })
  }
})

test('sync-secrets: drifted .env exits 1 and names the member', () => {
  const f = makeFixture()
  try {
    writeFileSync(f.env, 'AGENT_RELAY_ALPHA_SECRET=aaaa\nAGENT_RELAY_BETA_SECRET=WRONG\n')
    const r = run('sync-secrets.mjs', ['--config', f.config, '--env', f.env])
    assert.equal(r.status, 1)
    assert.match(r.stdout, /DRIFT: beta/)
  } finally {
    rmSync(f.dir, { recursive: true, force: true })
  }
})

test('add-member: onboards gamma, rewrites inbound ACLs, yaml stays loadable', () => {
  const f = makeFixture()
  try {
    const r = run('add-member.mjs', ['gamma', '--config', f.config, '--env', f.env])
    assert.equal(r.status, 0, r.stderr || r.stdout)
    const text = readFileSync(f.config, 'utf8')
    assert.match(text, /  gamma:\n    secret: [0-9a-f]{64}\n    allowed_read_targets: \[alpha, beta\]\n    allowed_write_targets: \[\]\n/)
    assert.match(text, /allowed_read_targets: \[beta, gamma\]/)
    assert.match(text, /allowed_read_targets: \[alpha, gamma\]/)
    assert.match(readFileSync(f.env, 'utf8'), /AGENT_RELAY_GAMMA_SECRET=[0-9a-f]{64}/)
    const loaded = loadConfig(f.config)
    assert.ok(loaded?.agents?.gamma, 'broker loadConfig should expose the new member')
    const check = run('sync-secrets.mjs', ['--config', f.config, '--env', f.env])
    assert.equal(check.status, 0)
    assert.match(check.stdout, /ok=3 drift=0/)
  } finally {
    rmSync(f.dir, { recursive: true, force: true })
  }
})

test('add-member: refuses duplicate member', () => {
  const f = makeFixture()
  try {
    const r = run('add-member.mjs', ['alpha', '--config', f.config, '--env', f.env])
    assert.equal(r.status, 1)
    assert.match(r.stderr, /already exists/)
  } finally {
    rmSync(f.dir, { recursive: true, force: true })
  }
})

test('add-member: refuses unknown --read-targets', () => {
  const f = makeFixture()
  try {
    const r = run('add-member.mjs', ['gamma', '--read-targets', 'nobody', '--config', f.config, '--env', f.env])
    assert.equal(r.status, 1)
    assert.match(r.stderr, /unknown member/)
  } finally {
    rmSync(f.dir, { recursive: true, force: true })
  }
})

test('shared health probe gives setup, selfcheck, and doctor the same healthy conclusion', async () => {
  const fixture = await makeHealthFixture()
  try {
    const results = await runAllHealthEntrances({
      config: fixture.config,
      env: fixture.env,
      brokerUrl: fixture.broker.endpoint,
      dataDir: fixture.broker.dir,
      adapter: fixture.adapter,
      baseline: fixture.baseline,
    })
    assert.equal(results.setup.code, 0)
    assert.equal(results.standalone.code, 0)
    assert.equal(results.doctor.status, 'warn', 'doctor still reports no member activity, but broker health must pass')
    const brokerCheck = results.doctor.checks.find((check) => check.name === 'broker')
    assert.equal(brokerCheck.status, 'ok')
    assert.equal(results.setup.brokerProbe.code, 'ok')
    assert.equal(results.standalone.brokerProbe.code, 'ok')
    assert.equal(results.setup.brokerProbe.message, results.standalone.brokerProbe.message)
    assert.match(results.setup.brokerProbe.message, /protocol v3, storage=sqlite/)
  } finally {
    await fixture.broker.stop()
  }
})

test('health failures have stable codes and all three entrances return exit 1', async () => {
  const fixture = await makeHealthFixture()
  try {
    const cases = [
      {
        name: 'unreachable',
        url: 'http://127.0.0.1:1',
        code: 'unreachable',
      },
      {
        name: 'non-json',
        handler: (_req, res) => {
          res.writeHead(200, { 'content-type': 'text/plain' })
          res.end('not-json health-secret=temporary')
        },
        code: 'invalid_json',
      },
      {
        name: 'http-error',
        handler: (_req, res) => {
          res.writeHead(503, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'temporary-health-secret' }))
        },
        code: 'http',
      },
      {
        name: 'wrong-version',
        handler: (_req, res) => {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ protocol_version: 2, storage: 'sqlite', secret: 'temporary-health-secret' }))
        },
        code: 'protocol_version',
      },
      {
        name: 'wrong-storage',
        handler: (_req, res) => {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ protocol_version: 3, storage: 'memory', secret: 'temporary-health-secret' }))
        },
        code: 'storage',
      },
    ]

    for (const item of cases) {
      const run = async (url) => {
        const probe = await checkBroker(url)
        assert.equal(probe.code, item.code, item.name)
        assert.equal(probe.ok, false, item.name)
        assert.doesNotMatch(probe.message, /temporary.*secret/i, item.name)
        const results = await runAllHealthEntrances({
          config: fixture.config,
          env: fixture.env,
          brokerUrl: url,
          dataDir: fixture.broker.dir,
          adapter: fixture.adapter,
          baseline: fixture.baseline,
        })
        assert.equal(results.setup.code, 1, `${item.name}: setup.js`)
        assert.equal(results.standalone.code, 1, `${item.name}: selfcheck.js`)
        assert.equal(results.doctor.status, 'fail', `${item.name}: doctor`)
        assert.equal(results.doctor.checks.find((check) => check.name === 'broker').status, 'fail', item.name)
        assert.doesNotMatch(JSON.stringify(results), /temporary-health-secret|health-secret/i, item.name)
      }
      if (item.handler) await withHttpResponder(item.handler, run)
      else await run(item.url)
    }
  } finally {
    await fixture.broker.stop()
  }
})

test('healthy broker still fails setup checks when its config is missing', async () => {
  const fixture = await makeHealthFixture()
  const missingConfig = join(fixture.broker.dir, 'missing-config.yaml')
  try {
    const setup = await runSetupSelfcheck({
      configPath: missingConfig,
      brokerUrl: fixture.broker.endpoint,
      print: false,
    })
    const standalone = await runSelfcheck({
      configPath: missingConfig,
      brokerUrl: fixture.broker.endpoint,
      loadPlugin: false,
      print: false,
    })
    const doctor = await runDoctor({
      broker: fixture.broker.endpoint,
      config: missingConfig,
      envFile: fixture.env,
      dataDir: fixture.broker.dir,
      deployedAdapter: fixture.adapter,
      adapterBaseline: fixture.baseline,
    })

    assert.equal(setup.code, 1)
    assert.match(setup.problems.join('\n'), /config\.yaml missing/)
    assert.equal(standalone.code, 1)
    assert.match(standalone.failures.join('\n'), /config\.yaml missing/)
    assert.equal(doctor.status, 'fail')
    assert.equal(doctor.checks.find((check) => check.name === 'broker').status, 'ok')
    assert.equal(doctor.checks.find((check) => check.name === 'config').status, 'fail')
  } finally {
    await fixture.broker.stop()
  }
})

test('shared health probe enforces its timeout without echoing request failures', async () => {
  await withHttpResponder((_req, _res) => {}, async (url) => {
    const probe = await checkBroker(`${url}?token=temporary-health-secret`, { timeoutMs: 25 })
    assert.equal(probe.ok, false)
    assert.equal(probe.code, 'timeout')
    assert.match(probe.message, /超时/)
    assert.doesNotMatch(probe.message, /temporary-health-secret/)
  })
})

test('bootstrap is idempotent: consecutive starts reuse one broker instance', async () => {
  const fixture = await makeBootstrapFixture()
  let first
  let second
  try {
    first = await runBootstrap({ configPath: fixture.config, print: false, waitTimeoutMs: 5000, pollMs: 25, probeTimeoutMs: 200 })
    assert.equal(first.code, 0)
    assert.equal(first.start.status, 'started')
    second = await runBootstrap({ configPath: fixture.config, print: false, waitTimeoutMs: 1000, pollMs: 25, probeTimeoutMs: 200 })
    assert.equal(second.code, 0)
    assert.equal(second.start.status, 'already-running')
    assert.equal(second.start.pid, first.start.pid)
    assert.equal((await checkBroker(first.start.endpoint)).ok, true)
  } finally {
    await stopBootstrap(second || first)
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test('bootstrap CLI uses the resolved paths and reuses one broker instance', async () => {
  const fixture = await makeBootstrapFixture()
  const paths = resolveSetupPaths({ configPath: fixture.config, dataDir: join(fixture.dir, 'data') })
  let pid = null
  try {
    const first = run('setup.js', [
      'bootstrap', '--config', fixture.config, '--wait-ms', '5000', '--poll-ms', '25', '--probe-timeout-ms', '200',
    ])
    assert.equal(first.status, 0, first.stderr || first.stdout)
    const record = JSON.parse(readFileSync(paths.pidPath, 'utf8'))
    pid = record.pid
    assert.equal(record.configPath, paths.configPath)
    assert.equal(record.brokerEntry, paths.brokerEntry)
    assert.match(first.stdout, /bootstrap ready:/)

    const second = run('setup.js', [
      'bootstrap', '--config', fixture.config, '--wait-ms', '1000', '--poll-ms', '25', '--probe-timeout-ms', '200',
    ])
    assert.equal(second.status, 0, second.stderr || second.stdout)
    assert.equal(JSON.parse(readFileSync(paths.pidPath, 'utf8')).pid, pid)
    assert.match(second.stdout, /bootstrap ready:/)
  } finally {
    await stopBootstrap({ start: { pid } })
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test('stale PID is removed before starting a replacement broker', async () => {
  const fixture = await makeBootstrapFixture()
  const paths = resolveSetupPaths({ configPath: fixture.config, dataDir: join(fixture.dir, 'data') })
  const child = new EventEmitter()
  child.pid = 43210
  child.exitCode = null
  child.signalCode = null
  mkdirSync(join(fixture.dir, 'data'), { recursive: true })
  child.kill = () => true
  writeFileSync(paths.pidPath, '999999\n')
  try {
    const result = await setupStartBroker({
      configPath: fixture.config,
      processInspector: { isAlive: () => false, commandLine: () => '' },
      spawnImpl: () => child,
      probeTimeoutMs: 20,
      stdio: 'ignore',
    })
    assert.equal(result.status, 'started')
    assert.equal(result.pid, child.pid)
    assert.deepEqual(JSON.parse(readFileSync(paths.pidPath, 'utf8')).pid, child.pid)
    child.emit('exit', 0, null)
    assert.equal(existsSync(paths.pidPath), false)
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test('start refuses an occupied port that does not expose broker health', async () => {
  const fixture = await makeBootstrapFixture()
  const config = normalizeConfig(loadConfig(fixture.config))
  const blocker = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('not the relay broker')
  })
  await new Promise((resolve) => blocker.listen(config.port, '127.0.0.1', resolve))
  try {
    await assert.rejects(
      setupStartBroker({
        configPath: fixture.config,
        processInspector: { isAlive: () => false, commandLine: () => '' },
        spawnImpl: () => { throw new Error('spawn must not be called') },
        probeTimeoutMs: 50,
        stdio: 'ignore',
      }),
      /port .* is occupied but \/healthz is not valid/,
    )
  } finally {
    await new Promise((resolve) => blocker.close(resolve))
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test('bootstrap cleans its PID path when the child exits before health is ready', async () => {
  const fixture = await makeBootstrapFixture()
  const paths = resolveSetupPaths({ configPath: fixture.config, dataDir: join(fixture.dir, 'data') })
  const child = new EventEmitter()
  child.pid = 43213
  child.exitCode = 1
  child.signalCode = null
  child.kill = () => true
  try {
    const result = await runBootstrap({
      configPath: fixture.config,
      print: false,
      waitTimeoutMs: 500,
      pollMs: 10,
      probeTimeoutMs: 20,
      processInspector: { isAlive: () => false, commandLine: () => '' },
      spawnImpl: () => child,
    })
    assert.equal(result.code, 1)
    assert.equal(existsSync(paths.pidPath), false)
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test('bootstrap removes its PID record when a started child exits during health wait', async () => {
  const fixture = await makeBootstrapFixture()
  const paths = resolveSetupPaths({ configPath: fixture.config, dataDir: join(fixture.dir, 'data') })
  const child = new EventEmitter()
  child.pid = 43214
  child.exitCode = null
  child.signalCode = null
  child.kill = () => true
  try {
    const result = await runBootstrap({
      configPath: fixture.config,
      print: false,
      waitTimeoutMs: 500,
      pollMs: 10,
      probeTimeoutMs: 20,
      processInspector: { isAlive: () => false, commandLine: () => '' },
      spawnImpl: () => {
        setTimeout(() => {
          child.exitCode = 1
          child.emit('exit', 1, null)
        }, 30)
        return child
      },
    })
    assert.equal(result.code, 1)
    assert.equal(existsSync(paths.pidPath), false)
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test('secret transaction rolls back both files after committed readback verification fails', () => {
  const fixture = makeTransactionFixture()
  try {
    assert.throws(
      () => commitTransactionFixture(fixture, {
        beforeVerify: ({ phase, index }) => {
          if (phase === 'committed' && index === 1) throw new Error('second committed readback failed')
        },
      }),
      /secret transaction failed/,
    )
    assertTransactionRestored(fixture)
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test('a live unrelated PID is never reused or removed', async () => {
  const fixture = await makeBootstrapFixture()
  const paths = resolveSetupPaths({ configPath: fixture.config, dataDir: join(fixture.dir, 'data') })
  mkdirSync(join(fixture.dir, 'data'), { recursive: true })
  writeFileSync(paths.pidPath, JSON.stringify({
    pid: 43212,
    instanceId: 'foreign-instance',
    configPath: '/other/config.yaml',
    brokerEntry: '/other/broker/src/index.js',
  }))
  try {
    await assert.rejects(
      setupStartBroker({
        configPath: fixture.config,
        processInspector: {
          isAlive: () => true,
          commandLine: () => '/usr/bin/node /other/broker/src/index.js --config /other/config.yaml',
        },
        spawnImpl: () => { throw new Error('spawn must not be called') },
        probeTimeoutMs: 20,
        stdio: 'ignore',
      }),
      /another process/,
    )
    assert.equal(JSON.parse(readFileSync(paths.pidPath, 'utf8')).instanceId, 'foreign-instance')
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test('spawn failure kills a returned child and leaves no PID record', async () => {
  const fixture = await makeBootstrapFixture()
  const paths = resolveSetupPaths({ configPath: fixture.config, dataDir: join(fixture.dir, 'data') })
  const child = new EventEmitter()
  const signals = []
  child.pid = 43211
  child.exitCode = null
  child.signalCode = null
  child.kill = (signal) => {
    signals.push(signal)
    child.exitCode = signal === 'SIGTERM' ? 0 : 1
    child.emit('exit', child.exitCode, signal)
    return true
  }
  try {
    const result = await runBootstrap({
      configPath: fixture.config,
      print: false,
      waitTimeoutMs: 500,
      pollMs: 10,
      probeTimeoutMs: 20,
      processInspector: { isAlive: () => false, commandLine: () => '' },
      spawnImpl: () => {
        queueMicrotask(() => child.emit('error', new Error('synthetic spawn failure')))
        return child
      },
    })
    assert.equal(result.code, 1)
    assert.ok(signals.includes('SIGTERM'))
    assert.equal(existsSync(paths.pidPath), false)
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})
