import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBrokerServer } from '../broker/src/server.js'
import { createV2Store } from '../broker/src/store-v2.js'
import { RelayClientV2 } from '../lib/client-v2.js'

const SHARED = 'x1'
const DATA_DIR = mkdtempSync(join(tmpdir(), 'relay-cv2-'))
let server
let port
let v2Store

before(async () => {
  const config = {
    host: '127.0.0.1', port: 0, secret: SHARED, tls: false, messageTtlDays: 7,
    persist: false, dataDir: DATA_DIR,
    leaseSeconds: 600, maxAttempts: 3, notifyFailedToSender: true, agents: {},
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

const base = () => ({ endpoint: `http://127.0.0.1:${port}`, secret: SHARED })

async function askWithAckOutcome(outcome) {
  const alpha = new RelayClientV2({ ...base(), agent: 'alpha' })
  const beta = new RelayClientV2({ ...base(), agent: 'beta' })
  const originalFetch = globalThis.fetch
  if (outcome) {
    globalThis.fetch = async (input, init) => {
      if (String(input).endsWith('/v1/ack')) {
        if (outcome === 'transport') throw new Error('x1')
        return new Response(JSON.stringify({ error: { message: 'x1' } }), {
          status: outcome,
          headers: { 'content-type': 'application/json' },
        })
      }
      return originalFetch(input, init)
    }
  }
  try {
    const answerPromise = alpha.ask({
      target: 'beta', body: 'x1', timeoutSeconds: 2,
      idempotencyKey: `p107:${outcome || 'ok'}`,
    })
    const [request] = await beta.pull({ limit: 1, waitSeconds: 1 })
    assert.ok(request)
    await beta.sendReply(request, 'x2', `p107:reply:${outcome || 'ok'}`)
    return await answerPromise
  } finally {
    globalThis.fetch = originalFetch
  }
}

test('RelayClientV2: health reports the protocol version', async () => {
  const alpha = new RelayClientV2({ ...base(), agent: 'alpha' })
  const health = await alpha.health()
  assert.equal(health.ok, true)
  assert.equal(health.protocol_version, 3)
  assert.ok(Array.isArray(health.agents))
})

test('RelayClientV2: sendRequest → pull → ack completed → status', async () => {
  const alpha = new RelayClientV2({ ...base(), agent: 'alpha' })
  const beta = new RelayClientV2({ ...base(), agent: 'beta' })
  const messageId = await alpha.sendRequest({
    target: 'beta', body: 'please review this change', sessionRef: 'alpha',
    idempotencyKey: 'cv2:1', ttlSeconds: 3600, executionMode: 'read',
  })
  assert.match(messageId, /^[0-9a-f]{32}$/)

  const messages = await beta.pull({ limit: 5 })
  assert.equal(messages.length, 1)
  assert.equal(messages[0].message_id, messageId)
  assert.equal(messages[0].origin, 'alpha')
  assert.equal(messages[0].execution_mode, 'read')

  await beta.ack(messageId, 'completed')
  const status = await alpha.status([messageId])
  assert.equal(status[0].status, 'completed')
})

test('RelayClientV2: explicit idempotency reuses the original message and root', async () => {
  const alpha = new RelayClientV2({ ...base(), agent: 'alpha' })
  const beta = new RelayClientV2({ ...base(), agent: 'beta' })
  const first = await alpha.sendRequestDetailed({
    target: 'beta', body: 'x1', sessionRef: 'x1', idempotencyKey: 'x1', ttlSeconds: 3600,
  })
  const duplicate = await alpha.sendRequestDetailed({
    target: 'beta', body: 'x2', sessionRef: 'x2', idempotencyKey: 'x1', ttlSeconds: 60,
  })
  assert.equal(first.created, true)
  assert.equal(duplicate.created, false)
  assert.equal(duplicate.message_id, first.message_id)
  assert.equal(duplicate.root_id, first.root_id)

  const independent = await alpha.sendRequestDetailed({ target: 'beta', body: 'x1' })
  assert.equal(independent.created, true)
  assert.notEqual(independent.message_id, first.message_id)

  const differentKey = await alpha.sendRequestDetailed({
    target: 'beta', body: 'x1', idempotencyKey: 'x3',
  })
  assert.equal(differentKey.created, true)
  assert.notEqual(differentKey.message_id, first.message_id)
  assert.notEqual(differentKey.root_id, first.root_id)

  const differentOrigin = await beta.sendRequestDetailed({
    target: 'alpha', body: 'x1', idempotencyKey: 'x1',
  })
  assert.equal(differentOrigin.created, true)
  assert.notEqual(differentOrigin.message_id, first.message_id)

  const claimed = await beta.pull({ limit: 12 })
  const relevant = claimed.filter((message) => [
    first.message_id, independent.message_id, differentKey.message_id,
  ].includes(message.message_id))
  assert.equal(relevant.length, 3)
  assert.equal(relevant.find((message) => message.message_id === first.message_id).body, 'x1')
  for (const message of relevant) await beta.ack(message.message_id, 'completed', undefined, message.lease_token)

  const reverse = await alpha.pull({ limit: 4 })
  const reverseMessage = reverse.find((message) => message.message_id === differentOrigin.message_id)
  assert.ok(reverseMessage)
  await alpha.ack(reverseMessage.message_id, 'completed', undefined, reverseMessage.lease_token)
})

test('RelayClientV2: ask reuses the explicit key root before waiting', async () => {
  const client = new RelayClientV2({ endpoint: 'http://127.0.0.1', agent: 'alpha', secret: 'x1' })
  const sent = []
  client.sendRequestDetailed = async (args) => {
    sent.push(args)
    return { message_id: 'm1', root_id: args.rootId, target_online: false, will_wake: false }
  }
  const first = await client.ask({ target: 'beta', body: 'x1', idempotencyKey: 'x2' })
  const duplicate = await client.ask({ target: 'beta', body: 'x2', idempotencyKey: 'x2' })
  assert.equal(first.root_id, duplicate.root_id)
  assert.equal(sent[0].rootId, sent[1].rootId)
  assert.equal(sent[0].idempotencyKey, 'x2')
  assert.equal(sent[1].idempotencyKey, 'x2')
})

test('RelayClientV2: invalid ask timeout is normalized before long-polling', async (testContext) => {
  const client = new RelayClientV2({ endpoint: 'http://127.0.0.1', agent: 'alpha', secret: 'x1' })
  client.sendRequestDetailed = async () => ({
    message_id: 'm1', root_id: 'r1', target_online: true, will_wake: false,
  })
  const clock = [1_000_000, 1_000_000, 1_241_000]
  testContext.mock.method(Date, 'now', () => clock.shift() ?? 1_241_000)
  const waits = []
  client.pull = async ({ waitSeconds }) => {
    waits.push(waitSeconds)
    return []
  }

  const result = await client.ask({ target: 'beta', body: 'x1', timeoutSeconds: Number.NaN })

  assert.equal(result.ok, false)
  assert.equal(result.reason, 'timeout')
  assert.deepEqual(waits, [120])
  assert.ok(waits.every(Number.isFinite))
})

test('RelayClientV2: reply inherits root/session and is delivered to the requester', async () => {
  const alpha = new RelayClientV2({ ...base(), agent: 'alpha' })
  const beta = new RelayClientV2({ ...base(), agent: 'beta' })
  const messageId = await alpha.sendRequest({
    target: 'beta', body: 'verify the edge case', sessionRef: 'sess-9',
    idempotencyKey: 'cv2:reply-req', ttlSeconds: 3600, executionMode: 'read', topic: 'edge',
  })
  const [incoming] = await beta.pull({ limit: 5 })
  const replyId = await beta.sendReply(incoming, 'verified, no edge issue', `reply:${messageId}`)
  assert.match(replyId, /^[0-9a-f]{32}$/)
  const inbox = await alpha.pull({ limit: 5 })
  const reply = inbox.find((m) => m.message_id === replyId)
  assert.ok(reply, 'requester must receive the reply')
  assert.equal(reply.parent_id, messageId)
  assert.equal(reply.kind, 'reply')
  assert.equal(reply.topic, 'edge')
})

test('RelayClientV2: ask accepts legacy replies without presence or lease metadata', async (testContext) => {
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/relay-v2-legacy.json', import.meta.url), 'utf8'))
  const alpha = new RelayClientV2({ ...base(), agent: 'alpha' })
  const routes = []
  let ack
  testContext.mock.method(globalThis, 'fetch', async (url, init) => {
    const path = new URL(url).pathname
    routes.push(`${init.method} ${path}`)
    const data = JSON.parse(init.body)
    if (path === '/v1/pull') assert.equal(data.match_root_id, 'r1')
    if (path === '/v1/ack') ack = data
    return Response.json(fixture[path])
  })

  const result = await alpha.ask({ target: 'beta', body: 'x1', timeoutSeconds: 2 })
  assert.deepEqual(routes, ['POST /v1/messages', 'POST /v1/pull', 'POST /v1/ack'])
  assert.equal(result.ok, true)
  assert.equal(result.target_online, true)
  assert.equal(result.will_wake, false)
  assert.equal(result.reply, 'x2')
  assert.equal(result.reply_message_id, 'm2')
  assert.equal(result.settled, true)
  assert.equal(result.settle_error, null)
  assert.equal(Object.keys(ack).length, 3)
  assert.equal(ack.agent, 'alpha')
  assert.equal(ack.message_id, 'm2')
  assert.equal(ack.outcome, 'completed')
})

test('RelayClientV2: ack, retry, renew, and ask settlement forward lease tokens', async (testContext) => {
  const client = new RelayClientV2({ endpoint: 'http://127.0.0.1', agent: 'alpha', secret: 'x1' })
  const calls = []
  testContext.mock.method(globalThis, 'fetch', async (url, init) => {
    const path = new URL(url).pathname
    const payload = JSON.parse(init.body)
    calls.push({ path, payload })
    if (path === '/v1/lease/renew') return Response.json({ lease_until: 123 })
    if (path === '/v1/messages') {
      return Response.json({ message_id: 'm3', root_id: 'r3', target_online: true, will_wake: false })
    }
    if (path === '/v1/pull') {
      return Response.json({ messages: [{
        message_id: 'm4', root_id: 'r3', kind: 'reply', body: 'x2', lease_token: 'x1',
      }] })
    }
    return Response.json({ ok: true })
  })

  await client.ack('m1', 'completed', undefined, 'x1')
  await client.ack('m2', 'retry', 'x2', 'x2')
  assert.equal(await client.renewLease('m1', 'x1', 300), 123)
  const result = await client.ask({ target: 'beta', body: 'x1', idempotencyKey: 'x2', timeoutSeconds: 2 })

  assert.equal(result.ok, true)
  assert.equal(result.settled, true)
  assert.deepEqual(calls[0], {
    path: '/v1/ack',
    payload: { agent: 'alpha', message_id: 'm1', outcome: 'completed', lease_token: 'x1' },
  })
  assert.deepEqual(calls[1], {
    path: '/v1/ack',
    payload: { agent: 'alpha', message_id: 'm2', outcome: 'retry', error: 'x2', lease_token: 'x2' },
  })
  assert.deepEqual(calls[2], {
    path: '/v1/lease/renew',
    payload: { agent: 'alpha', message_id: 'm1', lease_token: 'x1', lease_seconds: 300 },
  })
  const settlement = calls.find(({ path, payload }) => path === '/v1/ack' && payload.message_id === 'm4')
  assert.deepEqual(settlement.payload.lease_token, 'x1')
})

test('RelayClientV2: ask keeps the reply when ack settlement fails', { concurrency: false }, async () => {
  const success = await askWithAckOutcome(null)
  assert.equal(success.ok, true)
  assert.equal(success.reply, 'x2')
  assert.match(success.reply_message_id, /^[0-9a-f]{32}$/)
  assert.equal(success.settled, true)
  assert.equal(success.settle_error, null)

  for (const status of [500, 409]) {
    const result = await askWithAckOutcome(status)
    assert.equal(result.ok, true)
    assert.equal(result.reply, 'x2')
    assert.match(result.reply_message_id, /^[0-9a-f]{32}$/)
    assert.equal(result.settled, false)
    assert.equal(result.settle_error.category, 'http')
    assert.equal(result.settle_error.status, status)
  }

  const interrupted = await askWithAckOutcome('transport')
  assert.equal(interrupted.ok, true)
  assert.equal(interrupted.reply, 'x2')
  assert.equal(interrupted.settled, false)
  assert.equal(interrupted.settle_error.category, 'transport')
})

test('RelayClientV2: ack failure never re-dispatches an answered ask', { concurrency: false }, async () => {
  const alpha = new RelayClientV2({ ...base(), agent: 'alpha' })
  let sendCount = 0
  let ackCount = 0
  alpha.sendRequestDetailed = async (...args) => {
    sendCount++
    return { message_id: 'm1', root_id: 'r1', target_online: true, will_wake: false }
  }
  alpha.pull = async ({ matchRootId }) => {
    assert.equal(matchRootId, 'r1')
    return [{ message_id: 'm2', root_id: 'r1', kind: 'reply', body: 'x2', lease_token: 'x1' }]
  }
  alpha.ack = async (messageId, outcome, error, leaseToken) => {
    ackCount++
    assert.deepEqual({ messageId, outcome, error, leaseToken }, {
      messageId: 'm2', outcome: 'completed', error: undefined, leaseToken: 'x1',
    })
    const failure = new Error('x1')
    failure.category = 'http'
    failure.status = 409
    throw failure
  }

  const result = await alpha.ask({ target: 'beta', body: 'x1', timeoutSeconds: 2, idempotencyKey: 'x2' })
  assert.equal(result.ok, true)
  assert.equal(result.reply, 'x2')
  assert.equal(result.reply_message_id, 'm2')
  assert.equal(result.settled, false)
  assert.equal(result.settle_error.status, 409)
  assert.equal(sendCount, 1)
  assert.equal(ackCount, 1)
})

test('RelayClientV2: query filters and admin helpers work', async () => {
  const alpha = new RelayClientV2({ ...base(), agent: 'alpha' })
  const beta = new RelayClientV2({ ...base(), agent: 'beta' })
  const messageId = await alpha.sendRequest({
    target: 'beta', body: 'queryable request', sessionRef: 'alpha',
    idempotencyKey: 'cv2:query', ttlSeconds: 3600, executionMode: 'read',
  })
  const found = await beta.query({ kind: 'request', target: 'beta' })
  assert.ok(found.some((m) => m.message_id === messageId))
  const recent = await alpha.recent(10)
  assert.ok(recent.some((m) => m.message_id === messageId))
  const admin = await beta.adminStatus(10)
  assert.ok(admin.some((m) => m.message_id === messageId))
})

test('RelayClientV2 export contract retains the adminStatus method', () => {
  assert.equal(typeof RelayClientV2, 'function')
  assert.equal(typeof RelayClientV2.prototype.adminStatus, 'function')
})
