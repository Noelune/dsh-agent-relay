import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBrokerServer } from '../broker/src/server.js'
import { createV2Store } from '../broker/src/store-v2.js'
import { canonicalBody, makeSignature, SIGNATURE_HEADERS } from '../broker/src/protocol.js'
import { startBroker } from './helpers/broker.mjs'

const SHARED = 'shared-secret-value'
const DATA_DIR = mkdtempSync(join(tmpdir(), 'relay-v2adv-'))
let server
let port
let v2Store

before(async () => {
  const config = {
    host: '127.0.0.1', port: 0, secret: SHARED, tls: false, messageTtlDays: 7,
    persist: false, dataDir: DATA_DIR,
    leaseSeconds: 600, maxAttempts: 1, notifyFailedToSender: true,
    agents: {
      alpha: {
        allowedReadTargets: ['beta'],
        allowedContinueTargets: ['beta'],
        allowedWriteTargets: ['gamma'],
      },
      // 'free' has no entry → permissive (may send to anyone)
    },
  }
  v2Store = createV2Store({ dataDir: DATA_DIR, persist: false, leaseSeconds: 600, maxAttempts: 1 })
  server = createBrokerServer({ config, storeV2: v2Store })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  port = server.address().port
})

after(async () => {
  await new Promise((resolve) => server.close(resolve))
  v2Store.close()
  rmSync(DATA_DIR, { recursive: true, force: true })
})

