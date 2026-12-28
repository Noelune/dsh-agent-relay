/**
 * Presence reporting, retention default, failure notices that do not depend on
 * a pull, and long-poll wake-up (P0/P1 of the 2026-09-19 optimisation).
 *
 * These lock the behaviours the 2026-09-19 audit found missing: 15 of 27 stored
 * messages had expired with attempts=0 because the recipient never polled, and
 * the "undelivered" notice was only ever produced from inside a pull handler.
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createBrokerServer } from '../broker/src/server.js'
import { createV2Store } from '../broker/src/store-v2.js'
import {
  canonicalBody, makeSignature, SIGNATURE_HEADERS,
  DEFAULT_REQUEST_TTL_SECONDS, PRESENCE_STALE_SECONDS,
} from '../broker/src/protocol.js'

const SHARED = 'shared-secret-value'
const SENDER = 'presend'
const RECEIVER = 'pereceiver'
const GHOST = 'peghostmember'
const WOKEN = 'pewokenmember'
const LEGACY_SPECIAL = 'pewakelegacy'
const ARGV_PRIORITY = 'pewakeargv'
const UNSAFE_WAKE = 'pewakeunsafe'
// Keep fixture paths independent of the host's (sometimes very long) temp prefix.
const DATA_DIR = mkdtempSync('relay-presence-')
let server
let port
let v2Store
let config

function resolvePython(candidates = [process.env.PYTHON, 'python3', 'python']) {
  const choices = [...new Set(candidates.filter(Boolean))]
  const failures = []
  for (const candidate of choices) {
    const probe = spawnSync(candidate, ['-c', 'import sys; sys.exit(0)'], { stdio: 'ignore' })
    if (!probe.error && probe.status === 0) return candidate
    failures.push(`${candidate}: ${probe.error?.code || `exit ${probe.status}`}`)
  }
  throw new Error(`Python interpreter unavailable; tried ${choices.join(', ')} (${failures.join('; ')})`)
}

before(async () => {
  config = {
    host: '127.0.0.1', port: 0, secret: SHARED, tls: false, messageTtlDays: 7,
    persist: false, dataDir: DATA_DIR,
    maxAttempts: 3, leaseSeconds: 600, notifyFailedToSender: true,
    // Entries without a secret/ACL keep shared-secret auth and open routing,
    // while making the members visible to /healthz the way a real config does.
    agents: { [SENDER]: {}, [RECEIVER]: {}, [GHOST]: {} },
  }
  v2Store = createV2Store({ dataDir: DATA_DIR, persist: false, leaseSeconds: 600, maxAttempts: 3 })
  server = createBrokerServer({ config, storeV2: v2Store })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  port = server.address().port
})

after(async () => {
  await new Promise((resolve) => server.close(resolve))
  v2Store.close()
  rmSync(DATA_DIR, { recursive: true, force: true })
})

async function post(agent, path, payload, options = {}) {
  const body = canonicalBody(payload)
  const ts = String(Math.floor(Date.now() / 1000))
  const signature = makeSignature(agent, SHARED, 'POST', path, ts, body)
  return fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [SIGNATURE_HEADERS.agent]: agent,
      [SIGNATURE_HEADERS.timestamp]: ts,
      [SIGNATURE_HEADERS.signature]: signature,
    },
    body,
    ...options,
  })
}

async function healthzFrom(remoteAddress) {
  return new Promise((resolve, reject) => {
    const request = { method: 'GET', url: '/healthz', socket: { remoteAddress } }
    const response = {
      writableEnded: false,
      destroyed: false,
      writeHead(status, headers) {
        this.status = status
        this.headers = headers
      },
      end(payload) {
        this.writableEnded = true
        try {
          resolve({ status: this.status, headers: this.headers, body: JSON.parse(payload) })
        } catch (error) {
          reject(error)
        }
      },
    }
    server.emit('request', request, response)
  })
}

function sendArgs(overrides = {}) {
  return {
    origin: SENDER, target: RECEIVER, kind: 'request', body: 'review this diff',
    session_ref: SENDER, idempotency_key: `presence:${Math.random()}`, execution_mode: 'read',
    ...overrides,
  }
}

test('send reports an unseen peer as offline instead of failing silently', async () => {
  const res = await post(SENDER, '/v1/messages', sendArgs({ idempotency_key: 'presence:offline' }))
  assert.equal(res.status, 200)
  const data = await res.json()
  assert.equal(data.created, true, 'the message is still durably queued')
  assert.match(data.message_id, /^[0-9a-f]{32}$/)
  assert.equal(data.target_online, false)
  assert.equal(data.last_seen_at, null)
  assert.match(data.hint, /未取件/, 'the caller gets an actionable reason immediately')
})

test('presence turns online once the peer has claimed, and the default retention is days not an hour', async () => {
  // Drain whatever the previous test queued, and register the peer as present.
  await post(RECEIVER, '/v1/pull', { agent: RECEIVER, limit: 8 })
  const res = await post(SENDER, '/v1/messages', sendArgs({ idempotency_key: 'presence:online' }))
  const data = await res.json()
  assert.equal(data.target_online, true)
  assert.ok(data.last_seen_at > 0)
  assert.equal(data.hint, undefined)
  assert.ok(Math.abs(v2Store.lastPullAt[RECEIVER] - Date.now() / 1000) < PRESENCE_STALE_SECONDS)

  const stored = v2Store.get(data.message_id)
  assert.ok(stored)
  assert.equal(
    Math.round(stored.expires_at - stored.created_at),
    DEFAULT_REQUEST_TTL_SECONDS,
    'a send without ttl_seconds must survive the recipient being offline',
  )
  assert.equal(DEFAULT_REQUEST_TTL_SECONDS, 7 * 86400)
})

test('an explicit ttl_seconds is still honoured, clamped into range', async () => {
  const short = await post(SENDER, '/v1/messages', sendArgs({ idempotency_key: 'presence:ttl', ttl_seconds: 120 }))
  const shortMsg = v2Store.get((await short.json()).message_id)
  assert.equal(Math.round(shortMsg.expires_at - shortMsg.created_at), 120)

  const huge = await post(SENDER, '/v1/messages', sendArgs({ idempotency_key: 'presence:ttl-max', ttl_seconds: 999_999_999 }))
  const hugeMsg = v2Store.get((await huge.json()).message_id)
  assert.ok(hugeMsg.expires_at - hugeMsg.created_at <= 30 * 86400, 'TTL is clamped to the 30 day ceiling')

  // Leave the queue empty for the wake-up test below.
  await post(RECEIVER, '/v1/pull', { agent: RECEIVER, limit: 8 })
})

test('long-poll pull is settled by an arriving message instead of waiting out the poll period', async () => {
  const started = Date.now()
  const held = post(RECEIVER, '/v1/pull', { agent: RECEIVER, limit: 8, wait_seconds: 20 })
  await new Promise((r) => setTimeout(r, 250))
  assert.equal(server.heldPulls(), 1, 'the empty pull is parked server-side')

  const sent = await post(SENDER, '/v1/messages', sendArgs({ idempotency_key: 'presence:wake' }))
  const sentData = await sent.json()
  const messages = await (await held).json()
  const elapsed = Date.now() - started

  assert.equal(messages.messages.length, 1)
  assert.equal(messages.messages[0].message_id, sentData.message_id)
  assert.ok(elapsed < 5000, `delivery must not wait for a poll period (took ${elapsed}ms)`)
  assert.equal(server.heldPulls(), 0, 'the settled waiter is deregistered')
})

test('long-poll returns empty at its deadline when nothing arrives', async () => {
  const started = Date.now()
  const res = await post(RECEIVER, '/v1/pull', { agent: RECEIVER, limit: 8, wait_seconds: 1 })
  const data = await res.json()
  const elapsed = Date.now() - started
  assert.equal(res.status, 200)
  assert.deepEqual(data.messages, [])
  assert.ok(elapsed >= 900, `held until the deadline (took ${elapsed}ms)`)
  assert.equal(server.heldPulls(), 0)
})

test('a recipient that never polls still produces exactly one long-lived notice for its sender', async () => {
  const now = Date.now() / 1000
  v2Store.create({
    message_id: 'a'.repeat(32), root_id: 'r-notify', parent_id: null,
    origin: SENDER, target: GHOST, kind: 'request', body: 'anyone there?',
    session_ref: '', created_at: now - 7200, expires_at: now - 3600,
    execution_mode: 'read', context: '', topic: '',
  }, 'presence:dead-target')

  // The sweep is what makes a request expired; nobody had to pull for that.
  v2Store.cleanup(Date.now() / 1000)
  server.notifyFailedSenders()
  server.notifyFailedSenders() // notified_at must guard a duplicate notice

  const notices = v2Store.queryMessages(SENDER, { root_id: 'r-notify', kind: 'reply', limit: 50 })
  assert.equal(notices.length, 1, 'exactly one undelivered notice for the sender')
  const stored = v2Store.get(notices[0].message_id)
  assert.ok(stored)
  assert.ok(
    stored.expires_at - stored.created_at >= 7 * 86400,
    'the error report must not expire before the failure it reports is discoverable',
  )
  assert.equal(stored.target, SENDER)
  assert.ok(stored.notified_at == null, 'a notice is never itself re-notified')
})

function createExpiredRequest(origin, target, rootId, key) {
  const now = Date.now() / 1000
  const messageId = `${rootId}:request`
  v2Store.create({
    message_id: messageId, root_id: rootId, parent_id: null,
    origin, target, kind: 'request', body: 'temporary failure fixture',
    session_ref: '', created_at: now - 7200, expires_at: now - 3600,
    execution_mode: 'read', context: '', topic: '',
  }, key)
  v2Store.cleanup(now)
  return messageId
}

test('idle pulls skip unchanged notices, transitions and the periodic sweep still check', async (context) => {
  const pending = context.mock.method(v2Store, 'getFailedToNotify')
  const origin = 'penotify-idle'
  async function poll() {
    const response = await post(origin, '/v1/pull', { agent: origin })
    assert.equal(response.status, 200)
    return (await response.json()).messages
  }
  assert.deepEqual(await poll(), [])
  const initial = pending.mock.callCount()
  assert.deepEqual(await poll(), [])
  assert.equal(pending.mock.callCount(), initial)

  const source = createExpiredRequest(origin, GHOST, 'r-notify-dirty', 'presence:notify-dirty')
  assert.deepEqual((await poll()).map((row) => row.parent_id), [source])
  assert.equal(pending.mock.callCount(), initial + 1)
  v2Store.cleanup(Date.now() / 1000)
  server.notifyFailedSenders({ force: true })
  assert.equal(pending.mock.callCount(), initial + 2)
  assert.equal(v2Store.queryMessages(origin, { kind: 'reply' }).length, 1)
})

async function waitForHeldPull(previous, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs
  while (server.heldPulls() <= previous && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(server.heldPulls(), previous + 1, 'the sender pull must be held before fault injection')
}

async function waitForHeldAtLeast(expected, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (server.heldPulls() < expected && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.ok(server.heldPulls() >= expected, `expected at least ${expected} held waiters`)
}

async function runNoticeFailureRound({ rootId, origin, target, key, fail }) {
  const messageId = createExpiredRequest(origin, target, rootId, key)
  const previousHeld = server.heldPulls()
  const notifyFailedToSender = config.notifyFailedToSender
  config.notifyFailedToSender = false
  const held = post(origin, '/v1/pull', { agent: origin, limit: 8, wait_seconds: 5 })
  await waitForHeldPull(previousHeld)
  config.notifyFailedToSender = notifyFailedToSender

  const originalCreate = v2Store.create
  const originalMark = v2Store.markNotified
  let injected = true
  if (fail === 'create') {
    v2Store.create = (...args) => {
      if (injected) {
        injected = false
        throw new Error('injected notice create failure')
      }
      return originalCreate(...args)
    }
  } else {
    v2Store.markNotified = (...args) => {
      const marked = originalMark(...args)
      if (injected) {
        injected = false
        throw new Error('injected notice mark failure')
      }
      return marked
    }
  }

  let firstRoundPassed = false
  try {
    try { server.notifyFailedSenders() } catch {}
    const failed = v2Store.get(messageId)
    assert.equal(failed.notified_at, null, `${fail} failure must not mark the source`)
    assert.equal(v2Store.queryMessages(origin, { root_id: rootId, kind: 'reply', limit: 10 }).length, 0)
    assert.equal(server.heldPulls(), previousHeld + 1, `${fail} failure must not wake the sender`)
    firstRoundPassed = true
  } finally {
    v2Store.create = originalCreate
    v2Store.markNotified = originalMark
    if (!firstRoundPassed && server.heldPulls() > previousHeld) {
      server.releaseWaiters?.()
      await held
    }
  }

  server.notifyFailedSenders()
  const inbox = await (await held).json()
  const notices = inbox.messages.filter((message) => message.parent_id === messageId)
  assert.equal(notices.length, 1, `${fail} failure must be retried on the next sweep`)
  assert.equal(v2Store.queryMessages(origin, { root_id: rootId, kind: 'reply', limit: 10 }).length, 1)
}

test('notice creation failure rolls back marking and retries without an early wake', async () => {
  await runNoticeFailureRound({
    rootId: 'r-notify-create-failure', origin: 'penotify-create', target: 'penotify-create-ghost',
    key: 'presence:notify-create-failure', fail: 'create',
  })
})

test('notice marking failure rolls back the inserted notice and retries', async () => {
  await runNoticeFailureRound({
    rootId: 'r-notify-mark-failure', origin: 'penotify-mark', target: 'penotify-mark-ghost',
    key: 'presence:notify-mark-failure', fail: 'mark',
  })
})

test('concurrent notice settlement is idempotent and wakes only once', async () => {
  const rootId = 'r-notify-concurrent'
  const origin = 'penotify-concurrent'
  const target = 'penotify-concurrent-ghost'
  const messageId = createExpiredRequest(origin, target, rootId, 'presence:notify-concurrent-source')
  const now = Date.now() / 1000
  const notice = {
    message_id: `${rootId}:notice`, root_id: rootId, parent_id: messageId,
    origin: target, target: origin, kind: 'reply', body: 'undelivered notice fixture',
    session_ref: '', created_at: now, expires_at: now + 7 * 86400,
    execution_mode: 'read', context: '', topic: '',
  }
  const settle = () => v2Store.createAndMarkNotified(
    messageId, notice, `undelivered:${messageId}`, now,
  )
  const [first, second] = await Promise.all([
    Promise.resolve().then(settle),
    Promise.resolve().then(settle),
  ])
  assert.equal(first.shouldWake, true)
  assert.equal(second.shouldWake, false)
  assert.equal(v2Store.queryMessages(origin, { root_id: rootId, kind: 'reply', limit: 10 }).length, 1)
  assert.ok(v2Store.get(messageId).notified_at)
})

async function assertClaimFailure(waitSeconds, { wake, key }) {
  const agent = wake ? 'perror-wake' : 'perror-timeout'
  const previousHeld = server.heldPulls()
  const pending = post(agent, '/v1/pull', { agent, limit: 8, wait_seconds: waitSeconds })
  await waitForHeldPull(previousHeld)

  const originalPull = v2Store.pull
  let injected = true
  v2Store.pull = (...args) => {
    if (injected) {
      injected = false
      throw new Error('injected long-poll claim failure')
    }
    return originalPull(...args)
  }

  let settled = false
  let messageId = null
  try {
    if (wake) {
      const sent = await post(SENDER, '/v1/messages', sendArgs({
        target: agent, idempotency_key: key,
      }))
      assert.equal(sent.status, 200)
      messageId = (await sent.json()).message_id
    }
    const response = await pending
    settled = true
    assert.equal(response.status, 503)
    assert.equal((await response.json()).error.code, 'busy')
    assert.equal(server.heldPulls(), previousHeld)
  } finally {
    v2Store.pull = originalPull
    if (!settled && server.heldPulls() > previousHeld) {
      server.releaseWaiters?.()
      try { await pending } catch {}
    }
    if (messageId) v2Store.cancel(messageId, Date.now() / 1000)
  }
}

test('long-poll claim failure after wake returns 503 busy and removes the waiter', async () => {
  await assertClaimFailure(5, { wake: true, key: 'presence:pull-error-wake' })
})

test('long-poll claim failure at deadline returns 503 busy and removes the waiter', async () => {
  await assertClaimFailure(1, { wake: false, key: 'presence:pull-error-timeout' })
})

test('aborted long-poll releases its waiter without an unhandled response', async () => {
  const agent = 'perror-disconnect'
  const previousHeld = server.heldPulls()
  const controller = new AbortController()
  const pending = post(agent, '/v1/pull', { agent, limit: 8, wait_seconds: 5 }, { signal: controller.signal })
  await waitForHeldPull(previousHeld)
  controller.abort()
  await assert.rejects(pending, (error) => error?.name === 'AbortError')

  const deadline = Date.now() + 1000
  while (server.heldPulls() > previousHeld && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(server.heldPulls(), previousHeld)
})

test('healthz exposes presence so offline members are visible without reading the database', async () => {
  const res = await fetch(`http://127.0.0.1:${port}/healthz`)
  const data = await res.json()
  assert.equal(data.ok, true)
  assert.equal(data.presence[RECEIVER].online, true)
  assert.equal(data.presence[GHOST].online, false)
  assert.equal(data.presence[GHOST].last_pull_at, null)
  assert.equal(data.presence[RECEIVER].last_pull_at, data.last_pull_at[RECEIVER])
  assert.equal(data.long_poll.max_wait_seconds, 120)
  assert.equal(data.long_poll.held, 0)
  assert.deepEqual(data.signature_schemes, ['v2', 'v3'])
  assert.deepEqual(data.agents, [GHOST, RECEIVER, SENDER])
  assert.ok(data.queues && typeof data.queues === 'object')
  assert.ok(data.counters && typeof data.counters === 'object')
})

test('healthz local detail redacts topology for a non-loopback remoteAddress', async (context) => {
  const stats = context.mock.method(v2Store, 'queueStats')
  config.healthzDetail = 'local'
  try {
    const response = await healthzFrom('203.0.113.7')
    assert.equal(response.status, 200)
    assert.deepEqual(Object.keys(response.body).sort(), [
      'broker', 'ok', 'protocol_version', 'storage', 'version',
    ])
    assert.equal(response.body.ok, true)
    assert.equal(response.body.presence, undefined)
    assert.equal(response.body.queues, undefined)
    assert.equal(response.body.last_pull_at, undefined)
    assert.equal(stats.mock.callCount(), 0)
  } finally {
    delete config.healthzDetail
  }
})

test('healthz full detail preserves the old response for a non-loopback remoteAddress', async (context) => {
  const stats = context.mock.method(v2Store, 'queueStats')
  config.healthzDetail = 'full'
  try {
    const response = await healthzFrom('203.0.113.8')
    assert.equal(response.status, 200)
    assert.deepEqual(response.body.signature_schemes, ['v2', 'v3'])
    assert.ok(response.body.presence && typeof response.body.presence === 'object')
    assert.ok(response.body.agents && Array.isArray(response.body.agents))
    assert.ok(response.body.queues && typeof response.body.queues === 'object')
    assert.deepEqual(stats.mock.calls[0].arguments, [response.body.agents])
    assert.deepEqual(Object.keys(response.body.queues), response.body.agents)
    assert.ok(response.body.last_pull_at && typeof response.body.last_pull_at === 'object')
    assert.ok(response.body.counters && typeof response.body.counters === 'object')
    assert.ok(response.body.long_poll && typeof response.body.long_poll === 'object')
  } finally {
    delete config.healthzDetail
  }
})

test('healthz minimal detail redacts topology even for loopback requests', async (context) => {
  const stats = context.mock.method(v2Store, 'queueStats')
  config.healthzDetail = 'minimal'
  try {
    const response = await healthzFrom('127.0.0.1')
    assert.equal(response.status, 200)
    assert.deepEqual(Object.keys(response.body).sort(), [
      'broker', 'ok', 'protocol_version', 'storage', 'version',
    ])
    assert.equal(response.body.presence, undefined)
    assert.equal(response.body.queues, undefined)
    assert.equal(stats.mock.callCount(), 0)
  } finally {
    delete config.healthzDetail
  }
})

test('presence lastPullAt stays bounded and evicts entries older than the stale window', async () => {
  const store = createV2Store({ dataDir: DATA_DIR, persist: false, leaseSeconds: 600, maxAttempts: 3 })
  try {
    const now = Date.now() / 1000
    for (let index = 0; index < 10_000; index += 1) {
      store.pull(`presence-cap-${index}`, now, { limit: 1 })
      if ((index + 1) % 256 === 0) await new Promise((resolve) => setImmediate(resolve))
    }
    assert.equal(Object.keys(store.lastPullAt).length, 1024)

    store.pull('presence-cap-new', now + 1, { limit: 1 })
    let seen = store.lastPullAt
    assert.equal(Object.keys(seen).length, 1024)
    assert.equal(seen['presence-cap-0'], undefined)
    assert.equal(seen['presence-cap-new'], now + 1)

    store.pull('presence-cap-fresh', now + PRESENCE_STALE_SECONDS + 1, { limit: 1 })
    seen = store.lastPullAt
    assert.deepEqual(Object.keys(seen), ['presence-cap-fresh'])
  } finally {
    store.close()
  }
})

test('global waiter overflow is explicit, counted, and does not block a normal member pull', async (t) => {
  const heldRequests = []
  t.after(async () => { server.releaseWaiters(); await Promise.allSettled(heldRequests) })
  for (let index = 0; index < 256; index += 1) {
    const agent = `pwait-cap-${index}`
    const pull = post(agent, '/v1/pull', { agent, limit: 1, wait_seconds: 20 })
    pull.catch(() => {}) // retained below; don't emit an unhandled rejection during setup
    heldRequests.push(pull)
    // Check the same 256 concurrent parked pulls without flooding the socket accept queue.
    if (heldRequests.length % 8 === 0) await waitForHeldAtLeast(heldRequests.length)
  }

  const rejected = await post('pwait-cap-overflow', '/v1/pull', {
    agent: 'pwait-cap-overflow', limit: 1, wait_seconds: 20,
  })
  assert.equal(rejected.status, 503)
  assert.equal((await rejected.json()).error.code, 'busy')
  assert.equal(server.heldPulls(), 256)
  assert.ok(server.waiterStats().rejected >= 1)

  server.releaseWaiters?.()
  const released = await Promise.all(heldRequests)
  assert.equal(released.length, 256)
  assert.equal(server.heldPulls(), 0)

  const sent = await post(SENDER, '/v1/messages', sendArgs({
    target: RECEIVER, idempotency_key: 'presence:waiter-cap-normal-pull',
  }))
  const sentData = await sent.json()
  const pulled = await post(RECEIVER, '/v1/pull', { agent: RECEIVER, limit: 8 })
  assert.equal(pulled.status, 200)
  const messages = (await pulled.json()).messages
  assert.ok(messages.some((message) => message.message_id === sentData.message_id))
  v2Store.cancel(sentData.message_id, Date.now() / 1000)
})

test('per-agent waiter overflow is explicit and releases every held request', async () => {
  const agent = 'pwait-single-agent'
  const previousHeld = server.heldPulls()
  const heldRequests = []
  for (let index = 0; index < 16; index += 1) {
    heldRequests.push(post(agent, '/v1/pull', { agent, limit: 1, wait_seconds: 20 }))
  }
  await waitForHeldAtLeast(previousHeld + 16)

  const rejected = await post(agent, '/v1/pull', { agent, limit: 1, wait_seconds: 20 })
  assert.equal(rejected.status, 503)
  assert.equal((await rejected.json()).error.code, 'busy')
  assert.equal(server.heldPulls(), previousHeld + 16)

  server.releaseWaiters?.()
  const released = await Promise.all(heldRequests)
  assert.equal(released.length, 16)
  assert.equal(server.heldPulls(), previousHeld)
})

/* -- client surface: the synchronous handoff ------------------------------ */

