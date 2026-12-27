import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, cpSync, writeFileSync, mkdirSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setImmediate as flush } from 'node:timers/promises'
import { createV2Store } from '../broker/src/store-v2.js'
import { createInboxWorker } from '../lib/inbox-worker.js'
import { createMessageHandlers } from '../lib/message-handlers.js'
import { createSessionManager } from '../lib/session-manager.js'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

async function loadRelayTools(context) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-tools-harness-'))
  context.after(() => rmSync(dir, { recursive: true, force: true }))
  cpSync(join(repoRoot, 'lib'), join(dir, 'lib'), { recursive: true })
  const stub = join(dir, 'node_modules', '@deepseek-ai', 'dsh-tools')
  mkdirSync(stub, { recursive: true })
  cpSync(join(repoRoot, 'test-fixtures', 'dsh-tools-stub', 'index.js'), join(stub, 'index.js'))
  writeFileSync(join(stub, 'package.json'), JSON.stringify({ type: 'module', main: 'index.js' }))
  return (await import(pathToFileURL(join(dir, 'lib', 'relay-tools.js')))).createRelayTools
}

test('plugin modules import without a host package and report a clear apply error', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-no-host-'))
  const previousError = console.error
  const errors = []
  const cleanups = []
  try {
    cpSync(join(repoRoot, 'lib'), join(dir, 'lib'), { recursive: true })
    const index = await import(pathToFileURL(join(dir, 'lib', 'index.js')).href + '?no-host')
    const relayTools = await import(pathToFileURL(join(dir, 'lib', 'relay-tools.js')).href + '?no-host')
    assert.equal(typeof index.apply, 'function')
    assert.equal(typeof relayTools.createRelayTools, 'function')
    console.error = (...args) => errors.push(args.join(' '))
    const applied = index.apply({
      agents: { get: () => null, list: () => [], create: async () => null, resume: async () => null },
      tools: { register: () => () => {} },
      systemPrompt: { section: () => () => {} },
      webServer: { register: () => () => {} },
      effect: (factory) => { cleanups.push(factory()); return () => {} },
      get: () => null,
    }, { secret: 'x1', manageBroker: false })
    await applied.ready
    assert.ok(errors.some((line) => line.includes('requires the DSH host package') && line.includes('@deepseek-ai/dsh-tools')))
  } finally {
    for (const cleanup of cleanups) { try { cleanup?.() } catch {} }
    console.error = previousError
    rmSync(dir, { recursive: true, force: true })
  }
})

test('relay send reuses an explicit idempotency key without rebinding its route', async (context) => {
  const createRelayTools = await loadRelayTools(context)
  const calls = []
  const ids = new Map()
  const routes = new Map()
  const client = {
    async sendRequest(request) {
      calls.push(request)
      if (!ids.has(request.idempotencyKey)) ids.set(request.idempotencyKey, `m${ids.size + 1}`)
      return ids.get(request.idempotencyKey)
    },
  }
  const tools = createRelayTools({
    cfg: { agent: 'x1', circleMembers: [] },
    getClient: () => client,
    notConfigured: () => ({ ok: false }),
    getReceipts: () => null,
    getRoutes: () => routes,
  })
  const send = tools.toolDefs.find((definition) => definition.name === 'agent_relay_send')
  assert.equal(send.parameters.idempotency_key.type, 'string')

  const first = await send.execute({ target: 'x2', message: 'x3', idempotency_key: 'x4' }, { agent: { id: 'x5' } })
  const replay = await send.execute({ target: 'x2', message: 'x6', idempotency_key: 'x4' }, { agent: { id: 'x7' } })
  assert.equal(calls[0].idempotencyKey, 'x4')
  assert.equal(calls[1].idempotencyKey, 'x4')
  assert.equal(calls[1].body, 'x6')
  assert.equal(replay.message_id, first.message_id)
  assert.equal(routes.get(first.message_id).session_id, 'x5')

  const independent = await send.execute({ target: 'x2', message: 'x3' }, { agent: { id: 'x5' } })
  const otherIndependent = await send.execute({ target: 'x2', message: 'x3' }, { agent: { id: 'x5' } })
  assert.notEqual(calls[2].idempotencyKey, calls[3].idempotencyKey)
  assert.notEqual(independent.message_id, otherIndependent.message_id)
})