function v2Fetch(agent, method, path, payload, brokerPort = port) {
  const body = canonicalBody(payload)
  const ts = String(Math.floor(Date.now() / 1000))
  const signature = makeSignature(agent, SHARED, method, path, ts, body)
  return fetch(`http://127.0.0.1:${brokerPort}${path}`, {
    method,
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

async function create(origin, target, mode, body, key) {
  const res = await v2Fetch(origin, 'POST', '/v1/messages', {
    origin, target, kind: 'request', body, session_ref: origin,
    idempotency_key: key, ttl_seconds: 3600, execution_mode: mode,
  })
  return res
}

async function pull(agent) {
  const res = await v2Fetch(agent, 'POST', '/v1/pull', { agent, limit: 8 })
  return (await res.json()).messages
}

async function ack(agent, messageId, outcome, error) {
  const payload = { agent, message_id: messageId, outcome }
  if (error) payload.error = error
  return v2Fetch(agent, 'POST', '/v1/ack', payload)
}

test('page limits preserve legacy numeric coercion and caps', async () => {
  for (const [path, max] of [['/v1/pull', 8], ['/v1/recent', 50], ['/v1/messages/query', 100], ['/v1/admin/status', 100]]) {
    const accepted = await v2Fetch('pager', 'POST', path, { limit: max })
    assert.equal(accepted.status, 200, path)
    assert.deepEqual((await accepted.json()).messages, [])
    for (const limit of [max + 1, 0, -1, 1.5, '2', null]) {
      const compatible = await v2Fetch('pager', 'POST', path, { limit })
      assert.equal(compatible.status, 200, `${path} limit=${String(limit)}`)
      assert.deepEqual((await compatible.json()).messages, [], `${path} limit=${String(limit)}`)
    }
  }
})

test('pull page cap applies to populated results, not only empty compatibility fixtures', async () => {
  const created = []
  for (let index = 0; index < 9; index++) {
    const response = await create('pager', 'pager', 'read', `page-cap-${index}`, `page-cap:${index}`)
    assert.equal(response.status, 200)
    created.push((await response.json()).message_id)
  }

  const firstPage = await pull('pager')
  assert.equal(firstPage.length, 8)
  assert.equal(new Set(firstPage.map((message) => message.message_id)).size, 8)
  assert.ok(firstPage.every((message) => created.includes(message.message_id)))

  const firstPageIds = new Set(firstPage.map((message) => message.message_id))
  for (const message of firstPage) {
    const response = await ack('pager', message.message_id, 'completed')
    assert.equal(response.status, 200)
  }
  const secondPage = await pull('pager')
  assert.equal(secondPage.length, 1)
  assert.ok(!firstPageIds.has(secondPage[0].message_id))
  assert.equal((await ack('pager', secondPage[0].message_id, 'completed')).status, 200)
})

test('status preserves the legacy page cap while validating individual ID lengths', async () => {
  const status = (message_ids) => v2Fetch('pager', 'POST', '/v1/status', { message_ids })
  const ids = Array.from({ length: 100 }, (_, index) => `fixture-${index}`)
  const accepted = await status(ids)
  assert.equal(accepted.status, 200)
  assert.equal((await accepted.json()).messages.length, 100)
  const tooMany = await status([...ids, 'extra'])
  assert.equal(tooMany.status, 200)
  assert.equal((await tooMany.json()).messages.length, 100)
  const tooLong = await status(['x'.repeat(129)])
  assert.equal(tooLong.status, 413)
  assert.equal((await tooLong.json()).error.code, 'field_too_long')
})

test('oversized routing and query fields are rejected before store operations', async () => {
  for (const [path, field, max] of [
    ['/v1/pull', 'match_root_id', 64], ['/v1/messages/query', 'root_id', 64],
    ['/v1/messages/query', 'topic', 200], ['/v1/ack', 'error', 300],
    ['/v1/lease/renew', 'lease_token', 128], ['/v1/admin/cancel', 'message_id', 128],
    ['/v1/admin/requeue', 'message_id', 128],
  ]) {
    const response = await v2Fetch('pager', 'POST', path, { message_id: 'fixture', [field]: 'x'.repeat(max + 1) })
    assert.equal(response.status, 413, `${path} ${field}`)
    assert.equal((await response.json()).error.code, 'field_too_long')
  }
})

test('per-mode ACL: read to an allowed target succeeds', async () => {
  const res = await create('alpha', 'beta', 'read', 'review the diff', 'acl:read-ok')
  assert.equal(res.status, 200)
})

test('per-mode ACL: read to a target not in allowed_read_targets is forbidden', async () => {
  const res = await create('alpha', 'stranger', 'read', 'hi', 'acl:read-deny')
  assert.equal(res.status, 403)
})

test('per-mode ACL: write to an allowed_write_target succeeds', async () => {
  const res = await create('alpha', 'gamma', 'write', 'please edit workspace', 'acl:write-ok')
  assert.equal(res.status, 200)
})

test('per-mode ACL: write to a target not in allowed_write_targets is forbidden', async () => {
  const res = await create('alpha', 'beta', 'write', 'please edit', 'acl:write-deny')
  assert.equal(res.status, 403)
})

test('per-mode ACL: an agent without a config entry may send to anyone', async () => {
  const res = await create('free', 'whoever', 'read', 'ping', 'acl:free')
  assert.equal(res.status, 200)
})

test('per-mode ACL: write is closed for an agent without a config entry', async () => {
  const res = await create('free', 'whoever', 'write', 'please edit', 'acl:free-write')
  assert.equal(res.status, 403)
})

test('per-mode ACL: continue uses the continue whitelist', async () => {
  // alpha allowed_continue_targets = ['beta']; 'gamma' is only in write targets.
  const ok = await create('alpha', 'beta', 'continue', 'continue on it', 'acl:cont-ok')
  assert.equal(ok.status, 200)
  const denied = await create('alpha', 'gamma', 'continue', 'continue there', 'acl:cont-deny')
  assert.equal(denied.status, 403)
})

for (const outcome of ['completed', 'retry']) {
  test(`strict ack: ${outcome} requires the current lease before and after redelivery`, async (context) => {
    const broker = await startBroker({ secret: SHARED, maxAttempts: 3 })
    context.after(() => broker.stop())
    broker.config.requireLeaseToken = true
    const { store } = broker
    const now = Date.now() / 1000
    const agent = 'receiver'
    const { message_id } = store.create({
      message_id: 'lease-test', origin: 'sender', target: agent, kind: 'request', body: 'fixture',
      created_at: now - 90, expires_at: now + 3600,
    }, 'lease-test')
    const postAck = (leaseToken, error = 'lease-sensitive-body') => {
      const payload = { agent, message_id, outcome, error }
      if (leaseToken !== undefined) payload.lease_token = leaseToken
      return v2Fetch(agent, 'POST', '/v1/ack', payload, broker.port)
    }
    const expectConflict = async (leaseToken) => {
      const response = await postAck(leaseToken)
      await assertSanitizedError(response, 409, 'lease_mismatch', ['lease-sensitive-body', SHARED, ...(leaseToken ? [String(leaseToken)] : [])])
      assert.equal(store.get(message_id).status, 'leased')
    }

    const [expired] = store.pull(agent, now - 60, { leaseSeconds: 15 })
    await expectConflict(expired.lease_token)
    await expectConflict()

    const [current] = store.pull(agent, now)
    assert.ok(current.lease_token && current.lease_token !== expired.lease_token)
    await expectConflict(expired.lease_token)
    await expectConflict()
    await expectConflict('  ')
    await expectConflict([current.lease_token])
    assert.ok(store.get(message_id).lease_token === current.lease_token)

    const ackSpy = context.mock.method(store, 'ack')
    const accepted = await postAck(current.lease_token)
    assert.equal(accepted.status, 200)
    assert.equal(ackSpy.mock.callCount(), 1)
    assert.ok(ackSpy.mock.calls[0].arguments[5] === current.lease_token)
    assert.equal(ackSpy.mock.calls[0].arguments[6], true)
    assert.equal(store.get(message_id).status, outcome === 'completed' ? 'completed' : 'queued')
  })
}

test('strict ack rejects typed and overlong Unicode tokens before storage', async (context) => {
  const broker = await startBroker({ secret: SHARED, maxAttempts: 3 })
  context.after(() => broker.stop())
  broker.config.requireLeaseToken = true
  const { store } = broker
  const now = Date.now() / 1000
  const agent = 'token-boundary-worker'
  const { message_id: messageId } = store.create({
    message_id: 'token-boundary-test', origin: 'sender', target: agent, kind: 'request', body: 'fixture',
    created_at: now, expires_at: now + 3600,
  }, 'token-boundary-test')
  const [leased] = store.pull(agent, now, { leaseSeconds: 15 })
  assert.ok(leased.lease_token)
  const ackSpy = context.mock.method(store, 'ack')
  const cases = [
    [{ lease_token: ['forged-token'] }, 409, 'lease_mismatch'],
    [{ lease_token: null }, 409, 'lease_mismatch'],
    [{ lease_token: '🧪'.repeat(129) }, 413, 'field_too_long'],
  ]

  for (const [extra, status, code] of cases) {
    const response = await v2Fetch(agent, 'POST', '/v1/ack', {
      agent, message_id: messageId, outcome: 'completed', ...extra,
    }, broker.port)
    await assertSanitizedError(response, status, code, [SHARED, 'forged-token'])
  }
  assert.equal(ackSpy.mock.callCount(), 0)
  assert.equal(store.get(messageId).status, 'leased')
})

test('compatibility ack: only an omitted token takes the legacy path after a conflict', async (context) => {
  const agent = 'compat-worker'
  const created = await create('sender', agent, 'read', 'fixture', 'compat-ack')
  const { message_id } = await created.json()
  await pull(agent)
  const ackSpy = context.mock.method(v2Store, 'ack')
  const sensitive = 'compat-lease-sensitive-body'
  const rejected = await v2Fetch(agent, 'POST', '/v1/ack', {
    message_id, outcome: 'retry', lease_token: 'stale-fixture', error: sensitive,
  })
  await assertSanitizedError(rejected, 409, 'lease_mismatch', [sensitive, 'stale-fixture', SHARED])
  assert.equal(ackSpy.mock.callCount(), 1)
  assert.equal(v2Store.get(message_id).status, 'leased')
  const accepted = await ack(agent, message_id, 'completed')
  assert.equal(accepted.status, 200)
  assert.equal(ackSpy.mock.calls[1].arguments[6], false)
  assert.equal(v2Store.get(message_id).status, 'completed')
})

test('lease renew conflict maps to a sanitized 409 lease_mismatch', async () => {
  const agent = 'renew-worker'
  const created = await create('renew-sender', agent, 'read', 'renew fixture', 'renew-conflict')
  const messageId = (await created.json()).message_id
  const pulled = await pull(agent)
  assert.ok(pulled.some((message) => message.message_id === messageId))
  const staleToken = 'renew-sensitive-credential'
  const response = await v2Fetch(agent, 'POST', '/v1/lease/renew', {
    message_id: messageId, lease_token: staleToken, lease_seconds: 30,
  })
  await assertSanitizedError(response, 409, 'lease_mismatch', [staleToken, SHARED])
})

test('lease renew with the current token extends the active lease', async () => {
  const agent = 'renew-success-worker'
  const created = await create('renew-success-sender', agent, 'read', 'renew success fixture', 'renew-success')
  const messageId = (await created.json()).message_id
  const pullResponse = await v2Fetch(agent, 'POST', '/v1/pull', { agent, limit: 8, lease_seconds: 15 })
  assert.equal(pullResponse.status, 200)
  const [leased] = (await pullResponse.json()).messages
  assert.equal(leased.message_id, messageId)
  assert.ok(leased.lease_token)

  const response = await v2Fetch(agent, 'POST', '/v1/lease/renew', {
    message_id: messageId, lease_token: leased.lease_token, lease_seconds: 30,
  })
  assert.equal(response.status, 200)
  const renewed = await response.json()
  assert.equal(renewed.ok, true)
  assert.ok(renewed.lease_until > leased.lease_until)
  const stored = v2Store.get(messageId)
  assert.equal(stored.status, 'leased')
  assert.equal(stored.lease_token, leased.lease_token)
  assert.equal(stored.lease_until, renewed.lease_until)
})

test('unexpected ack and renew storage failures become sanitized 503 busy responses', async (context) => {
  const errorLog = context.mock.method(console, 'error', () => {})
  const agent = 'fault-worker'
  const created = await create('fault-sender', agent, 'read', 'fault fixture', 'ack-storage-fault')
  const messageId = (await created.json()).message_id
  const [leased] = await pull(agent)
  assert.equal(leased.message_id, messageId)
  const sensitive = 'storage-failure-sensitive-body'
  context.mock.method(v2Store, 'ack', () => {
    throw new Error(`${sensitive} ${SHARED}`)
  })

  const response = await v2Fetch(agent, 'POST', '/v1/ack', {
    agent, message_id: messageId, outcome: 'completed', lease_token: leased.lease_token, error: sensitive,
  })
  await assertSanitizedError(response, 503, 'busy', [sensitive, SHARED, leased.lease_token])
  assert.equal(v2Store.get(messageId).status, 'leased')

  const renewAgent = 'renew-fault-worker'
  const renewCreated = await create('fault-sender', renewAgent, 'read', 'renew fault fixture', 'renew-storage-fault')
  const renewMessageId = (await renewCreated.json()).message_id
  const [renewLeased] = await pull(renewAgent)
  assert.equal(renewLeased.message_id, renewMessageId)
  const renewSensitive = 'renew-storage-failure-sensitive-body'
  context.mock.method(v2Store, 'renewLease', () => {
    throw new Error(`${renewSensitive} ${SHARED}`)
  })
  const renewResponse = await v2Fetch(renewAgent, 'POST', '/v1/lease/renew', {
    message_id: renewMessageId, lease_token: renewLeased.lease_token, lease_seconds: 30,
  })
  await assertSanitizedError(renewResponse, 503, 'busy', [renewSensitive, SHARED, renewLeased.lease_token])
  assert.equal(v2Store.get(renewMessageId).status, 'leased')
  assert.equal(errorLog.mock.callCount(), 2)
})

test('notification sweep faults do not break delivery or a successful retry ack', async (context) => {
  const agent = 'notify-fault-worker'
  const created = await create('notify-fault-sender', agent, 'read', 'notification fault fixture', 'notify:fault')
  const messageId = (await created.json()).message_id
  const sensitive = 'notification-storage-sensitive-detail'
  context.mock.method(v2Store, 'getFailedToNotify', () => {
    throw new Error(sensitive)
  })
  const errorLog = context.mock.method(console, 'error', () => {})

  const pullResponse = await v2Fetch(agent, 'POST', '/v1/pull', { agent, limit: 8 })
  assert.equal(pullResponse.status, 200)
  const pulled = (await pullResponse.json()).messages
  assert.ok(pulled.some((message) => message.message_id === messageId))

  const ackResponse = await ack(agent, messageId, 'retry', 'worker failed')
  assert.equal(ackResponse.status, 200)
  assert.equal(v2Store.get(messageId).status, 'failed')
  assert.ok(errorLog.mock.callCount() >= 1)
})

test('notify_failed_to_sender: a failed request delivers an undelivered notice', async () => {
  const created = await create('reqr', 'worker', 'read', 'please verify X', 'notify:1')
  const messageId = (await created.json()).message_id
  await pull('worker') // worker leases it (attempts → 1)
  const retry = await ack('worker', messageId, 'retry', 'worker crashed')
  assert.equal(retry.status, 200)
  // maxAttempts = 1 → the request is now failed and a notice was queued to reqr.
  const inbox = await pull('reqr')
  const notice = inbox.find((m) => m.kind === 'reply' && m.parent_id === messageId)
  assert.ok(notice, 'sender must receive an undelivered notice')
  assert.ok(notice.body.includes('未能送达'))
  assert.equal(notice.origin, 'worker')
  assert.equal(notice.target, 'reqr')
})

test('notify_failed_to_sender: exactly one notice is produced', async () => {
  const created = await create('reqr2', 'worker', 'read', 'please verify Y', 'notify:2')
  const messageId = (await created.json()).message_id
  await pull('worker')
  await ack('worker', messageId, 'retry', 'crashed')
  // Pull repeatedly — the notice must appear exactly once across all pulls
  // (it is leased on first delivery and never re-delivered).
  const p1 = await pull('reqr2')
  const p2 = await pull('reqr2')
  const p3 = await pull('reqr2')
  const notices = [...p1, ...p2, ...p3].filter((m) => m.kind === 'reply' && m.parent_id === messageId)
  assert.equal(notices.length, 1)
})

test('admin/status lists stuck messages and drops them once completed', async () => {
  const created = await create('boss', 'worker', 'read', 'stuck task', 'admin:1')
  const messageId = (await created.json()).message_id
  const statusRes = await v2Fetch('worker', 'POST', '/v1/admin/status', { agent: 'worker', limit: 10 })
  const stuck = (await statusRes.json()).messages
  assert.ok(stuck.some((m) => m.message_id === messageId && m.status === 'queued'))
  // Acknowledge it, then admin/status must no longer list it.
  await pull('worker')
  await ack('worker', messageId, 'completed')
  const after = await (await v2Fetch('worker', 'POST', '/v1/admin/status', { agent: 'worker', limit: 10 })).json()
  assert.ok(!after.messages.some((m) => m.message_id === messageId))
})
