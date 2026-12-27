import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBrokerServer } from '../broker/src/server.js'
import { canSend, v2CanSend, verifyV2Request } from '../broker/src/v2-auth.js'
import { canonicalBody, makeSignature, SIGNATURE_HEADERS } from '../broker/src/protocol.js'

const SHARED = 'shared-secret-value'
const AGENT = 'v2test'
const DATA_DIR = mkdtempSync(join(tmpdir(), 'relay-v2auth-'))
let server
let port

before(async () => {
  const config = {
    host: '127.0.0.1', port: 0, secret: SHARED, tls: false, messageTtlDays: 7,
    persist: false, dataDir: DATA_DIR, agents: {},
  }
  server = createBrokerServer({ config })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  port = server.address().port
})

after(async () => {
  await new Promise((resolve) => server.close(resolve))
  rmSync(DATA_DIR, { recursive: true, force: true })
})

function v2Headers(method, path, payload, agent = AGENT) {
  const body = Buffer.isBuffer(payload) ? payload : canonicalBody(payload)
  const ts = String(Math.floor(Date.now() / 1000))
  const signature = makeSignature(agent, SHARED, method, path, ts, body)
  return {
    'content-type': 'application/json',
    [SIGNATURE_HEADERS.agent]: agent,
    [SIGNATURE_HEADERS.timestamp]: ts,
    [SIGNATURE_HEADERS.signature]: signature,
  }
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

test('v2CanSend: absent ACLs allow read and continue but never grant write', () => {
  for (const config of [{}, { agents: {} }, { agents: { sender: { allowedTargets: null } } }]) {
    assert.equal(v2CanSend(config, 'sender', 'peer', 'read'), true)
    assert.equal(v2CanSend(config, 'sender', 'peer', 'continue'), true)
    assert.equal(v2CanSend(config, 'sender', 'peer', 'write'), false)
  }
})

test('v2CanSend: only read and continue inherit legacy allowedTargets', () => {
  const config = { agents: { sender: { allowedTargets: ['peer'], allowedContinueTargets: null } } }
  for (const mode of ['read', 'continue']) {
    assert.equal(v2CanSend(config, 'sender', 'peer', mode), true)
    assert.equal(v2CanSend(config, 'sender', 'other', mode), false)
  }
  assert.equal(v2CanSend(config, 'sender', 'peer', 'write'), false)
})

test('v2CanSend: mode-specific lists replace rather than extend the legacy ACL', () => {
  const config = { agents: { sender: {
    allowedTargets: ['legacy'], allowedReadTargets: [],
    allowedContinueTargets: ['next'], allowedWriteTargets: ['writer'],
  } } }
  for (const mode of ['read', 'continue', 'write']) {
    assert.equal(v2CanSend(config, 'sender', 'legacy', mode), false)
    assert.equal(v2CanSend(config, 'sender', 'next', mode), mode === 'continue')
    assert.equal(v2CanSend(config, 'sender', 'writer', mode), mode === 'write')
  }
})

test('legacy canSend export remains compatible beside mode-aware v2CanSend', () => {
  const config = { agents: { sender: { allowedTargets: ['peer'] } } }
  assert.equal(canSend(config, 'sender', 'peer'), true)
  assert.equal(canSend(config, 'sender', 'other'), false)
  assert.equal(canSend(config, 'unknown', 'peer'), true)
  assert.equal(v2CanSend(config, 'sender', 'peer', 'write'), false)
})

test('GET /healthz is public and reports v2 protocol metadata', async () => {
  const res = await fetch(`http://127.0.0.1:${port}/healthz`)
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.ok, true)
  assert.equal(body.protocol_version, 3)
  assert.equal(body.broker, 'dsh-agent-relay')
  assert.ok(Array.isArray(body.agents))
  // The self-use peers tool reads queues + last_pull_at — they must be present.
  assert.ok(body.queues && typeof body.queues === 'object', 'healthz must include per-agent queues')
  assert.ok(body.last_pull_at && typeof body.last_pull_at === 'object', 'healthz must include last_pull_at')
})

test('a v2-signed request to a protected endpoint authenticates', async () => {
  const payload = { agent: AGENT, limit: 1 }
  const res = await fetch(`http://127.0.0.1:${port}/v1/pull`, {
    method: 'POST',
    headers: v2Headers('POST', '/v1/pull', payload),
    body: canonicalBody(payload),
  })
  assert.notEqual(res.status, 401, 'v2 signature must authenticate')
})

