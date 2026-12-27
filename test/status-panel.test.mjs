import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  buildRelayStatusSnapshot,
  mapRelayMessage,
  mapRelayPeer,
  sanitizeRelayError,
} from '../lib/status-panel.js'

test('status snapshot maps queue data without exposing secrets', () => {
  const snapshot = buildRelayStatusSnapshot({
    cfg: { endpoint: 'http://relay-user:never-return-this@127.0.0.1:19121', agent: 'dsh', secret: 'never-return-this' },
    peers: [{ agent: 'codex', online: true, last_seen_seconds: 2, queued: 3, leased: 1, failed: 0, expired: 2 }],
    messages: [{ message_id: 'aabbccddeeff00112233445566778899', origin: 'dsh', target: 'codex', kind: 'request', status: 'completed', created_at: 1710000000, body: 'private body', context: 'private context' }],
    protocolVersion: 2,
    lastError: 'secret=never-return-this',
    connected: true,
    now: new Date('2024-03-09T16:00:00.000Z'),
  })
  assert.equal(snapshot.broker.connected, true)
  assert.equal(snapshot.broker.protocolVersion, 2)
  assert.equal('endpoint' in snapshot.broker, false)
  assert.deepEqual(snapshot.peers[0], { agent: 'codex', online: true, lastSeenSeconds: 2, queued: 3, leased: 1, failed: 0, expired: 2 })
  assert.deepEqual(snapshot.recentMessages[0], { direction: 'out', peer: 'codex', kind: 'request', status: 'completed', timestamp: '2024-03-09T16:00:00.000Z' })
  assert.ok(!JSON.stringify(snapshot).includes('never-return-this'))
  assert.ok(!JSON.stringify(snapshot).includes('private body'))
  assert.ok(!JSON.stringify(snapshot).includes('private context'))
})

test('failed reply status shows the worker reason without exposing the broker envelope', () => {
  const lastError = 'message reply handling failed: reply steer failed'
  const snapshot = buildRelayStatusSnapshot({
    cfg: { agent: 'dsh' }, connected: true, lastError,
    messages: [{
      message_id: 'reply', origin: 'peer', target: 'dsh', kind: 'reply', status: 'failed',
      body: 'x1', context: 'x2', lease_token: 'x3', last_error: 'x4', session_ref: 'x5',
    }],
  })
  assert.equal(snapshot.lastError, lastError)
  assert.equal(snapshot.recentMessages[0].status, 'failed')
  assert.doesNotMatch(JSON.stringify(snapshot), /x[1-5]/)
})

test('status mappers normalize partial broker records and cap lists', () => {
  assert.deepEqual(mapRelayPeer({ agent: 'claude' }), { agent: 'claude', online: false, lastSeenSeconds: null, queued: 0, leased: 0, failed: 0, expired: 0 })
  assert.deepEqual(mapRelayMessage({ message_id: 'm-1234567890', origin: 'hermes', target: 'dsh', created_at: 1710000000 }, 'dsh'), { direction: 'in', peer: 'hermes', kind: 'message', status: 'unknown', timestamp: '2024-03-09T16:00:00.000Z' })
  const snapshot = buildRelayStatusSnapshot({
    cfg: { endpoint: 'http://127.0.0.1:19121', agent: 'dsh' },
    peers: Array.from({ length: 25 }, (_, index) => ({ agent: `peer-${index}` })),
    messages: Array.from({ length: 25 }, (_, index) => ({ message_id: `message-${index}`, origin: 'dsh', target: 'codex', created_at: 1710000000 })),
    connected: true,
  })
  assert.equal(snapshot.peers.length, 20)
  assert.equal(snapshot.recentMessages.length, 20)
})

