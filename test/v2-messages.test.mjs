import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBrokerServer } from '../broker/src/server.js'
import { createV2Store } from '../broker/src/store-v2.js'
import { canonicalBody, makeSignature, SIGNATURE_HEADERS } from '../broker/src/protocol.js'

const SHARED = 'shared-secret-value'
const AGENT = 'v2msg'
const DATA_DIR = mkdtempSync(join(tmpdir(), 'relay-v2msg-'))
let server
let port
let v2Store

const LEGACY_V2_REQUEST_FIXTURE = {
  origin: AGENT,
  target: 'peer',
  kind: 'request',
  body: 'legacy v2 client payload',
  session_ref: AGENT,
  idempotency_key: 'legacy-v2:fixture',
  ttl_seconds: 3600,
  execution_mode: 'read',
}

before(async () => {
  const config = {
    host: '127.0.0.1', port: 0, secret: SHARED, tls: false, messageTtlDays: 7,
    persist: false, dataDir: DATA_DIR,
    agents: { [AGENT]: { allowedTargets: ['peer'] } },
  }
  v2Store = createV2Store({ dataDir: DATA_DIR, persist: false })
  server = createBrokerServer({ config, storeV2: v2Store })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  port = server.address().port
})

after(async () => {
  await new Promise((resolve) => server.close(resolve))
  v2Store.close()
  rmSync(DATA_DIR, { recursive: true, force: true })
})

function postV2(payload, { agent = AGENT, path = '/v1/messages' } = {}) {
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
  })
}

async function assertSanitizedError(response, status, code, forbidden = []) {
  assert.equal(response.status, status)
  const text = await response.text()
  const body = JSON.parse(text)
  assert.deepEqual(Object.keys(body), ['error'])
  assert.deepEqual(Object.keys(body.error).sort(), ['code', 'message'])
  assert.equal(body.error.code, code)
  for (const value of forbidden) assert.ok(!text.includes(value), `error body leaked ${value}`)
}

test('creates a v2 request and returns a message_id', async () => {
  const res = await postV2({
    origin: AGENT, target: 'peer', kind: 'request', body: 'please review',
    session_ref: AGENT, idempotency_key: 'v2msg:1', ttl_seconds: 3600, execution_mode: 'read',
  })
  assert.equal(res.status, 200)
  const data = await res.json()
  assert.equal(data.created, true)
  assert.match(data.message_id, /^[0-9a-f]{32}$/)
  assert.equal(data.protocol_version, 3)
  assert.ok(v2Store.get(data.message_id))
})

test('legacy v2 fixture remains compatible without newer optional fields or lease tokens', async () => {
  const createdResponse = await postV2(LEGACY_V2_REQUEST_FIXTURE)
  assert.equal(createdResponse.status, 200)
  const created = await createdResponse.json()
  assert.equal(created.created, true)

  const pullResponse = await postV2({ agent: 'peer', limit: 8 }, { agent: 'peer', path: '/v1/pull' })
  assert.equal(pullResponse.status, 200)
  const pulled = (await pullResponse.json()).messages.find((message) => message.message_id === created.message_id)
  assert.ok(pulled)
  assert.equal(pulled.execution_mode, 'read')
  assert.equal(pulled.session_ref, AGENT)
  assert.equal(pulled.context, undefined)
  assert.equal(pulled.topic, undefined)

  const ackResponse = await postV2(
    { agent: 'peer', message_id: created.message_id, outcome: 'completed' },
    { agent: 'peer', path: '/v1/ack' },
  )
  assert.equal(ackResponse.status, 200)
  assert.equal(v2Store.get(created.message_id).status, 'completed')
})

