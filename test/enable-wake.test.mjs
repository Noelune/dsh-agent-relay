/**
 * Integration test for the *generated* wake command.
 *
 * `setup/enable-wake.mjs` produces a structured JSON argv line. The exact
 * generated argv is tested independently from the legacy wake_command broker
 * integration below, which remains as a compatibility regression.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname, sep } from 'node:path'
import { startBroker } from './helpers/broker.mjs'
import { fileURLToPath } from 'node:url'
import { RelayClientV2 } from '../lib/client-v2.js'
import { parseLegacyCommand } from '../adapters/backends/argv.mjs'
import { wakeArgvFor, wakeCommandFor, planWakeConfig } from '../setup/enable-wake.mjs'
import { loadConfig, normalizeConfig } from '../broker/src/config.js'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SECRET = 'wake-it-secret'

function stubBackend(dir, name) {
  // Stands in for codex-backend.mjs: prompt on stdin, answer on stdout.
  const file = join(dir, `${name}-stub.mjs`)
  writeFileSync(file, [
    "const chunks = []",
    "for await (const c of process.stdin) chunks.push(c)",
    "const prompt = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8')",
    "process.stdout.write('STUB-REPLY to: ' + prompt.slice(0, 40))",
    '',
  ].join('\n'), 'utf8')
  return file
}

const bootBroker = async (dir, agentsConfig) => {
  const fx = await startBroker({ agents: agentsConfig, dataDir: dir, secret: SECRET })
  return { server: fx.server, storeV2: fx.store, port: fx.port, config: fx.config }
}

test('the generated wake_argv JSON line round-trips each argv item exactly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wake-yaml-'))
  try {
    const argv = wakeArgvFor('codex', {
      cwd: 'C:/Users/with space',
      repo: 'C:/Program Files/dsh-agent-relay',
      node: 'C:/Program Files/node/node.exe',
    })
    const yaml = [
      'broker:',
      '  host: 127.0.0.1',
      '  port: 19121',
      '  secret: abc123',
      'agents:',
      '  codex:',
      '    secret: codex-secret',
      `    wake_argv: ${JSON.stringify(argv)}`,
      '',
    ].join('\n')
    const file = join(dir, 'config.yaml')
    writeFileSync(file, yaml, 'utf8')
    const reread = readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .find((line) => /^\s+wake_argv:\s*/.test(line))
      .replace(/^\s*wake_argv:\s*/, '')
    assert.deepEqual(JSON.parse(reread), argv)
    const backendCmd = argv[argv.indexOf('--backend-cmd') + 1]
    assert.equal(backendCmd, '"C:/Program Files/node/node.exe" "C:/Program Files/dsh-agent-relay/adapters/backends/codex-backend.mjs"')
    assert.deepEqual(parseLegacyCommand(backendCmd), [
      'C:/Program Files/node/node.exe',
      'C:/Program Files/dsh-agent-relay/adapters/backends/codex-backend.mjs',
    ])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('planWakeConfig inserts once, is idempotent, and rejects unknown members', () => {
  const base = ['broker:', '  secret: x', 'agents:', '  codex:', '    secret: a', '  dsh:', '    secret: b', ''].join('\n')
  const first = planWakeConfig(base, ['codex'], { codex: ['node', 'worker', '--once'] })
  assert.equal(first.plan[0].status, 'add')
  assert.match(first.text, /^ {4}wake_argv: \["node","worker","--once"\]$/m)

  const second = planWakeConfig(first.text, ['codex'], { codex: ['node', 'worker', '--once'] })
  assert.equal(second.plan[0].status, 'already', 'running it twice must not stack lines')
  assert.equal(second.text, first.text)

  const legacy = planWakeConfig(
    base.replace('    secret: a', '    secret: a\n    wake_command: "node worker --once"'),
    ['codex'],
    { codex: ['node', 'new-worker', '--once'] },
  )
  assert.equal(legacy.plan[0].status, 'already', 'legacy wake_command must not be overwritten')

  const bad = planWakeConfig(base, ['nobody'], { nobody: ['x'] })
  assert.equal(bad.plan[0].status, 'unknown_agent')
  // Other members are untouched.
  assert.match(second.text, /  dsh:\n {4}secret: b/)
})