function deliveryHarness({ runRelayTurn = async () => 'answer', ackError } = {}) {
  const acks = []
  const logs = []
  const replies = []
  const steered = []
  const receipts = new Map()
  const routes = new Map([['parent', { session_id: 'local' }]])
  const agents = new Map([['local', { steer: (message) => steered.push(message) }]])
  const client = {
    async sendReply(message, body) { replies.push([message.message_id, body]) },
    async ack(...args) {
      acks.push(args)
      if (ackError) throw ackError
    },
  }
  const { handleMessage } = createMessageHandlers({
    ctx: { agents }, diag: (line) => logs.push(line), getClient: () => client,
    getReceipts: () => receipts, getRoutes: () => routes, sessionManager: { runRelayTurn },
  })
  return { handleMessage, client, acks, logs, replies, steered, receipts, routes, agents }
}

function leaseHarness(context, runRelayTurn, messages = []) {
  context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_000_000 })
  const harness = deliveryHarness({ runRelayTurn })
  harness.client.pull = async () => messages.splice(0)
  const worker = createInboxWorker({
    cfg: { fastPollSeconds: 1, longPollSeconds: 0, idleAfterSeconds: 3600, leaseSeconds: 15 },
    diag: (line) => harness.logs.push(line), getClient: () => harness.client,
    handleMessage: harness.handleMessage, isStopping: () => false,
  })
  context.after(() => worker.stop())
  worker.scheduleNextPoll()
  async function advance(ms) {
    context.mock.timers.tick(ms)
    await flush()
  }
  return { ...harness, worker, advance }
}

test('short leases protect a long turn and its queued batch mate from a competing pull', async (context) => {
  const store = createV2Store({ persist: false })
  context.after(() => store.close())
  const now = () => Date.now() / 1000
  const turn = Promise.withResolvers()
  const turns = []
  const renewals = []
  const { client, advance, replies } = leaseHarness(context, (message) => {
    turns.push(message.message_id)
    return message.message_id === 'first' ? turn.promise : 'second answer'
  })
  for (const id of ['first', 'second']) {
    store.create({
      message_id: id, root_id: id, kind: 'request', origin: 'peer', target: 'local',
      created_at: now(), expires_at: now() + 600,
    }, id)
  }
  client.pull = async (options) => store.pull('local', now(), options)
  client.renewLease = async (id, token, seconds) => {
    renewals.push([id, seconds])
    return store.renewLease(id, 'local', token, now(), seconds)
  }
  client.ack = async (id, outcome, error, token) => store.ack(id, 'local', outcome, error, now(), token)
  await advance(1000)
  assert.equal(store.get('first').lease_until, now() + 15)
  for (let step = 0; step < 4; step += 1) await advance(5000)
  assert.deepEqual(turns, ['first'])
  assert.equal(store.pull('local', now()).length, 0)
  for (const id of ['first', 'second']) {
    assert.equal(renewals.filter(([name, seconds]) => name === id && seconds === 15).length, 4)
  }
  turn.resolve('first answer')
  await advance(0)
  await advance(20000)
  assert.deepEqual(turns, ['first', 'second'])
  assert.deepEqual(replies, [['first', 'first answer'], ['second', 'second answer']])
  assert.equal(renewals.length, 8)
  for (const id of turns) {
    assert.equal(store.get(id).attempts, 1)
    assert.equal(store.get(id).status, 'completed')
  }
})

test('renewal follows each remaining lease and fences failed active and queued deliveries', async (context) => {
  const turn = Promise.withResolvers()
  const { client, advance, worker, logs, receipts, replies, steered, acks } = leaseHarness(context, () => turn.promise)
  const renewals = []
  const batch = [
    { message_id: 'active', kind: 'request', lease_token: 'fake-active' },
    { message_id: 'queued', kind: 'reply', parent_id: 'parent', lease_token: 'fake-queued' },
  ]
  client.pull = async () => batch.splice(0).map((message) => ({ ...message, lease_until: Date.now() / 1000 + 9 }))
  client.renewLease = async (id, token, seconds) => {
    renewals.push([id, token, seconds])
    if (id === 'active' && renewals.length === 1) return Date.now() / 1000 + 6
    throw new Error(`rejected ${token}`)
  }
  await advance(1000)
  await advance(2999)
  assert.equal(renewals.length, 0)
  await advance(1)
  assert.deepEqual(renewals, [['active', 'fake-active', 15], ['queued', 'fake-queued', 15]])
  await advance(2000)
  assert.equal(renewals.length, 3)
  turn.resolve('late answer')
  await advance(0)
  await advance(30000)
  assert.equal(renewals.length, 3)
  assert.equal(receipts.size, 0)
  assert.deepEqual([replies, steered, acks], [[], [], []])
  assert.match(worker.getLastError(), /active.*renew.*fail/i)
  assert.ok(logs.some((line) => /queued.*renew.*fail/i.test(line)))
  assert.doesNotMatch([worker.getLastError(), ...logs].join(' '), /fake-/)
})