test('same-key retry returns the original message and root, with one queryable record', async () => {
  const payload = {
    origin: AGENT, target: 'peer', kind: 'request', body: 'please review',
    session_ref: AGENT, idempotency_key: 'v2msg:dup', ttl_seconds: 3600, execution_mode: 'read',
    topic: 'retry-record',
  }
  const first = await (await postV2(payload)).json()
  assert.equal(first.created, true)
  assert.ok(first.root_id)
  const second = await (await postV2({ ...payload, root_id: 'different-retry-root' })).json()
  assert.equal(second.created, false)
  assert.equal(second.message_id, first.message_id)
  assert.equal(second.root_id, first.root_id)
  assert.equal(second.will_wake, false)
  const records = v2Store.queryMessages(AGENT, { topic: payload.topic })
  assert.deepEqual(records.map((row) => row.message_id), [first.message_id])
  assert.equal(v2Store.get(second.message_id).root_id, first.root_id)

  const status = await postV2({ message_ids: [second.message_id] }, { path: '/v1/status' })
  assert.equal(status.status, 200)
  const { messages } = await status.json()
  assert.equal(messages.length, 1)
  assert.equal(messages[0].message_id, first.message_id)
  assert.equal(messages[0].status, 'queued')
})

test('idempotency is scoped to the authenticated origin and key, not body or session', async () => {
  const payload = {
    origin: AGENT, target: 'peer', kind: 'request', body: 'same request',
    session_ref: 'same-session', idempotency_key: 'v2msg:shared-key',
  }
  const other = 'other-sender'
  const first = await (await postV2(payload)).json()
  const otherSender = await (await postV2({ ...payload, origin: other }, { agent: other })).json()
  const otherKey = await (await postV2({ ...payload, idempotency_key: 'v2msg:other-key' })).json()
  const results = [first, otherSender, otherKey]
  assert.ok(results.every((result) => result.created === true))
  assert.equal(new Set(results.map((result) => result.message_id)).size, 3)
  assert.equal(new Set(results.map((result) => result.root_id)).size, 3)
  assert.equal(v2Store.get(otherSender.message_id).origin, other)
})

test('message limits count Unicode code points and preserve exact-boundary fields', async () => {
  const payload = {
    origin: AGENT, target: 'peer', kind: 'request', body: '🌐'.repeat(48000),
    context: '文'.repeat(48000), topic: '🌐'.repeat(200), session_ref: '会'.repeat(300),
    root_id: 'r'.repeat(64), idempotency_key: 'k'.repeat(120),
  }
  const response = await postV2(payload)
  assert.equal(response.status, 200)
  const stored = v2Store.get((await response.json()).message_id)
  for (const field of ['body', 'context', 'topic', 'session_ref', 'root_id', 'idempotency_key']) {
    assert.ok(stored[field] === payload[field], field)
  }
})

test('oversized message fields fail explicitly before insertion rather than being truncated', async () => {
  const payload = { origin: AGENT, target: 'peer', kind: 'request', body: 'fixture', idempotency_key: 'bounds' }
  const before = v2Store.counters.messages_created
  for (const [field, max] of Object.entries({
    body: 48000, context: 48000, topic: 200, session_ref: 300, idempotency_key: 120,
    root_id: 64, parent_id: 128, target: 64, origin: 64,
  })) {
    const response = await postV2({ ...payload, [field]: '🌐'.repeat(max + 1) })
    await assertSanitizedError(response, 413, 'field_too_long', ['🌐', SHARED])
  }
  assert.equal(v2Store.counters.messages_created, before)
})

test('invalid kind is rejected', async () => {
  const sensitive = 'invalid-kind-sensitive-body'
  const res = await postV2({
    origin: AGENT, target: 'peer', kind: 'nonsense', body: sensitive,
    session_ref: AGENT, idempotency_key: 'v2msg:badkind', ttl_seconds: 3600, execution_mode: 'read',
  })
  await assertSanitizedError(res, 400, 'bad_request', [sensitive, SHARED])
})

test('write mode is refused in Phase 1', async () => {
  const sensitive = 'write-mode-sensitive-body'
  const res = await postV2({
    origin: AGENT, target: 'peer', kind: 'request', body: 'please edit',
    session_ref: AGENT, idempotency_key: 'v2msg:write', ttl_seconds: 3600, execution_mode: 'write', context: sensitive,
  })
  await assertSanitizedError(res, 403, 'forbidden', [sensitive, SHARED])
})