async function loadHost(context) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-status-'))
  context.after(() => rmSync(dir, { recursive: true, force: true }))
  cpSync(new URL('../lib', import.meta.url), join(dir, 'lib'), { recursive: true })
  const stub = join(dir, 'node_modules', '@deepseek-ai', 'dsh-tools')
  mkdirSync(stub, { recursive: true })
  cpSync(new URL('../test-fixtures/dsh-tools-stub/index.js', import.meta.url), join(stub, 'index.js'))
  writeFileSync(join(stub, 'package.json'), JSON.stringify({ type: 'module', main: 'index.js' }))
  const { createStatusReader } = await import(pathToFileURL(join(dir, 'lib', 'index.js')))
  const { createRelayTools } = await import(pathToFileURL(join(dir, 'lib', 'relay-tools.js')))
  return { createStatusReader, createRelayTools }
}

test('status snapshot and peer tool share broker presence, legacy fallback and queue counts', async (context) => {
  const { createRelayTools } = await loadHost(context)
  context.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const health = {
    ok: true, protocol_version: 3, agents: Object.freeze(['x5', 'x4', 'x3', 'x2', 'x1']),
    presence: { x1: { online: false, age_seconds: 2 }, x2: { online: true, age_seconds: 120 } },
    last_pull_at: { x1: 999, x3: 910, x4: 909 },
    queues: { x1: { queued: 2, leased: 1, failed: 3, expired: 4, completed: 5 } },
  }
  const cfg = { agent: 'x1', endpoint: 'x6', circleMembers: [] }
  const snapshot = buildRelayStatusSnapshot({ cfg, health, now: new Date() })
  assert.equal(snapshot.broker.connected, true)
  assert.equal(snapshot.broker.protocolVersion, 3)
  assert.deepEqual(snapshot.peers.map((peer) => [peer.agent, peer.online, peer.lastSeenSeconds]), [
    ['x1', false, 2], ['x2', true, 120], ['x3', true, 90], ['x4', false, 91], ['x5', false, null],
  ])
  assert.deepEqual(snapshot.peers[0], {
    agent: 'x1', online: false, lastSeenSeconds: 2, queued: 2, leased: 1, failed: 3, expired: 4,
  })
  const tools = createRelayTools({ cfg, getClient: () => ({ health: async () => health }) })
  const result = await tools.executePeers()
  assert.deepEqual(result.peers.map(mapRelayPeer), snapshot.peers)
  assert.equal(result.peers[0].completed, 5)
  assert.equal(result.peers[0].last_seen_seconds, 2)
})

function statusClient() {
  const calls = { health: 0, recent: 0 }
  return {
    agent: 'x1', endpoint: 'x2', calls,
    async health() {
      calls.health++
      return { ok: true, protocol_version: 3, agents: ['x3'], queues: { x3: { queued: calls.health } } }
    },
    async recent(limit) {
      calls.recent++
      assert.equal(limit, 20)
      return [{ origin: this.agent, target: 'x3', kind: 'reply', status: 'queued', body: 'x4', context: 'x5', lease_token: 'x6' }]
    },
  }
}

test('status reader shares ten concurrent reads, then refreshes once after the TTL', async (context) => {
  const { createStatusReader } = await loadHost(context)
  context.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const client = statusClient()
  const read = createStatusReader({ getClient: () => client, getLastError: () => 'x7' })
  const batch = () => Promise.all(Array.from({ length: 10 }, () => read()))
  const waiting = batch()
  context.mock.timers.tick(6000)
  const concurrent = read()
  const first = await waiting
  assert.deepEqual(await concurrent, first[0])
  assert.deepEqual(client.calls, { health: 1, recent: 1 })
  for (const snapshot of first) assert.deepEqual(snapshot, first[0])
  assert.equal(first[0].lastError, 'x7')
  assert.equal(first[0].refreshedAt, new Date().toISOString())
  assert.equal(first[0].recentMessages[0].direction, 'out')
  assert.doesNotMatch(JSON.stringify(first[0]), /x[2456]/)
  context.mock.timers.tick(4999)
  assert.deepEqual(await read(), first[0])
  assert.deepEqual(client.calls, { health: 1, recent: 1 })
  context.mock.timers.tick(1)
  const next = await batch()
  assert.deepEqual(client.calls, { health: 2, recent: 2 })
  assert.equal(next[0].refreshedAt, new Date().toISOString())
  assert.equal(next[0].peers[0].queued, 2)
})