test('a pending renewal gates the result until expiry and cannot revive a lost lease', async (context) => {
  const turn = Promise.withResolvers()
  const renewal = Promise.withResolvers()
  const { client, advance, worker, receipts, replies, acks } = leaseHarness(context, () => turn.promise, [
    { kind: 'request', message_id: 'slow', lease_token: 'fake-slow' },
  ])
  let renewals = 0
  client.renewLease = () => { renewals += 1; return renewal.promise }
  await advance(1000)
  await advance(5000)
  turn.resolve('late answer')
  await advance(0)
  assert.equal(receipts.size, 0)
  assert.deepEqual([replies, acks], [[], []])
  await advance(10000)
  assert.match(worker.getLastError(), /slow.*renewal timed out/)
  renewal.resolve(Date.now() / 1000 + 15)
  await advance(0)
  await advance(30000)
  assert.equal(renewals, 1)
  assert.equal(receipts.size, 0)
  assert.deepEqual([replies, acks], [[], []])
})

test('stopping with renewals in flight silences the entire batch and late failures', async (context) => {
  const turn = Promise.withResolvers()
  const renewal = Promise.withResolvers()
  const { client, advance, worker, replies, steered, acks, logs } = leaseHarness(context, () => turn.promise, [
    { kind: 'request', message_id: 'busy', lease_token: 'fake-busy' },
    { kind: 'reply', message_id: 'next', parent_id: 'parent', lease_token: 'fake-next' },
  ])
  let renewals = 0
  client.renewLease = () => { renewals += 1; return renewal.promise }
  await advance(1000)
  await advance(5000)
  assert.equal(renewals, 2)
  worker.stop()
  turn.reject(new Error('late failure'))
  renewal.resolve(Date.now() / 1000 + 15)
  await advance(0)
  await advance(30000)
  assert.equal(renewals, 2)
  assert.deepEqual([replies, steered, acks, logs], [[], [], [], []])
})

test('lost leases block host followup after session creation; legacy deliveries still settle', async (context) => {
  const created = Promise.withResolvers()
  let followups = 0
  const manager = createSessionManager({
    ctx: { agents: { get: () => null, create: () => created.promise }, get: () => null },
    cfg: { cwd: '.' }, diag: () => {}, isStopping: () => false,
  })
  const { client, advance, worker, logs, replies, acks } = leaseHarness(context, manager.runRelayTurn, [
    { kind: 'request', message_id: 'expired', lease_token: 'fake-old', lease_until: 1 },
    { kind: 'request', message_id: 'starting', lease_token: 'fake-start' },
    { kind: 'other', message_id: 'old-legacy', lease_until: 1 },
    { kind: 'other', message_id: 'legacy' },
  ])
  client.renewLease = async () => null
  await advance(1000)
  await advance(5000)
  created.resolve({ agent: { session: { seq: 0 }, followup() { followups += 1 } } })
  await advance(0)
  assert.equal(followups, 0)
  assert.ok(logs.some((line) => /expired.*lease lost/.test(line)))
  assert.match(worker.getLastError(), /starting.*invalid deadline/)
  assert.deepEqual(replies, [])
  assert.deepEqual(acks, [['legacy', 'completed', undefined, '']])
})

test('request success and receipt replay acknowledge their respective delivery leases', async () => {
  let turns = 0
  const { handleMessage, client, acks, replies } = deliveryHarness({ runRelayTurn: async () => `turn ${++turns}` })
  const request = { kind: 'request', message_id: 'task' }
  await handleMessage({ ...request, lease_token: 'fake-original' })
  await handleMessage({ ...request, lease_token: 'fake-replay' })
  client.sendReply = async () => { throw new Error('replay failed') }
  await handleMessage({ ...request, lease_token: 'fake-replay-failure' })
  assert.equal(turns, 1)
  assert.deepEqual(replies, [['task', 'turn 1'], ['task', 'turn 1']])
  assert.deepEqual(acks, [
    ['task', 'completed', undefined, 'fake-original'],
    ['task', 'completed', undefined, 'fake-replay'],
    ['task', 'retry', 'replay failed', 'fake-replay-failure'],
  ])
})