test('reply without a parent is rejected', async () => {
  const res = await postV2({
    origin: AGENT, target: 'peer', kind: 'reply', body: 'done',
    session_ref: AGENT, idempotency_key: 'v2msg:reply', ttl_seconds: 300, parent_id: 'doesnotexist',
  })
  assert.equal(res.status, 404)
})

test('ACL: disallowed target is rejected', async () => {
  const sensitive = 'acl-sensitive-body'
  const res = await postV2({
    origin: AGENT, target: 'stranger', kind: 'request', body: sensitive,
    session_ref: AGENT, idempotency_key: 'v2msg:acl', ttl_seconds: 3600, execution_mode: 'read',
  })
  await assertSanitizedError(res, 403, 'forbidden', [sensitive, SHARED])
})

test('idempotency recovery failure maps to a sanitized 503 busy response', async (context) => {
  const sensitive = 'busy-sensitive-body'
  context.mock.method(v2Store, 'create', () => ({ message_id: 'missing-original', created: false }))
  const res = await postV2({
    origin: AGENT, target: 'peer', kind: 'request', body: sensitive,
    session_ref: AGENT, idempotency_key: 'v2msg:busy', ttl_seconds: 3600, execution_mode: 'read',
  })
  await assertSanitizedError(res, 503, 'busy', [sensitive, SHARED])
})

test('a valid reply to an existing parent inherits root/session/mode/topic', async () => {
  const created = await (await postV2({
    origin: AGENT, target: 'peer', kind: 'request', body: 'please review X',
    session_ref: 'sess-1', idempotency_key: 'v2msg:parent', ttl_seconds: 3600, execution_mode: 'read', topic: 'review-x',
  })).json()
  const parent = v2Store.get(created.message_id)
  assert.ok(parent)

  // Reply as 'peer' (unconfigured agent falls back to the shared secret).
  const replyPayload = {
    origin: 'peer', target: AGENT, kind: 'reply', body: 'done',
    session_ref: 'sess-1', idempotency_key: 'reply:' + created.message_id, ttl_seconds: 300,
    parent_id: created.message_id,
  }
  const replyBody = canonicalBody(replyPayload)
  const ts = String(Math.floor(Date.now() / 1000))
  const sig = makeSignature('peer', SHARED, 'POST', '/v1/messages', ts, replyBody)
  const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [SIGNATURE_HEADERS.agent]: 'peer',
      [SIGNATURE_HEADERS.timestamp]: ts,
      [SIGNATURE_HEADERS.signature]: sig,
    },
    body: replyBody,
  })
  assert.equal(res.status, 200)
  const replyData = await res.json()
  const stored = v2Store.get(replyData.message_id)
  assert.equal(stored.root_id, parent.root_id)
  assert.equal(stored.session_ref, parent.session_ref)
  assert.equal(stored.execution_mode, parent.execution_mode)
  assert.equal(stored.topic, parent.topic)
})

test('store-v2 persists across restarts and preserves idempotency', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-v2persist-'))
  const now = Date.now() / 1000
  try {
    const first = createV2Store({ dataDir: dir, persist: true })
    const created = first.create(
      {
        message_id: 'a'.repeat(32), root_id: 'b'.repeat(32), parent_id: null,
        origin: 'alpha', target: 'beta', kind: 'request', body: 'persist me',
        session_ref: 's', created_at: now, expires_at: now + 3600, execution_mode: 'read',
      },
      'alpha:key1',
    )
    assert.equal(created.created, true)
    first.close()

    const second = createV2Store({ dataDir: dir, persist: true })
    assert.ok(second.get(created.message_id), 'message must survive restart')
    assert.equal(second.get(created.message_id).body, 'persist me')
    // The same idempotency key must still dedupe after reload.
    const dup = second.create(
      {
        message_id: 'c'.repeat(32), root_id: 'd'.repeat(32), parent_id: null,
        origin: 'alpha', target: 'beta', kind: 'request', body: 'persist me',
        session_ref: 's', created_at: now, expires_at: now + 3600, execution_mode: 'read',
      },
      'alpha:key1',
    )
    assert.equal(dup.message_id, created.message_id)
    assert.equal(dup.created, false)
    second.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