const { RelayClientV2 } = await import('../lib/client-v2.js')

function clientFor(name) {
  return new RelayClientV2({ endpoint: `http://127.0.0.1:${port}`, agent: name, secret: SHARED })
}

test('ask() returns the peer reply from a single call without stealing its own inbox', async () => {
  const asker = clientFor(SENDER)
  const answerer = clientFor(RECEIVER)

  // Traffic addressed at the *asker* that its targeted wait must not consume:
  // this is what makes `match_root_id` meaningful (an agent that asks a peer
  // while still owning its own inbox).
  await clientFor('peerother').sendRequest({
    target: SENDER, body: 'unrelated inbox traffic',
    sessionRef: 'peerother', idempotencyKey: 'presence:unrelated',
  })
  await post(RECEIVER, '/v1/pull', { agent: RECEIVER, limit: 8 })

  const inflight = asker.ask({ target: RECEIVER, body: 'is this claim safe?', timeoutSeconds: 30 })
  await new Promise((r) => setTimeout(r, 250))

  // The peer answers through a normal inbox claim.
  const pending = await answerer.pull({ limit: 8 })
  const question = pending.find((m) => m.body === 'is this claim safe?')
  assert.ok(question, 'ask() must reach the peer inbox')
  await answerer.sendReply(question, 'yes, it is guarded', `reply:${question.message_id}`)

  const result = await inflight
  assert.equal(result.ok, true)
  assert.equal(result.reply, 'yes, it is guarded')
  assert.ok(result.waited_seconds <= 5, 'the reply arrives on the wake-up, not on a timer')

  // The asker's own inbox was untouched by the wait.
  const own = await asker.pull({ limit: 8 })
  assert.ok(own.some((m) => m.body === 'unrelated inbox traffic'))
})