test('status reader retries a failed health or recent query without caching private errors', async (context) => {
  const { createStatusReader } = await loadHost(context)
  for (const method of ['health', 'recent']) {
    const client = statusClient()
    const original = client[method]
    client[method] = async () => { throw new Error('x8') }
    const read = createStatusReader({ getClient: () => client, getLastError: () => null })
    const failed = await read()
    assert.ok(failed.lastError)
    assert.doesNotMatch(JSON.stringify(failed), /x8/)
    assert.equal(failed.broker.connected, method !== 'health')
    client[method] = original
    const recovered = await read()
    assert.equal(recovered.lastError, null)
    assert.equal(recovered.recentMessages.length, 1)
    assert.equal(recovered.peers.length, 1)
    assert.deepEqual(await read(), recovered)
    assert.equal(client.calls[method], 1)
  }
})

test('status reader isolates instances, clients and identities even across late completions', async (context) => {
  const { createStatusReader } = await loadHost(context)
  let client = statusClient()
  const options = { getClient: () => client, getLastError: () => null }
  const read = createStatusReader(options)
  const other = createStatusReader(options)
  await Promise.all([read(), other()])
  assert.deepEqual(client.calls, { health: 2, recent: 2 })
  client.agent = 'x9'
  assert.equal((await read()).agent, 'x9')
  client.endpoint = 'x8'
  await read()
  assert.deepEqual(client.calls, { health: 4, recent: 4 })
  client = statusClient()
  const pending = Promise.withResolvers()
  client.health = () => pending.promise
  const oldRead = read()
  client = statusClient()
  const fresh = await read()
  pending.resolve({ ok: true, agents: ['x9'] })
  assert.equal((await oldRead).peers[0].agent, 'x9')
  assert.equal(fresh.peers[0].agent, 'x3')
  assert.deepEqual(await read(), fresh)
  assert.deepEqual(client.calls, { health: 1, recent: 1 })
  const previous = client
  client = null
  const disconnected = await read()
  assert.equal(disconnected.agent, null)
  assert.equal(disconnected.broker.connected, false)
  assert.deepEqual(disconnected.recentMessages, [])
  client = previous
  await read()
  assert.deepEqual(client.calls, { health: 2, recent: 2 })
})

test('host route builds the complete status snapshot', async () => {
  const { readFileSync } = await import('node:fs')
  const source = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
  assert.match(source, /async function statusPayload\(\)/)
  assert.match(source, /buildRelayStatusSnapshot\(/)
  assert.match(source, /\/api\/dsh-agent-relay\/status/)
  assert.match(source, /await statusPayload\(\)/)
  assert.match(source, /inject = \['tools', 'agents', 'systemPrompt', 'timer', 'webServer'\]/)
  assert.match(source, /ctx\.webServer\.register\(/)
  assert.match(source, /'cache-control': 'no-store'/)
  assert.match(source, /loopback-only/)
})

test('sanitizeRelayError removes credential-like values and truncates output', () => {
  assert.equal(sanitizeRelayError(''), null)
  for (const [value, secret] of [
    ['token: abcdef', 'abcdef'],
    ['Authorization: Bearer auth-secret-123', 'auth-secret-123'],
    ['Cookie: relay_session=cookie-secret-123; theme=dark', 'cookie-secret-123'],
    ['X-Agent-Relay-Signature: 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'],
    ['lease_token=lease-secret-123', 'lease-secret-123'],
    ['session_ref=private-session', 'private-session'],
    ['broker rejected 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'],
  ]) assert.ok(!sanitizeRelayError(value).includes(secret))
  assert.ok(!sanitizeRelayError('Bearer xyz.123').includes('xyz.123'))
  assert.equal(sanitizeRelayError('x'.repeat(300)).length, 240)
})
