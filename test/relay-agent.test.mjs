import { test } from 'node:test'
import assert from 'node:assert/strict'
import { realpathSync, mkdtempSync, rmSync, cpSync, writeFileSync, mkdirSync, existsSync, readdirSync, readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { RelayClientV2 } from '../lib/client-v2.js'
import { WorkspaceLease } from '../lib/lease.js'
import { parseBackendArgv, parseLegacyCommand } from '../adapters/backends/argv.mjs'
import { startBroker, TEST_SECRET } from './helpers/broker.mjs'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

function launchRelayAgent(args) {
  const child = spawn(process.execPath, [join(repoRoot, 'adapters', 'relay-agent.mjs'), ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
  })
  let logs = ''
  let closed = false
  child.stdout.setEncoding('utf8').on('data', (chunk) => { logs += chunk })
  child.stderr.setEncoding('utf8').on('data', (chunk) => { logs += chunk })
  const closePromise = new Promise((resolve) => {
    child.once('close', (status, signal) => {
      closed = true
      resolve({ status, signal })
    })
  })
  return { child, closePromise, get logs() { return logs }, get closed() { return closed } }
}

async function waitForLog(worker, marker, timeoutMs = 5000) {
  const started = Date.now()
  while (!worker.logs.includes(marker)) {
    if (worker.closed || Date.now() - started >= timeoutMs) {
      throw new Error(`relay-agent did not log ${marker}\n${worker.logs}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

async function waitForClose(worker, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const guard = setTimeout(() => reject(new Error(`relay-agent did not exit\n${worker.logs}`)), timeoutMs)
    worker.closePromise.then((result) => {
      clearTimeout(guard)
      resolve(result)
    })
  })
}

async function stopRelayAgent(worker) {
  if (!worker || worker.closed) return
  worker.child.kill('SIGKILL')
  await worker.closePromise
}

async function waitForStatus(client, messageId, predicate, timeoutMs = 5000) {
  const started = Date.now()
  let latest = null
  while (Date.now() - started < timeoutMs) {
    latest = (await client.status([messageId]))[0] ?? null
    if (predicate(latest)) return latest
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`message ${messageId} did not reach the expected status: ${latest?.status ?? 'missing'}`)
}

function runHarness() {
  return new Promise((resolve) => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-agent-harness-'))
    try {
      for (const sub of ['lib', 'broker', 'adapters']) cpSync(join(repoRoot, sub), join(dir, sub), { recursive: true })
      cpSync(join(repoRoot, 'test-fixtures', 'relay-agent-backend.mjs'), join(dir, 'backend.mjs'))
      cpSync(join(repoRoot, 'test-fixtures', 'relay-agent-run.mjs'), join(dir, 'run.mjs'))

      const child = spawn(process.execPath, ['run.mjs'], { cwd: dir, encoding: 'utf8' })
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

function captureLeaseCalls(broker) {
  const claimed = []
  const acknowledgements = []
  const pull = broker.store.pull.bind(broker.store)
  const ack = broker.store.ack.bind(broker.store)
  broker.store.pull = (...args) => {
    const messages = pull(...args)
    claimed.push(...messages)
    return messages
  }
  broker.store.ack = (...args) => {
    acknowledgements.push(args)
    return ack(...args)
  }
  return { claimed, acknowledgements }
}

test('standalone relay-agent answers a request with a mock backend', async () => {
  const result = await runHarness()
  assert.equal(result.status, 0, `harness failed (${result.status})\n${result.stdout}\n${result.stderr}`)
  assert.ok(result.stdout.includes('OK'), result.stdout)
}, { timeout: 60000 })

test('backend command parsing preserves quoted paths, spaces, and empty arguments', () => {
  const legacy = String.raw`node "C:\Work Folder\backend.mjs" "argument with spaces" ""`
  assert.deepEqual(parseLegacyCommand(legacy), [
    'node',
    String.raw`C:\Work Folder\backend.mjs`,
    'argument with spaces',
    '',
  ])
  assert.deepEqual(parseBackendArgv(JSON.stringify(['node', 'path with spaces/backend.mjs', '', 'final']), 'test backend_argv'), [
    'node',
    'path with spaces/backend.mjs',
    '',
    'final',
  ])
  assert.throws(() => parseLegacyCommand('node backend.mjs; echo unsafe'), /migrate to --backend-argv JSON array/)
  assert.throws(() => parseLegacyCommand('node "unterminated'), /migrate to --backend-argv JSON array/)
})

test('relay-agent passes structured backend argv and cwd without re-splitting', async () => {
  const broker = await startBroker({
    secret: TEST_SECRET,
    agents: {
      alpha: { allowedReadTargets: ['codex'] },
      codex: {},
    },
  })
  let worker = null
  try {
    const workspace = join(broker.dir, 'workspace with spaces')
    const backendDir = join(broker.dir, 'backend directory with spaces')
    const backend = join(backendDir, 'argv backend.mjs')
    mkdirSync(workspace, { recursive: true })
    mkdirSync(backendDir, { recursive: true })
    writeFileSync(backend, [
      'process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), workspace: process.env.RELAY_WORKSPACE }))',
      '',
    ].join('\n'), 'utf8')
    const shellMarker = join(broker.dir, 'argv-shell-marker')
    const expectedArgs = [
      'argument with spaces',
      '',
      'quote"value',
      String.raw`C:\work\path`,
      `$(touch ${shellMarker})`,
      `; touch ${shellMarker}`,
    ]
    worker = launchRelayAgent([
      '--agent', 'codex',
      '--broker', broker.endpoint,
      '--secret', TEST_SECRET,
      '--backend-argv', JSON.stringify([process.execPath, backend, ...expectedArgs]),
      '--cwd', workspace,
      '--once',
      '--max-tasks', '1',
      '--wait-seconds', '1',
    ])
    await waitForLog(worker, 'joined circle')
    const alpha = new RelayClientV2({ endpoint: broker.endpoint, agent: 'alpha', secret: TEST_SECRET })
    const sent = await alpha.sendRequestDetailed({
      target: 'codex',
      body: 'structured argv test',
      sessionRef: 'alpha',
      idempotencyKey: 'relay-agent:argv:1',
      ttlSeconds: 3600,
      executionMode: 'read',
    })
    const result = await waitForClose(worker, 5000)
    const status = (await alpha.status([sent.message_id]))[0]
    const replies = await alpha.pull({ limit: 5 })
    const reply = replies.find((message) => message.kind === 'reply' && message.parent_id === sent.message_id)
    const payload = JSON.parse(reply?.body || '{}')

    assert.equal(result.status, 0, `structured argv worker failed\n${worker.logs}`)
    assert.equal(status?.status, 'completed', `structured argv task was not completed\n${JSON.stringify(status)}`)
    assert.deepEqual(payload.argv, expectedArgs)
    assert.equal(realpathSync(payload.cwd), realpathSync(workspace))
    assert.equal(payload.workspace, workspace)
    assert.equal(existsSync(shellMarker), false, 'structured argv must never invoke a shell')
  } finally {
    await stopRelayAgent(worker)
    await broker.stop()
  }
}, { timeout: 15000 })

test('relay-agent acks a non-request with the pulled lease token', async () => {
  const broker = await startBroker({
    secret: TEST_SECRET,
    agents: { alpha: {}, codex: {} },
  })
  const calls = captureLeaseCalls(broker)
  let worker = null
  try {
    worker = launchRelayAgent([
      '--agent', 'codex',
      '--broker', broker.endpoint,
      '--secret', TEST_SECRET,
      '--backend-argv', JSON.stringify([process.execPath, '-e', '']),
      '--cwd', broker.dir,
      '--once',
      '--max-tasks', '1',
      '--wait-seconds', '5',
    ])
    await waitForLog(worker, 'joined circle')
    const codex = new RelayClientV2({ endpoint: broker.endpoint, agent: 'codex', secret: TEST_SECRET })
    const alpha = new RelayClientV2({ endpoint: broker.endpoint, agent: 'alpha', secret: TEST_SECRET })
    const request = await codex.sendRequestDetailed({
      target: 'alpha', body: 'create a reply for the worker inbox', sessionRef: 'codex',
      idempotencyKey: 'relay-agent:non-request:request', ttlSeconds: 3600, executionMode: 'read',
    })
    const incoming = (await alpha.pull({ limit: 1 }))[0]
    const replyId = await alpha.sendReply(incoming, 'reply for codex worker', `reply:${request.message_id}`)
    const result = await waitForClose(worker, 5000)
    const claim = calls.claimed.find((message) => message.message_id === replyId)
    const acknowledgement = calls.acknowledgements.find((args) => args[0] === replyId)

    assert.equal(result.status, 0, `non-request worker failed\n${worker.logs}`)
    assert.ok(claim?.lease_token, `reply claim did not include a lease token\n${JSON.stringify(calls.claimed)}`)
    assert.equal(acknowledgement?.[2], 'completed')
    assert.equal(acknowledgement?.[5], claim.lease_token)
  } finally {
    await stopRelayAgent(worker)
    await broker.stop()
  }
}, { timeout: 15000 })

test('relay-agent retries a workspace lock conflict with the pulled lease token', async () => {
  const broker = await startBroker({
    secret: TEST_SECRET,
    agents: { alpha: { allowedWriteTargets: ['codex'] }, codex: {} },
  })
  const calls = captureLeaseCalls(broker)
  const workspace = join(broker.dir, 'locked-workspace')
  const lockRoot = join(broker.dir, 'locks')
  mkdirSync(workspace, { recursive: true })
  const held = WorkspaceLease.tryAcquire(lockRoot, workspace, 'test-lock-holder').lease
  assert.ok(held)
  let worker = null
  try {
    worker = launchRelayAgent([
      '--agent', 'codex',
      '--broker', broker.endpoint,
      '--secret', TEST_SECRET,
      '--backend-argv', JSON.stringify([process.execPath, '-e', '']),
      '--cwd', workspace,
      '--lock-root', lockRoot,
      '--once',
      '--max-tasks', '1',
      '--wait-seconds', '5',
    ])
    await waitForLog(worker, 'joined circle')
    const alpha = new RelayClientV2({ endpoint: broker.endpoint, agent: 'alpha', secret: TEST_SECRET })
    const sent = await alpha.sendRequestDetailed({
      target: 'codex', body: 'write while another agent owns the workspace', sessionRef: 'alpha',
      idempotencyKey: 'relay-agent:lock-conflict:1', ttlSeconds: 3600, executionMode: 'write',
    })
    const result = await waitForClose(worker, 5000)
    const claim = calls.claimed.find((message) => message.message_id === sent.message_id)
    const acknowledgement = calls.acknowledgements.find((args) => args[0] === sent.message_id)
    const status = (await alpha.status([sent.message_id]))[0]

    assert.equal(result.status, 0, `lock-conflict worker failed\n${worker.logs}`)
    assert.ok(claim?.lease_token, `lock-conflict claim did not include a lease token\n${JSON.stringify(calls.claimed)}`)
    assert.equal(acknowledgement?.[2], 'retry')
    assert.equal(acknowledgement?.[3], 'workspace locked by another writer')
    assert.equal(acknowledgement?.[5], claim.lease_token)
    assert.equal(status?.status, 'queued')
  } finally {
    held.release()
    await stopRelayAgent(worker)
    await broker.stop()
  }
}, { timeout: 15000 })

test('relay-agent retries an ordinary backend failure with the pulled lease token', async () => {
  const broker = await startBroker({
    secret: TEST_SECRET,
    maxAttempts: 3,
    agents: { alpha: { allowedReadTargets: ['codex'] }, codex: {} },
  })
  const calls = captureLeaseCalls(broker)
  let worker = null
  try {
    const workspace = join(broker.dir, 'backend-failure-workspace')
    const backend = join(broker.dir, 'failing-backend.mjs')
    mkdirSync(workspace, { recursive: true })
    writeFileSync(backend, "process.stderr.write('synthetic backend failure'); process.exit(7)\n", 'utf8')
    worker = launchRelayAgent([
      '--agent', 'codex',
      '--broker', broker.endpoint,
      '--secret', TEST_SECRET,
      '--backend-argv', JSON.stringify([process.execPath, backend]),
      '--cwd', workspace,
      '--once',
      '--max-tasks', '1',
      '--wait-seconds', '5',
    ])
    await waitForLog(worker, 'joined circle')
    const alpha = new RelayClientV2({ endpoint: broker.endpoint, agent: 'alpha', secret: TEST_SECRET })
    const sent = await alpha.sendRequestDetailed({
      target: 'codex', body: 'ordinary backend failure', sessionRef: 'alpha',
      idempotencyKey: 'relay-agent:backend-failure:1', ttlSeconds: 3600, executionMode: 'read',
    })
    const result = await waitForClose(worker, 5000)
    const status = (await alpha.status([sent.message_id]))[0]
    const replies = (await alpha.pull({ limit: 5 })).filter((message) => message.kind === 'reply')
    const claim = calls.claimed.find((message) => message.message_id === sent.message_id)
    const acknowledgements = calls.acknowledgements.filter((args) => args[0] === sent.message_id)

    assert.equal(result.status, 0, `backend failure worker failed\n${worker.logs}`)
    assert.equal(status?.status, 'queued')
    assert.equal(status?.attempts, 1)
    assert.equal(replies.length, 0)
    assert.equal(acknowledgements.length, 1)
    assert.equal(acknowledgements[0][2], 'retry')
    assert.match(acknowledgements[0][3], /synthetic backend failure/)
    assert.equal(acknowledgements[0][5], claim?.lease_token)
  } finally {
    await stopRelayAgent(worker)
    await broker.stop()
  }
}, { timeout: 15000 })

test('relay-agent makes lease renewal failure visible and still completes with the lease token', async () => {
  const broker = await startBroker({
    secret: TEST_SECRET,
    leaseSeconds: 15,
    agents: { alpha: { allowedReadTargets: ['codex'] }, codex: {} },
  })
  const originalRenewLease = broker.store.renewLease.bind(broker.store)
  let renewCalls = 0
  broker.store.renewLease = (...args) => {
    renewCalls += 1
    if (renewCalls <= 2) throw new Error('synthetic renewal failure')
    return originalRenewLease(...args)
  }
  const calls = captureLeaseCalls(broker)
  let worker = null
  try {
    const workspace = join(broker.dir, 'renew-workspace')
    mkdirSync(workspace, { recursive: true })
    const backend = join(broker.dir, 'renew-failure-backend.mjs')
    writeFileSync(backend, "setTimeout(() => process.stdout.write('renewal failure was visible'), 800)\n", 'utf8')
    worker = launchRelayAgent([
      '--agent', 'codex',
      '--broker', broker.endpoint,
      '--secret', TEST_SECRET,
      '--backend-argv', JSON.stringify([process.execPath, backend]),
      '--cwd', workspace,
      '--lease-seconds', '15',
      '--lease-renew-interval-ms', '100',
      '--task-timeout-ms', '5000',
      '--once',
      '--max-tasks', '1',
      '--wait-seconds', '5',
    ])
    await waitForLog(worker, 'joined circle')
    const alpha = new RelayClientV2({ endpoint: broker.endpoint, agent: 'alpha', secret: TEST_SECRET })
    const sent = await alpha.sendRequestDetailed({
      target: 'codex', body: 'renewal failure visibility test', sessionRef: 'alpha',
      idempotencyKey: 'relay-agent:renew-failure:1', ttlSeconds: 3600, executionMode: 'read',
    })
    const result = await waitForClose(worker, 7000)
    const status = (await alpha.status([sent.message_id]))[0]
    const replies = await alpha.pull({ limit: 5 })
    const reply = replies.find((message) => message.kind === 'reply' && message.parent_id === sent.message_id)
    const acknowledgement = calls.acknowledgements.find((args) => args[0] === sent.message_id)

    assert.equal(result.status, 0, `renewal failure worker failed\n${worker.logs}`)
    assert.ok(renewCalls >= 3)
    assert.match(worker.logs, /lease renewal failed for .*busy.*retrying/)
    assert.equal(worker.logs.match(/lease renewal failed for /g)?.length, 1)
    assert.doesNotMatch(worker.logs, /synthetic renewal failure|lease renewal ended/)
    assert.equal(status?.status, 'completed')
    assert.equal(reply?.body, 'renewal failure was visible')
    assert.equal(acknowledgement?.[2], 'completed')
    assert.equal(acknowledgement?.[5], calls.claimed.find((message) => message.message_id === sent.message_id)?.lease_token)
    assert.equal(calls.acknowledgements.filter((args) => args[0] === sent.message_id).length, 1)
  } finally {
    await stopRelayAgent(worker)
    await broker.stop()
  }
}, { timeout: 20000 })

test('relay-agent stops submitting after lease renewal failure', async () => {
  const broker = await startBroker({
    secret: TEST_SECRET,
    leaseSeconds: 15,
    maxAttempts: 3,
    agents: { alpha: { allowedReadTargets: ['codex'] }, codex: {} },
  })
  let renewCalls = 0
  broker.store.renewLease = () => {
    renewCalls += 1
    throw new Error('lease is no longer active')
  }
  const calls = captureLeaseCalls(broker)
  let worker = null
  try {
    const workspace = join(broker.dir, 'lease-lost-workspace')
    const backend = join(broker.dir, 'lease-lost-backend.mjs')
    mkdirSync(workspace, { recursive: true })
    writeFileSync(backend, "setTimeout(() => process.stdout.write('must not be submitted'), 4000)\n", 'utf8')
    worker = launchRelayAgent([
      '--agent', 'codex',
      '--broker', broker.endpoint,
      '--secret', TEST_SECRET,
      '--backend-argv', JSON.stringify([process.execPath, backend]),
      '--cwd', workspace,
      '--lease-seconds', '15',
      '--lease-renew-interval-ms', '100',
      '--task-timeout-ms', '10000',
      '--once',
      '--max-tasks', '1',
      '--wait-seconds', '5',
    ])
    await waitForLog(worker, 'joined circle')
    const alpha = new RelayClientV2({ endpoint: broker.endpoint, agent: 'alpha', secret: TEST_SECRET })
    const sent = await alpha.sendRequestDetailed({
      target: 'codex', body: 'lease loss must suppress reply', sessionRef: 'alpha',
      idempotencyKey: 'relay-agent:lease-lost:1', ttlSeconds: 3600, executionMode: 'read',
    })
    const result = await waitForClose(worker, 5000)
    const status = (await alpha.status([sent.message_id]))[0]
    const replies = (await alpha.pull({ limit: 5 })).filter((message) => message.kind === 'reply')
    const claim = calls.claimed.find((message) => message.message_id === sent.message_id)
    const acknowledgements = calls.acknowledgements.filter((args) => args[0] === sent.message_id)

    assert.equal(result.status, 0, `lease-loss worker failed\n${worker.logs}`)
    assert.equal(renewCalls, 1)
    assert.match(worker.logs, /lease renewal ended for .*lease_mismatch.*lease is no longer active/)
    assert.equal(worker.logs.match(/lease renewal ended for /g)?.length, 1)
    assert.doesNotMatch(worker.logs, /internal broker error|lease renewal failed for /)
    assert.equal(status?.status, 'queued')
    assert.equal(replies.length, 0)
    assert.equal(acknowledgements.length, 1)
    assert.equal(acknowledgements[0][2], 'retry')
    assert.match(acknowledgements[0][3], /lease renewal failed/)
    assert.equal(acknowledgements[0][5], claim?.lease_token)
  } finally {
    await stopRelayAgent(worker)
    await broker.stop()
  }
}, { timeout: 15000 })

test('relay-agent exits non-zero when a stale lease rejects completion ack', async () => {
  const broker = await startBroker({
    secret: TEST_SECRET,
    agents: { alpha: { allowedReadTargets: ['codex'] }, codex: {} },
  })
  const calls = captureLeaseCalls(broker)
  broker.store.ack = (...args) => {
    calls.acknowledgements.push(args)
    const error = new Error('forced stale lease')
    error.code = 'lease_mismatch'
    throw error
  }
  let worker = null
  try {
    const workspace = join(broker.dir, 'stale-lease-workspace')
    mkdirSync(workspace, { recursive: true })
    worker = launchRelayAgent([
      '--agent', 'codex',
      '--broker', broker.endpoint,
      '--secret', TEST_SECRET,
      '--backend-argv', JSON.stringify([process.execPath, '-e', "process.stdout.write('stale lease test')"]),
      '--cwd', workspace,
      '--once',
      '--max-tasks', '1',
      '--wait-seconds', '5',
    ])
    await waitForLog(worker, 'joined circle')
    const alpha = new RelayClientV2({ endpoint: broker.endpoint, agent: 'alpha', secret: TEST_SECRET })
    const sent = await alpha.sendRequestDetailed({
      target: 'codex', body: 'force stale completion ack', sessionRef: 'alpha',
      idempotencyKey: 'relay-agent:stale-ack:1', ttlSeconds: 3600, executionMode: 'read',
    })
    const result = await waitForClose(worker, 5000)
    const claim = calls.claimed.find((message) => message.message_id === sent.message_id)
    const status = (await alpha.status([sent.message_id]))[0]

    assert.equal(result.status, 1, `stale ack must fail the once worker\n${worker.logs}`)
    assert.equal(calls.acknowledgements.length, 1, `completion ack failure must not downgrade to retry\n${worker.logs}`)
    assert.equal(calls.acknowledgements[0][2], 'completed')
    assert.equal(calls.acknowledgements[0][5], claim?.lease_token)
    assert.match(worker.logs, /ack completed failed.*lease_mismatch.*lease is no longer active/)
    assert.doesNotMatch(worker.logs, /forced stale lease/)
    assert.notEqual(status?.status, 'completed')
  } finally {
    await stopRelayAgent(worker)
    await broker.stop()
  }
}, { timeout: 15000 })

test('standalone relay-agent times out a hanging backend and exits once with no late reply', async () => {
  const broker = await startBroker({
    secret: TEST_SECRET,
    leaseSeconds: 600,
    maxAttempts: 3,
    agents: {
      alpha: { allowedWriteTargets: ['codex'] },
      codex: {},
    },
  })
  const calls = captureLeaseCalls(broker)
  let worker = null
  try {
    const workspace = join(broker.dir, 'workspace')
    const lockRoot = join(broker.dir, 'locks')
    const backendPidFile = join(broker.dir, 'backend.pid')
    mkdirSync(workspace, { recursive: true })
    const backend = join(broker.dir, 'hang-backend.mjs')
    writeFileSync(backend, [
      "import { writeFileSync } from 'node:fs'",
      `writeFileSync(${JSON.stringify(backendPidFile)}, String(process.pid))`,
      'setInterval(() => {}, 1000)',
      "process.on('SIGTERM', () => process.exit(143))",
      '',
    ].join('\n'), 'utf8')

    worker = launchRelayAgent([
      '--agent', 'codex',
      '--broker', broker.endpoint,
      '--secret', TEST_SECRET,
      '--backend-cmd', `node ${backend}`,
      '--cwd', workspace,
      '--lock-root', lockRoot,
      '--task-timeout-ms', '1000',
      '--once',
      '--max-tasks', '1',
      '--wait-seconds', '5',
    ])
    await waitForLog(worker, 'joined circle')

    const alpha = new RelayClientV2({ endpoint: broker.endpoint, agent: 'alpha', secret: TEST_SECRET })
    const sentAt = Date.now()
    const sent = await alpha.sendRequestDetailed({
      target: 'codex',
      body: 'hang for timeout test',
      sessionRef: 'alpha',
      idempotencyKey: 'relay-agent:timeout:1',
      ttlSeconds: 3600,
      executionMode: 'write',
    })
    const result = await waitForClose(worker, 5000)
    const elapsed = Date.now() - sentAt
    const status = (await alpha.status([sent.message_id]))[0]
    const replies = (await alpha.pull({ limit: 5 })).filter((message) => message.kind === 'reply')
    const locks = existsSync(lockRoot) ? readdirSync(lockRoot) : []
    const claim = calls.claimed.find((message) => message.message_id === sent.message_id)
    const acknowledgement = calls.acknowledgements.find((args) => args[0] === sent.message_id)
    const messageAcknowledgements = calls.acknowledgements.filter((args) => args[0] === sent.message_id)
    const backendPid = Number(readFileSync(backendPidFile, 'utf8'))
    const backendExitDeadline = Date.now() + 2000
    let backendExited = false
    while (Date.now() < backendExitDeadline) {
      try { process.kill(backendPid, 0) } catch { backendExited = true; break }
      await new Promise((resolve) => setTimeout(resolve, 25))
    }

    assert.equal(result.status, 1, `--once must exit non-zero\n${worker.logs}`)
    assert.ok(elapsed < 1500, `timeout path took ${elapsed}ms\n${worker.logs}`)
    assert.equal(status?.status, 'queued', `timed out task must be retried once\n${JSON.stringify(status)}`)
    assert.equal(status?.attempts, 1, `expected one delivery attempt\n${JSON.stringify(status)}`)
    assert.equal(replies.length, 0, `timed out task must not publish a late reply\n${JSON.stringify(replies)}`)
    assert.deepEqual(locks, [], `workspace lock was not released: ${locks.join(', ')}`)
    assert.equal(backendExited, true, `backend child ${backendPid} was not reaped`)
    assert.match(worker.logs, /task timed out; exiting non-zero after retry/)
    assert.equal(messageAcknowledgements.length, 1, `timeout must issue exactly one retry ack\n${worker.logs}`)
    assert.equal(acknowledgement?.[2], 'retry')
    assert.equal(acknowledgement?.[5], claim?.lease_token)
  } finally {
    await stopRelayAgent(worker)
    await broker.stop()
  }
}, { timeout: 15000 })

test('standalone relay-agent renews a long backend task and completes it', async () => {
  const broker = await startBroker({
    secret: TEST_SECRET,
    leaseSeconds: 15,
    maxAttempts: 3,
    agents: {
      alpha: { allowedReadTargets: ['codex'] },
      codex: {},
    },
  })
  const originalRenewLease = broker.store.renewLease.bind(broker.store)
  const calls = captureLeaseCalls(broker)
  let renewCalls = 0
  const renewArguments = []
  broker.store.renewLease = (...args) => {
    renewCalls += 1
    renewArguments.push(args)
    return originalRenewLease(...args)
  }
  let worker = null
  try {
    const workspace = join(broker.dir, 'workspace')
    mkdirSync(workspace, { recursive: true })
    const backend = join(broker.dir, 'long-backend.mjs')
    writeFileSync(backend, "setTimeout(() => process.stdout.write('long task reply'), 16000)\n", 'utf8')
    worker = launchRelayAgent([
      '--agent', 'codex',
      '--broker', broker.endpoint,
      '--secret', TEST_SECRET,
      '--backend-cmd', `node ${backend}`,
      '--cwd', workspace,
      '--lease-seconds', '15',
      '--lease-renew-interval-ms', '200',
      '--task-timeout-ms', '25000',
      '--once',
      '--max-tasks', '1',
      '--wait-seconds', '5',
    ])
    await waitForLog(worker, 'joined circle')
    const alpha = new RelayClientV2({ endpoint: broker.endpoint, agent: 'alpha', secret: TEST_SECRET })
    const sent = await alpha.sendRequestDetailed({
      target: 'codex',
      body: 'long task renewal test',
      sessionRef: 'alpha',
      idempotencyKey: 'relay-agent:renew:1',
      ttlSeconds: 3600,
      executionMode: 'read',
    })
    const result = await waitForClose(worker, 30000)
    const status = (await alpha.status([sent.message_id]))[0]
    const replies = await alpha.pull({ limit: 5 })
    const reply = replies.find((message) => message.kind === 'reply' && message.parent_id === sent.message_id)
    const claim = calls.claimed.find((message) => message.message_id === sent.message_id)
    const acknowledgement = calls.acknowledgements.find((args) => args[0] === sent.message_id)

    assert.equal(result.status, 0, `long task worker failed\n${worker.logs}`)
    assert.ok(renewCalls >= 1, `expected at least one lease renewal, got ${renewCalls}`)
    assert.ok(renewArguments.some((args) => args[0] === sent.message_id && args[2] === claim?.lease_token && args[4] === 15))
    assert.equal(calls.claimed.filter((message) => message.message_id === sent.message_id).length, 1)
    assert.equal(status?.status, 'completed', `long task was not completed\n${JSON.stringify(status)}`)
    assert.equal(reply?.body, 'long task reply', `missing long task reply\n${JSON.stringify(replies)}`)
    assert.equal(acknowledgement?.[2], 'completed')
    assert.equal(acknowledgement?.[5], claim?.lease_token)
    const renewCallsAtClose = renewCalls
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(renewCalls, renewCallsAtClose)
  } finally {
    await stopRelayAgent(worker)
    await broker.stop()
  }
}, { timeout: 40000 })

test('resident relay-agent continues with the next task after a timeout', async () => {
  const broker = await startBroker({
    secret: TEST_SECRET,
    leaseSeconds: 15,
    maxAttempts: 1,
    agents: {
      alpha: { allowedReadTargets: ['codex'] },
      codex: {},
    },
  })
  let worker = null
  try {
    const workspace = join(broker.dir, 'workspace')
    mkdirSync(workspace, { recursive: true })
    const backend = join(broker.dir, 'mixed-backend.mjs')
    writeFileSync(backend, [
      "let input = ''",
      "process.stdin.setEncoding('utf8')",
      "process.stdin.on('data', (chunk) => { input += chunk })",
      "process.stdin.on('end', () => {",
      "  if (input.includes('timeout-first')) {",
      '    setInterval(() => {}, 1000)',
      "    process.on('SIGTERM', () => process.exit(143))",
      "  } else process.stdout.write('second task reply')",
      '})',
      '',
    ].join('\n'), 'utf8')
    worker = launchRelayAgent([
      '--agent', 'codex',
      '--broker', broker.endpoint,
      '--secret', TEST_SECRET,
      '--backend-cmd', `node ${backend}`,
      '--cwd', workspace,
      '--lease-seconds', '15',
      '--lease-renew-interval-ms', '100',
      '--task-timeout-ms', '500',
      '--wait-seconds', '1',
    ])
    await waitForLog(worker, 'joined circle')
    const alpha = new RelayClientV2({ endpoint: broker.endpoint, agent: 'alpha', secret: TEST_SECRET })
    const first = await alpha.sendRequestDetailed({
      target: 'codex',
      body: 'timeout-first',
      sessionRef: 'alpha',
      idempotencyKey: 'relay-agent:resident:1',
      ttlSeconds: 3600,
      executionMode: 'read',
    })
    await waitForStatus(alpha, first.message_id, (message) => message?.status === 'leased' || message?.status === 'failed')
    const second = await alpha.sendRequestDetailed({
      target: 'codex',
      body: 'continue-second',
      sessionRef: 'alpha',
      idempotencyKey: 'relay-agent:resident:2',
      ttlSeconds: 3600,
      executionMode: 'read',
    })
    const secondStatus = await waitForStatus(alpha, second.message_id, (message) => message?.status === 'completed', 7000)
    const replies = await alpha.pull({ limit: 10 })
    const reply = replies.find((message) => message.kind === 'reply' && message.parent_id === second.message_id)
    const firstStatus = (await alpha.status([first.message_id]))[0]

    assert.equal(firstStatus?.status, 'failed', `first timeout should be terminal with maxAttempts=1\n${JSON.stringify(firstStatus)}`)
    assert.equal(secondStatus.status, 'completed')
    assert.equal(reply?.body, 'second task reply', `resident worker did not answer next task\n${JSON.stringify(replies)}`)
  } finally {
    await stopRelayAgent(worker)
    await broker.stop()
  }
}, { timeout: 20000 })