test('a duplicate of the same in-flight lease leaves settlement to the original turn', async () => {
  const turn = Promise.withResolvers()
  const { handleMessage, acks, replies } = deliveryHarness({ runRelayTurn: () => turn.promise })
  const request = { kind: 'request', message_id: 'busy', lease_token: 'fake-active' }
  const original = handleMessage(request)
  await handleMessage(request)
  assert.deepEqual(acks, [])
  turn.resolve('done')
  await original
  assert.deepEqual(replies, [['busy', 'done']])
  assert.deepEqual(acks, [['busy', 'completed', undefined, 'fake-active']])
})

test('a new in-flight lease retries only the redelivery and fences the stale turn', async () => {
  for (const failed of [false, true]) {
    const turn = Promise.withResolvers()
    const { handleMessage, acks, replies } = deliveryHarness({ runRelayTurn: () => turn.promise })
    const request = { kind: 'request', message_id: 'busy' }
    const original = handleMessage({ ...request, lease_token: 'fake-stale' })
    await handleMessage({ ...request, lease_token: 'fake-redelivery' })
    if (failed) turn.reject(new Error('late failure'))
    else turn.resolve('late answer')
    await original
    assert.deepEqual(acks, [['busy', 'retry', 'request already in flight', 'fake-redelivery']])
    assert.deepEqual(replies, [])
  }
})

test('a failed request retries with its delivery lease and a bounded reason', async () => {
  const { handleMessage, acks } = deliveryHarness({
    runRelayTurn: async () => { throw new Error('failure'.repeat(50)) },
  })
  await handleMessage({ kind: 'request', message_id: 'failed', lease_token: 'fake-failure' })
  assert.deepEqual(acks, [['failed', 'retry', 'failure'.repeat(50).slice(0, 300), 'fake-failure']])
})

test('a reply write failure replays the durable receipt on the next lease', async () => {
  let turns = 0
  const { handleMessage, client, acks, replies, receipts } = deliveryHarness({
    runRelayTurn: async () => { turns += 1; return 'x2' },
  })
  let fail = true
  client.sendReply = async (message, body) => {
    if (fail) {
      fail = false
      throw new Error('x2')
    }
    replies.push([message.message_id, body])
  }

  await handleMessage({ kind: 'request', message_id: 'x1', lease_token: 'x2' })
  assert.equal(turns, 1)
  assert.equal(receipts.get('x1').status, 'completed')
  assert.equal(acks[0][1], 'retry')
  assert.equal(acks[0][3], 'x2')

  await handleMessage({ kind: 'request', message_id: 'x1', lease_token: 'x1' })
  assert.equal(turns, 1)
  assert.deepEqual(replies, [['x1', 'x2']])
  assert.deepEqual(acks[1], ['x1', 'completed', undefined, 'x1'])
})

test('reply and fallback delivery branches each pass their own lease', async () => {
  const { handleMessage, acks, steered } = deliveryHarness()
  await handleMessage({ kind: 'reply', message_id: 'reply', parent_id: 'parent', lease_token: 'fake-reply' })
  await handleMessage({ kind: 'other', message_id: 'other', lease_token: 'fake-other' })
  await handleMessage({ kind: 'other', message_id: 'legacy' })
  assert.equal(steered.length, 1)
  assert.deepEqual(acks, [
    ['reply', 'completed', undefined, 'fake-reply'],
    ['other', 'completed', undefined, 'fake-other'],
    ['legacy', 'completed', undefined, ''],
  ])
})

const replyDelivery = {
  kind: 'reply', message_id: 'reply', parent_id: 'parent', origin: 'peer', body: 'x2', lease_token: 'x1',
}