test('ask() reports peer_offline immediately rather than waiting out the deadline', async () => {
  const started = Date.now()
  const result = await clientFor(SENDER).ask({ target: GHOST, body: 'anyone?', timeoutSeconds: 20 })
  const elapsed = Date.now() - started
  assert.equal(result.ok, false)
  assert.equal(result.target_online, false)
  assert.equal(result.reason, 'peer_offline')
  assert.ok(elapsed < 3000, `must not burn the whole deadline (took ${elapsed}ms)`)
  assert.ok(typeof result.hint === 'string' && result.hint.length > 0)
})

test('the Python client keeps parity on the new pull and send fields', async () => {
  const python = resolvePython()
  // The Python client must expose the same presence + long-poll surface.
  const out = execFileSync(
    python,
    ['-c', `
import sys, inspect
sys.path.insert(0, ${JSON.stringify(join(process.cwd(), 'adapters', 'hermes'))})
import relay_client_v2 as m
sig = inspect.signature(m.RelayClientV2.pull)
assert 'wait_seconds' in sig.parameters, 'pull needs wait_seconds'
assert 'match_root_id' in sig.parameters, 'pull needs match_root_id'
assert hasattr(m.RelayClientV2, 'ask'), 'client needs ask()'
assert hasattr(m.RelayClientV2, 'send_request_detailed'), 'client needs send_request_detailed'
assert m.DEFAULT_REQUEST_TTL_SECONDS == 7 * 86400, m.DEFAULT_REQUEST_TTL_SECONDS
print('parity-ok')
`],
    { encoding: 'utf8' },
  )
  assert.match(out, /parity-ok/)
})