test('agent header length is bounded even when the JSON agent is omitted', async () => {
  const path = '/v1/recent'
  const body = canonicalBody({ limit: 1 })
  for (const [agent, status] of [['a'.repeat(64), 200], ['a'.repeat(65), 431]]) {
    const headers = v2Headers('POST', path, body, agent)
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers, body })
    assert.equal(response.status, status)
    const data = await response.json()
    if (status === 431) assert.equal(data.error.code, 'field_too_long')
  }
  const config = { secret: SHARED, agents: {} }
  for (const [agent, status] of [['😀'.repeat(64), undefined], ['😀'.repeat(65), 431]]) {
    const result = verifyV2Request(
      { method: 'POST', url: path, headers: v2Headers('POST', path, body, agent) },
      body,
      config,
    )
    assert.equal(result.ok, status === undefined)
    if (status !== undefined) assert.equal(result.status, status)
  }
})

test('signature verification preserves UTF-8 and whitespace for original buffers and strings', () => {
  const path = '/v1/recent'
  const raw = ' { "label": "界🌐", "limit": 1 }\n'
  const body = Buffer.from(raw)
  const req = { method: 'POST', url: path, headers: v2Headers('POST', path, body) }
  const config = { secret: SHARED, agents: {} }
  assert.equal(verifyV2Request(req, body, config).ok, true)
  assert.equal(verifyV2Request(req, raw, config).ok, true)
  assert.equal(verifyV2Request(req, raw.trim(), config).status, 401)
})

test('a signed multibyte request exactly 1 MiB is accepted', async () => {
  const path = '/v1/recent'
  const body = Buffer.alloc(1024 * 1024, 0x20)
  body.write('{"label":"中文🌐","limit":1}', 'utf8')
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST', headers: v2Headers('POST', path, body), body,
  })
  assert.equal(response.status, 200)
  assert.deepEqual((await response.json()).messages, [])
})

test('a tampered v2 signature is rejected with 401', async () => {
  const payload = { agent: AGENT, limit: 1, body: 'signature-sensitive-body' }
  const headers = v2Headers('POST', '/v1/pull', payload)
  headers[SIGNATURE_HEADERS.signature] = '0'.repeat(64)
  const res = await fetch(`http://127.0.0.1:${port}/v1/pull`, {
    method: 'POST',
    headers,
    body: canonicalBody(payload),
  })
  await assertSanitizedError(res, 401, 'unauthenticated', ['signature-sensitive-body', SHARED])
})

test('authenticated malformed JSON maps to a sanitized 400 bad_request', async () => {
  const raw = Buffer.from('{"agent":"v2test","body":"malformed-sensitive-body",', 'utf8')
  const path = '/v1/pull'
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: v2Headers('POST', path, raw),
    body: raw,
  })
  await assertSanitizedError(res, 400, 'bad_request', ['malformed-sensitive-body', SHARED])
})

test('authenticated agent mismatch maps to a sanitized 403 forbidden', async () => {
  const payload = { agent: 'other-agent', limit: 1, body: 'identity-sensitive-body' }
  const path = '/v1/pull'
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: v2Headers('POST', path, payload),
    body: canonicalBody(payload),
  })
  await assertSanitizedError(res, 403, 'forbidden', ['identity-sensitive-body', SHARED])
})

test('missing v2 authentication material maps to a sanitized 401', async () => {
  const credential = 'header-credential-sensitive'
  const res = await fetch(`http://127.0.0.1:${port}/v1/recent`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [SIGNATURE_HEADERS.agent]: credential,
    },
    body: '{}',
  })
  await assertSanitizedError(res, 401, 'unauthenticated', [credential, SHARED])
})

test('a v1-shaped request is refused rather than silently served', async () => {
  // The v1 generation was removed on 2026-09-19: without X-Agent-Relay-Agent we
  // cannot even name the caller, so this must fail fast and explain itself.
  const res = await fetch(`http://127.0.0.1:${port}/peers`, {
    headers: {
      'x-relay-agent': 'v1agent',
      'x-relay-timestamp': String(Math.floor(Date.now() / 1000)),
      'x-relay-signature': 'a'.repeat(64),
    },
  })
  await assertSanitizedError(res, 400, 'bad_request', ['v1agent', SHARED])
})