for (const [scenario, setup, reason] of [
  ['missing route', ({ routes }) => routes.clear(), 'reply route missing'],
  ['missing session', ({ agents }) => agents.clear(), 'reply session unavailable'],
  ['throwing steer', ({ agents }) => agents.set('local', { steer() { throw new Error('x2') } }), 'reply steer failed'],
  ['rejecting steer', ({ agents }) => agents.set('local', { async steer() { throw new Error('x2') } }), 'reply steer failed'],
]) {
  test(`undelivered reply: ${scenario} retries once and keeps a safe last error`, async (context) => {
    const messages = [replyDelivery]
    const harness = leaseHarness(context, undefined, messages)
    const route = harness.routes.get('parent')
    const agent = harness.agents.get('local')
    setup(harness)
    await harness.advance(1000)
    assert.deepEqual(harness.acks, [['reply', 'retry', reason, 'x1']])
    assert.equal(harness.steered.length, 0)
    assert.equal(harness.worker.getLastError(), `message reply handling failed: ${reason}`)
    assert.doesNotMatch(harness.logs.join(' '), /x1|x2/)

    harness.routes.set('parent', route)
    harness.agents.set('local', agent)
    messages.push({ ...replyDelivery, lease_token: 'x3' })
    await harness.advance(1000)
    assert.equal(harness.steered.length, 1)
    assert.deepEqual(harness.acks.slice(1), [['reply', 'completed', undefined, 'x3']])
    assert.equal(harness.worker.getLastError(), null)
  })
}

for (const result of ['resolve', 'reject']) {
  test(`a pending reply steer cannot settle after lease loss (${result})`, async (context) => {
    const steering = Promise.withResolvers()
    const { agents, client, advance, acks, worker } = leaseHarness(context, undefined, [replyDelivery])
    agents.set('local', { steer: () => steering.promise })
    client.renewLease = async () => { throw new Error('x3') }
    await advance(1000)
    assert.equal(acks.length, 0)
    await advance(5000)
    if (result === 'resolve') steering.resolve()
    else steering.reject(new Error('x2'))
    await advance(0)
    assert.match(worker.getLastError(), /reply.*lease lost/)
    assert.equal(acks.length, 0)
  })
}

test('a rejected lease acknowledgement is reported without a second settlement', async () => {
  const { handleMessage, acks, logs } = deliveryHarness({ ackError: new Error('rejected fake-rejected') })
  await handleMessage({ kind: 'request', message_id: 'rejected', lease_token: 'fake-rejected' })
  assert.deepEqual(acks, [['rejected', 'completed', undefined, 'fake-rejected']])
  assert.ok(logs.some((line) => line.includes('ack') && line.includes('failed')))
  assert.ok(!logs.some((line) => line.includes('fake-rejected')))
})

/**
 * Assemble a self-contained temp dir (lib/ + broker/ + a stub dsh-tools
 * package + the harness script) and run it as a subprocess. The plugin's
 * `@deepseek-ai/dsh-tools` import is resolved inside the temp dir, so the stub
 * never touches the repo's node_modules. This exercises the plugin end-to-end
 * against a real broker with a mocked dsh host.
 */
function runHarness() {
  return new Promise((resolve) => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-plugin-harness-'))
    try {
      // lib/ + broker/ + fixtures
      cpSync(join(repoRoot, 'lib'), join(dir, 'lib'), { recursive: true })
      cpSync(join(repoRoot, 'broker'), join(dir, 'broker'), { recursive: true })
      // stub dsh-tools so lib/index.js can import it
      const stubDir = join(dir, 'node_modules', '@deepseek-ai', 'dsh-tools')
      mkdirSync(stubDir, { recursive: true })
      cpSync(join(repoRoot, 'test-fixtures', 'dsh-tools-stub', 'index.js'), join(stubDir, 'index.js'))
      writeFileSync(join(stubDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-tools', version: '0.0.0-stub', type: 'module', main: 'index.js' }))
      cpSync(join(repoRoot, 'test-fixtures', 'plugin-harness-run.mjs'), join(dir, 'run.mjs'))
      cpSync(join(repoRoot, 'test-fixtures', 'memory-mock.mjs'), join(dir, 'memory-mock.mjs'))

      const child = spawn(process.execPath, ['run.mjs'], {
        cwd: dir, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: dir, USERPROFILE: dir },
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

test('dsh plugin (v2) round-trips against a real broker with a mocked dsh host', async () => {
  const result = await runHarness()
  assert.equal(result.status, 0, `harness failed (${result.status})\n${result.stdout}\n${result.stderr}`)
  assert.ok(result.stdout.includes('OK'), result.stdout)
}, { timeout: 60000 })