test('missing Python candidates report an independent interpreter error', () => {
  const missing = join(DATA_DIR, 'missing-python-interpreter')
  assert.throws(
    () => resolvePython([missing]),
    (error) => {
      assert.match(error.message, /Python interpreter unavailable/)
      assert.match(error.message, /missing-python-interpreter/)
      return true
    },
  )
})

/**
 * On-demand delivery: an agent nobody is polling gets started by the broker when
 * a message lands for it. This is what removes "the recipient must already be
 * running" — the 2026-09-19 audit's root cause.
 */
test('a message for an unpolled agent starts its wake_command once', async () => {
  const { writeFileSync } = await import('node:fs')
  const marker = join(DATA_DIR, 'wake.marker')
  const helper = join(DATA_DIR, 'wake-helper.mjs')
  // Keep the executable and arguments simple; the legacy parser is tested below.
  writeFileSync(helper, [
    "import { writeFileSync } from 'node:fs'",
    `writeFileSync(${JSON.stringify(marker)}, process.argv[2] ?? '')`,
    'setTimeout(() => process.exit(0), 1500) // stay in flight so the dedup path is exercised',
  ].join('\n'), 'utf8')
  config.agents[WOKEN] = { wakeCommand: `${JSON.stringify(process.execPath)} ${JSON.stringify(helper)} {message_id}` }
  try {
    const res = await post(SENDER, '/v1/messages', sendArgs({ target: WOKEN, idempotencyKey: 'presence:wake-cmd' }))
    const data = await res.json()
    assert.equal(data.target_online, false, 'nobody is polling the woken agent')

    const deadline = Date.now() + 8000
    while (!existsSync(marker) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100))
    }
    assert.ok(existsSync(marker), 'the broker must start the recipient on demand')
    assert.equal(readFileSync(marker, 'utf8'), data.message_id, 'the placeholder carries the message id')

    // A second message while that wake is still in flight must not double-start.
    rmSync(marker, { force: true })
    await post(SENDER, '/v1/messages', sendArgs({ target: WOKEN, idempotencyKey: 'presence:wake-cmd-2' }))
    await new Promise((r) => setTimeout(r, 500))
    assert.equal(existsSync(marker), false, 'one in-flight wake per agent')
  } finally {
    delete config.agents[WOKEN]
  }
})