test('legacy broker config fixture remains loadable by the compatibility path', () => {
  const fixture = join(REPO_ROOT, 'test', 'fixtures', 'legacy-broker-config.yaml')
  const config = normalizeConfig(loadConfig(fixture))
  assert.equal(config.secret, 'legacy-test-secret')
  assert.equal(config.storage, 'sqlite')
  assert.equal(config.dataDir, './legacy-data')
  assert.deepEqual(config.agents.codex.allowedTargets, ['dsh'])
  assert.equal(config.agents.codex.wakeCommand, 'node adapters/relay-agent.mjs --agent codex --once')
  assert.equal(config.rateLimitLoopback, undefined)
  assert.equal(config.lockAfterFailures, undefined)
})

test('an offline member is woken by the real generated command and its answer comes back', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wake-e2e-'))
  let broker = null
  try {
    const stub = stubBackend(dir, 'codex')
    // Same shape as the generated command, with the stub in place of the CLI.
    const command = wakeCommandFor('codex', { cwd: dir })
      .replace(join(REPO_ROOT, 'adapters', 'backends', 'codex-backend.mjs').split(sep).join('/'), stub.split(sep).join('/'))
    broker = await bootBroker(dir, {
      alpha: { secret: SECRET, allowedReadTargets: ['codex'] },
      codex: { secret: SECRET, wakeCommand: command },
    })
    const endpoint = `http://127.0.0.1:${broker.port}`
    const alpha = new RelayClientV2({ endpoint, agent: 'alpha', secret: SECRET })

    const started = Date.now()
    const result = await alpha.ask({ target: 'codex', body: '这段代码有并发问题吗', timeoutSeconds: 40 })
    assert.equal(result.ok, true, `the woken worker must answer: ${JSON.stringify(result)}`)
    assert.match(result.reply, /STUB-REPLY/)
    assert.ok(Date.now() - started < 35_000, 'the roundtrip must not wait for a poll period')

    // The worker claimed with the credential the broker injected via env, and it
    // acked: nothing is left pending for this member. Queue stats are keyed by the
    // message *target*, so the request counts under codex and the reply under alpha.
    //
    // A returned answer is not yet proof that the claim settled: relay-agent
    // posts the reply first and acks the request right after, so on a slower
    // scheduler the ack lands a beat later. macos-latest lost that race once.
    // Wait for the settle within a bound — a worker that never acks still fails
    // here, just after 5 s instead of on the first read.
    const settleBy = Date.now() + 5000
    let q = broker.storeV2.queueStats(['alpha', 'codex'])
    while (Date.now() < settleBy && !(q.codex.completed === 1 && q.alpha.completed === 1)) {
      await new Promise((r) => setTimeout(r, 50))
      q = broker.storeV2.queueStats(['alpha', 'codex'])
    }
    assert.equal(q.codex.queued, 0)
    assert.equal(q.codex.completed, 1, 'the request was claimed and finished')
    assert.equal(q.alpha.completed, 1, 'the reply was delivered and finished')
    assert.equal(q.codex.failed, 0)
    assert.equal(q.codex.expired, 0)
  } finally {
    broker?.server.releaseWaiters?.()
    broker?.server.closeAllConnections?.()
    await new Promise((r) => broker?.server.close(r))
    broker?.storeV2.close()
    rmSync(dir, { recursive: true, force: true })
  }
}, { timeout: 60_000 })

test('a member that is alive is never woken, so nothing is double-served', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wake-alive-'))
  const marker = join(dir, 'spawned.marker')
  let broker = null
  try {
    const helper = join(dir, 'spawn-helper.mjs')
    writeFileSync(helper, `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(marker)}, 'x')\n`, 'utf8')
    const command = `"${process.execPath}" ${helper}`
    broker = await bootBroker(dir, {
      alpha: { secret: SECRET },
      codex: { secret: SECRET, wakeCommand: command },
    })
    const endpoint = `http://127.0.0.1:${broker.port}`
    const peer = new RelayClientV2({ endpoint, agent: 'codex', secret: SECRET })
    const alpha = new RelayClientV2({ endpoint, agent: 'alpha', secret: SECRET })

    await peer.pull({ limit: 1 }) // a timer poll registers presence
    const result = await alpha.ask({ target: 'codex', body: 'hi', timeoutSeconds: 3 })
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'timeout', 'the live peer simply never answered — but no worker was started')
    assert.equal(existsSync(marker), false, 'a present member must not be woken behind its own back')
  } finally {
    broker?.server.releaseWaiters?.()
    broker?.server.closeAllConnections?.()
    await new Promise((r) => broker?.server.close(r))
    broker?.storeV2.close()
    rmSync(dir, { recursive: true, force: true })
  }
}, { timeout: 60_000 })