/**
 * A member served by a timer-polling pre-0.6 client (the Feishu bot answering
 * for codex/claude) almost never holds a pull open. Spawning on "no held pull"
 * would put a headless worker in competition with it and double-handle the
 * message, so presence — not held requests — gates the wake.
 */
test('a recently-seen agent is not started on demand even when it holds no pull', async () => {
  const { writeFileSync } = await import('node:fs')
  const marker = join(DATA_DIR, 'wake-alive.marker')
  const helper = join(DATA_DIR, 'wake-alive-helper.mjs')
  writeFileSync(helper, [
    "import { writeFileSync } from 'node:fs'",
    `writeFileSync(${JSON.stringify(marker)}, 'spawned')`,
  ].join('\n'), 'utf8')
  config.agents[WOKEN] = { wakeCommand: `${JSON.stringify(process.execPath)} ${JSON.stringify(helper)}` }
  try {
    assert.equal(server.heldPulls(), 0, 'the woken agent holds no pull')
    await post(WOKEN, '/v1/pull', { agent: WOKEN, limit: 1 }) // a timer poll, like the bot does
    rmSync(marker, { force: true })

    await post(SENDER, '/v1/messages', sendArgs({ target: WOKEN, idempotencyKey: 'presence:wake-suppressed' }))
    await new Promise((r) => setTimeout(r, 600))
    assert.equal(existsSync(marker), false, 'a live member must never be double-served')
    // (The complementary case — an agent that never claimed does get started —
    // is the test above.)
  } finally {
    delete config.agents[WOKEN]
  }
})

test('legacy wake_command passes a special root_id as one argv and cannot create an extra marker', async () => {
  const { writeFileSync } = await import('node:fs')
  const marker = join(DATA_DIR, 'wake-legacy-special.marker')
  const extra = join(DATA_DIR, 'wake-legacy-extra.marker')
  const helper = join(DATA_DIR, 'wake-legacy-special-helper.mjs')
  writeFileSync(helper, [
    "import { writeFileSync } from 'node:fs'",
    `writeFileSync(${JSON.stringify(marker)}, process.argv[2] ?? '')`,
  ].join('\n'), 'utf8')
  const rootId = `root; touch ${extra}`
  config.agents[LEGACY_SPECIAL] = {
    wakeCommand: `${JSON.stringify(process.execPath)} ${JSON.stringify(helper)} {root_id}`,
  }
  try {
    const response = await post(SENDER, '/v1/messages', sendArgs({
      target: LEGACY_SPECIAL, root_id: rootId, idempotency_key: 'presence:wake-legacy-special',
    }))
    const data = await response.json()
    assert.equal(data.will_wake, true)
    const deadline = Date.now() + 3000
    while (!existsSync(marker) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.equal(readFileSync(marker, 'utf8'), rootId)
    assert.equal(existsSync(extra), false, 'root_id must not be interpreted by a shell')
    v2Store.cancel(data.message_id, Date.now() / 1000)
  } finally {
    delete config.agents[LEGACY_SPECIAL]
  }
})

test('wakeArgv takes priority and receives message/root values in argv and env', async () => {
  const { writeFileSync } = await import('node:fs')
  const marker = join(DATA_DIR, 'wake-argv.marker')
  const fallback = join(DATA_DIR, 'wake-argv-fallback.marker')
  const helper = join(DATA_DIR, 'wake-argv-helper.mjs')
  const fallbackHelper = join(DATA_DIR, 'wake-argv-fallback-helper.mjs')
  writeFileSync(helper, [
    "import { writeFileSync } from 'node:fs'",
    `writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ args: process.argv.slice(2), messageId: process.env.AGENT_RELAY_MESSAGE_ID, rootId: process.env.AGENT_RELAY_ROOT_ID, agent: process.env.AGENT_RELAY_AGENT }))`,
  ].join('\n'), 'utf8')
  writeFileSync(fallbackHelper, [
    "import { writeFileSync } from 'node:fs'",
    `writeFileSync(${JSON.stringify(fallback)}, 'fallback')`,
  ].join('\n'), 'utf8')
  config.agents[ARGV_PRIORITY] = {
    wakeArgv: [process.execPath, helper, '{root_id}', '{message_id}', '{agent}'],
    wakeCommand: `"${process.execPath}" ${fallbackHelper}`,
  }
  try {
    const rootId = 'argv-root-value'
    const response = await post(SENDER, '/v1/messages', sendArgs({
      target: ARGV_PRIORITY, root_id: rootId, idempotency_key: 'presence:wake-argv-priority',
    }))
    const data = await response.json()
    assert.equal(data.will_wake, true)
    const deadline = Date.now() + 3000
    while (!existsSync(marker) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    const payload = JSON.parse(readFileSync(marker, 'utf8'))
    assert.deepEqual(payload.args, [rootId, data.message_id, ARGV_PRIORITY])
    assert.equal(payload.messageId, data.message_id)
    assert.equal(payload.rootId, rootId)
    assert.equal(payload.agent, ARGV_PRIORITY)
    assert.equal(existsSync(fallback), false, 'wakeArgv must win over wakeCommand')
    v2Store.cancel(data.message_id, Date.now() / 1000)
  } finally {
    delete config.agents[ARGV_PRIORITY]
  }
})

test('unsafe unquoted wake_command shell metacharacters reject without spawning a fallback shell', async () => {
  const { writeFileSync } = await import('node:fs')
  const marker = join(DATA_DIR, 'wake-unsafe.marker')
  const extra = join(DATA_DIR, 'wake-unsafe-extra.marker')
  const helper = join(DATA_DIR, 'wake-unsafe-helper.mjs')
  const extraHelper = join(DATA_DIR, 'wake-unsafe-extra-helper.mjs')
  writeFileSync(helper, [
    "import { writeFileSync } from 'node:fs'",
    `writeFileSync(${JSON.stringify(marker)}, 'spawned')`,
  ].join('\n'), 'utf8')
  writeFileSync(extraHelper, [
    "import { writeFileSync } from 'node:fs'",
    `writeFileSync(${JSON.stringify(extra)}, 'spawned')`,
  ].join('\n'), 'utf8')
  config.agents[UNSAFE_WAKE] = {
    wakeCommand: `${JSON.stringify(process.execPath)} ${JSON.stringify(helper)} {message_id}; "${process.execPath}" ${extraHelper}`,
  }
  try {
    const response = await post(SENDER, '/v1/messages', sendArgs({
      target: UNSAFE_WAKE, idempotency_key: 'presence:wake-unsafe-command',
    }))
    const data = await response.json()
    assert.equal(data.will_wake, false)
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(existsSync(marker), false)
    assert.equal(existsSync(extra), false, 'unsafe command must not run a shell fallback')
    v2Store.cancel(data.message_id, Date.now() / 1000)
  } finally {
    delete config.agents[UNSAFE_WAKE]
  }
})

