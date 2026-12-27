/**
 * Exercise stdio JSON-RPC against a live broker and inject delivery failures
 * at the tool-handler and output-stream boundaries.
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Readable } from 'node:stream'
import { createBrokerServer } from '../broker/src/server.js'
import { createV2Store } from '../broker/src/store-v2.js'
import { RelayClientV2 } from '../lib/client-v2.js'
import { makeToolHandler, resolveSettings, serve } from '../mcp/relay-mcp.mjs'

const SHARED = 'x1'
const HERE = resolve(fileURLToPath(import.meta.url), '..', '..')
const DATA_DIR = mkdtempSync(join(tmpdir(), 'relay-mcp-'))
let server
let port
let v2Store

before(async () => {
  const config = {
    host: '127.0.0.1', port: 0, secret: SHARED, tls: false, messageTtlDays: 7,
    persist: false, dataDir: DATA_DIR,
    leaseSeconds: 600, maxAttempts: 3, notifyFailedToSender: true,
    agents: { claude: {}, codex: {}, offlinepeer: {} },
  }
  v2Store = createV2Store({ dataDir: DATA_DIR, persist: false, leaseSeconds: 600, maxAttempts: 3 })
  server = createBrokerServer({ config, storeV2: v2Store })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  port = server.address().port
})

after(async () => {
  server.releaseWaiters?.()
  server.closeAllConnections?.()
  await new Promise((r) => server.close(r))
  v2Store.close()
  rmSync(DATA_DIR, { recursive: true, force: true })
})

/** Drive the MCP server as a host would: newline-delimited JSON-RPC over stdio. */
function mcpSession() {
  const child = spawn(process.execPath, [join(HERE, 'mcp', 'relay-mcp.mjs')], {
    env: { ...process.env, AGENT_RELAY_AGENT: 'claude', AGENT_RELAY_SECRET: SHARED, AGENT_RELAY_BROKER_URL: `http://127.0.0.1:${port}` },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', (c) => { stderr += c })
  const pending = new Map()
  let buffer = ''
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    buffer += chunk
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (!line) continue
      let message
      try { message = JSON.parse(line) } catch { continue }
      const settle = pending.get(message.id)
      if (settle) {
        pending.delete(message.id)
        settle(message)
      }
    }
  })
  let nextId = 1
  return {
    child,
    get stderr() { return stderr },
    request(method, params) {
      const id = nextId++
      return new Promise((resolvePromise, rejectPromise) => {
        pending.set(id, resolvePromise)
        setTimeout(() => {
          if (pending.delete(id)) rejectPromise(new Error(`MCP ${method} timed out; stderr:\n${stderr}`))
        }, 20_000).unref()
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      })
    },
    notify(method, params) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
    },
    close() {
      child.stdin.end()
      child.kill()
    },
  }
}

const contentText = (response) => (response.result?.content ?? []).map((c) => c.text ?? '').join('\n')

test('MCP invalid ask timeout stays finite for the client socket', () => {
  const settings = resolveSettings({ 'ask-timeout': 'Infinity' }, {}, {})
  assert.equal(settings.defaultAskSeconds, 240)
})

function inboxMessage(overrides = {}) {
  return {
    message_id: 'm1', root_id: 'r1', origin: 'peer', target: 'claude',
    kind: 'request', body: 'x1', execution_mode: 'read', lease_token: 'x2',
    ...overrides,
  }
}

test('initialize + tools/list expose the seven collaboration tools', async () => {
  const session = mcpSession()
  try {
    const init = await session.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test-host', version: '0' } })
    assert.equal(init.result.protocolVersion, '2025-06-18')
    assert.equal(init.result.serverInfo.name, 'agent-relay')
    assert.ok(init.result.instructions.includes('relay_ask'))

    const list = await session.request('tools/list', {})
    assert.deepEqual(
      list.result.tools.map((t) => t.name).sort(),
      ['relay_ack', 'relay_agents', 'relay_ask', 'relay_inbox', 'relay_reply', 'relay_send', 'relay_status'],
    )
    const ask = list.result.tools.find((t) => t.name === 'relay_ask')
    assert.deepEqual(ask.inputSchema.required, ['target', 'request'])
    assert.ok(ask.inputSchema.properties.idempotency_key)
    assert.ok(ask.inputSchema.properties.wait_offline)
    const send = list.result.tools.find((t) => t.name === 'relay_send')
    assert.ok(send.inputSchema.properties.idempotency_key)
    // Answering is a first-class tool: without it an MCP member can read a
    // request but cannot close the loop on the same conversation thread.
    const reply = list.result.tools.find((t) => t.name === 'relay_reply')
    assert.deepEqual(reply.inputSchema.required, ['parent_id', 'answer'])
    const ack = list.result.tools.find((t) => t.name === 'relay_ack')
    assert.deepEqual(ack.inputSchema.required, ['message_id'])
  } finally {
    session.close()
  }
})

test('relay_ask hands off and returns the peer answer in one call', async () => {
  const session = mcpSession()
  const peer = new RelayClientV2({ endpoint: `http://127.0.0.1:${port}`, agent: 'codex', secret: SHARED })
  try {
    // Keep the peer's presence fresh, as a live member would.
    await peer.pull({ limit: 1 })
    const inflight = session.request('tools/call', { name: 'relay_ask', arguments: { target: 'codex', request: '这个函数有并发问题吗？', timeout_seconds: 25 } })

    let question = null
    for (let i = 0; i < 40 && !question; i++) {
      await new Promise((r) => setTimeout(r, 100))
      const inbox = await peer.pull({ limit: 8 })
      question = inbox.find((m) => m.body.includes('并发问题'))
    }
    assert.ok(question, 'the request must reach the peer')
    assert.match(question.body, /并发问题/, 'the wire body is the raw request; framing is added at consumption')
    await peer.sendReply(question, '有：第 3 行缺少互斥。', `reply:${question.message_id}`)

    const response = await inflight
    const text = contentText(response)
    assert.match(text, /有：第 3 行缺少互斥/)
    assert.match(text, /codex 的回答/)
    assert.notEqual(response.result?.isError, true)
  } finally {
    session.close()
  }
})

test('relay_ask on an offline peer answers at once and keeps the request', async () => {
  const session = mcpSession()
  try {
    const started = Date.now()
    const response = await session.request('tools/call', { name: 'relay_ask', arguments: { target: 'offlinepeer', request: '在吗？' } })
    const text = contentText(response)
    assert.ok(Date.now() - started < 5000, 'must not burn the ask deadline')
    assert.match(text, /不在线/)
    assert.match(text, /message_id=/, 'the durable id is returned so the caller can follow up')
    const ids = [/id=([0-9a-f]{32})/.exec(text)?.[1]]
    assert.ok(ids[0])
    const status = await session.request('tools/call', { name: 'relay_status', arguments: { message_ids: ids } })
    assert.match(contentText(status), /queued/)
  } finally {
    session.close()
  }
})

test('MCP send and ask forward explicit idempotency keys and preserve identity', async () => {
  const sendArgs = []
  const askArgs = []
  const handler = makeToolHandler({
    async sendRequestDetailed(args) {
      sendArgs.push(args)
      return { message_id: 'm1', root_id: 'r1', target_online: true }
    },
    async ask(args) {
      askArgs.push(args)
      return { ok: false, reason: 'peer_offline', message_id: 'm1', root_id: 'r1', hint: 'x1' }
    },
  }, { agent: 'claude' })

  const first = await handler('relay_send', { target: 'peer', request: 'x1', idempotency_key: 'x2' })
  const duplicate = await handler('relay_send', { target: 'peer', request: 'x2', idempotency_key: 'x2' })
  assert.match(first.content[0].text, /message_id=m1 root_id=r1/)
  assert.match(duplicate.content[0].text, /message_id=m1 root_id=r1/)
  assert.equal(sendArgs.length, 2)
  assert.equal(sendArgs[0].idempotencyKey, 'x2')
  assert.equal(sendArgs[1].idempotencyKey, 'x2')
  assert.notEqual(sendArgs[0].body, sendArgs[1].body)

  const asked = await handler('relay_ask', { target: 'peer', request: 'x1', idempotency_key: 'x2' })
  assert.match(asked.content[0].text, /message_id=m1 root_id=r1/)
  assert.equal(askArgs[0].idempotencyKey, 'x2')
})

test('relay_ask shows received-but-unsettled instead of timeout', async () => {
  const handler = makeToolHandler({
    async ask() {
      return {
        ok: true, message_id: 'm1', reply: 'x2', reply_message_id: 'm2',
        waited_seconds: 1, settled: false, settle_error: { category: 'http', status: 409 },
      }
    },
  }, { agent: 'claude' })
  const response = await handler('relay_ask', { target: 'peer', request: 'x1' })
  const result = response.content[0].text
  assert.match(result, /x2/)
  assert.match(result, /已收到，确认未成功（http\/409）/)
  assert.doesNotMatch(result, /超时/)
  assert.notEqual(response.isError, true)
})

test('relay_agents reports who is awake, and relay_inbox drains what peers sent me', async () => {
  const session = mcpSession()
  const sender = new RelayClientV2({ endpoint: `http://127.0.0.1:${port}`, agent: 'codex', secret: SHARED })
  try {
    await sender.sendRequest({ target: 'claude', body: '帮我看下这份 diff', sessionRef: 'codex', idempotencyKey: 'mcp:inbox:1' })

    const agents = contentText(await session.request('tools/call', { name: 'relay_agents', arguments: {} }))
    assert.match(agents, /我是 claude/)
    assert.match(agents, /codex/)
    assert.match(agents, /offlinepeer/)

    const inbox = contentText(await session.request('tools/call', { name: 'relay_inbox', arguments: { limit: 4 } }))
    assert.match(inbox, /帮我看下这份 diff/)
    assert.match(inbox, /codex → 我/)
    assert.match(inbox, /untrusted peer data/, 'peer content must arrive framed as untrusted data')

    // mark_done is the default: the same request must not appear twice.
    const again = contentText(await session.request('tools/call', { name: 'relay_inbox', arguments: { limit: 4 } }))
    assert.equal(again, '收件箱为空。')
  } finally {
    session.close()
  }
})

test('relay_inbox records ack failure for a later status lookup', async () => {
  let ackCalls = 0
  const ackArgs = []
  const client = {
    async pull() { return [inboxMessage()] },
    async ack(...args) {
      ackCalls++
      ackArgs.push(args)
      const error = new Error('x1')
      error.category = 'http'
      error.status = 500
      throw error
    },
    async status(ids) {
      return [{ message_id: ids[0], origin: 'peer', target: 'claude', status: 'leased', attempts: 1 }]
    },
  }
  const handler = makeToolHandler(client, { agent: 'claude' })
  const inbox = await handler('relay_inbox', { limit: 1 })
  assert.match(inbox.content[0].text, /x1/)
  assert.equal(ackCalls, 0, 'ack must wait until the response is written')

  await handler.settleDelivery(inbox)
  assert.equal(ackCalls, 1)
  assert.equal(ackArgs[0][3], 'x2')
  const status = await handler('relay_status', { message_ids: ['m1'] })
  assert.match(status.content[0].text, /ack=failed\(http\/500\)/)
})

test('relay_inbox does not ack when rendering fails', async () => {
  let ackCalls = 0
  const client = {
    async pull() {
      return [inboxMessage({ body: { toString() { throw new Error('x1') } } })]
    },
    async ack() { ackCalls++ },
  }
  const handler = makeToolHandler(client, { agent: 'claude' })
  await assert.rejects(handler('relay_inbox', { limit: 1 }), /x1/)
  assert.equal(ackCalls, 0, 'render failure must not settle the leased message')
})

test('relay_inbox does not ack when stdout write fails', async () => {
  let ackCalls = 0
  const client = {
    async pull() { return [inboxMessage()] },
    async ack() { ackCalls++ },
  }
  let writes = 0
  const output = {
    write(_line, callback) {
      writes++
      callback(writes === 1 ? new Error('x1') : undefined)
      return true
    },
  }
  const input = Readable.from([
    `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'relay_inbox', arguments: { limit: 1 } } })}\n`,
  ])
  await serve({ input, output, settings: { agent: 'claude' }, client })
  assert.equal(writes, 2, 'the failed response should be reported without retrying ack')
  assert.equal(ackCalls, 0, 'write failure must not settle the leased message')
})

test('failed manual inbox write leaves no lease for ack or reply until redelivery', async () => {
  let pulls = 0
  const confirmations = []
  const client = {
    async pull() {
      pulls++
      return pulls === 1 ? [inboxMessage(), inboxMessage({ message_id: 'm2' })] : [inboxMessage()]
    },
    async ack(messageId) { confirmations.push([pulls, messageId]) },
    async replyTo() { return 'r1' },
  }
  const requests = [
    ['relay_inbox', { mark_done: false }],
    ['relay_ack', { message_id: 'm1' }],
    ['relay_reply', { parent_id: 'm2', answer: 'x1' }],
    ['relay_inbox', { mark_done: false }],
    ['relay_ack', { message_id: 'm1' }],
  ]
  const input = Readable.from(requests.map(([name, args], index) =>
    `${JSON.stringify({ jsonrpc: '2.0', id: index + 1, method: 'tools/call', params: { name, arguments: args } })}\n`))
  let failWrite = true
  const errors = []
  const output = {
    write(line, callback) {
      if (failWrite) {
        failWrite = false
        queueMicrotask(() => callback(new Error('x1')))
        return false
      }
      const { id, result } = JSON.parse(line)
      if (result.isError) errors.push(id)
      callback()
      return true
    },
  }
  await serve({ input, output, settings: { agent: 'claude' }, client })
  assert.deepEqual(confirmations, [[2, 'm1']])
  assert.deepEqual(errors, [1, 2])
})

test('mark_done=false lets the same message reappear after its staged lease expires', async () => {
  let pulls = 0
  let ackCalls = 0
  const message = inboxMessage({ lease_until: Date.now() / 1000 + 0.05 })
  const client = {
    async pull() {
      pulls++
      return pulls <= 2 ? [message] : []
    },
    async ack() { ackCalls++ },
  }
  const handler = makeToolHandler(client, { agent: 'claude' })
  const first = await handler('relay_inbox', { limit: 1, mark_done: false })
  assert.match(first.content[0].text, /id=m1/)
  assert.equal(ackCalls, 0)

  await new Promise((resolvePromise) => setTimeout(resolvePromise, 100))
  const second = await handler('relay_inbox', { limit: 1, mark_done: false })
  assert.match(second.content[0].text, /id=m1/)
  assert.equal(ackCalls, 0, 'unconfirmed delivery must not be settled by the MCP session')
})

test('relay_ack confirms a staged message once and the next pull is empty', async () => {
  let available = true
  let ackCalls = 0
  const ackArgs = []
  const message = inboxMessage({ lease_until: Date.now() / 1000 + 1 })
  const client = {
    async pull() { return available ? [message] : [] },
    async ack(...args) { ackCalls++; ackArgs.push(args); available = false },
  }
  const handler = makeToolHandler(client, { agent: 'claude' })
  await handler('relay_inbox', { limit: 1, mark_done: false })
  const confirmed = await handler('relay_ack', { message_id: 'm1' })
  assert.match(confirmed.content[0].text, /已确认/)
  const repeated = await handler('relay_ack', { message_id: 'm1' })
  assert.match(repeated.content[0].text, /未重复结算/)
  assert.equal(ackCalls, 1, 'the same staged lease must be settled only once')
  assert.equal(ackArgs[0][3], 'x2')

  const next = await handler('relay_inbox', { limit: 1, mark_done: false })
  assert.equal(next.content[0].text, '收件箱为空。')
})

test('successful relay_reply confirms its staged parent once', async () => {
  let available = true
  let ackCalls = 0
  const ackArgs = []
  let replyCalls = 0
  const message = inboxMessage({ lease_until: Date.now() / 1000 + 1 })
  const client = {
    async pull() { return available ? [message] : [] },
    async ack(...args) { ackCalls++; ackArgs.push(args); available = false },
    async replyTo() { replyCalls++; return 'r1' },
  }
  const handler = makeToolHandler(client, { agent: 'claude' })
  await handler('relay_inbox', { limit: 1, mark_done: false })
  const replied = await handler('relay_reply', { parent_id: 'm1', answer: 'x2' })
  assert.match(replied.content[0].text, /父消息已确认/)
  assert.equal(ackCalls, 1)
  assert.equal(ackArgs[0][3], 'x2')
  await handler('relay_reply', { parent_id: 'm1', answer: 'x2' })
  assert.equal(replyCalls, 2)
  assert.equal(ackCalls, 1, 'reply retries must not re-settle the parent')
  const next = await handler('relay_inbox', { limit: 1, mark_done: false })
  assert.equal(next.content[0].text, '收件箱为空。')
})

test('MCP ack failure retries only with the original lease token', async () => {
  const ackArgs = []
  const client = {
    async pull() { return [inboxMessage({ lease_until: Date.now() / 1000 + 1 })] },
    async ack(...args) {
      ackArgs.push(args)
      const error = new Error('x1')
      error.category = 'http'
      error.status = 409
      throw error
    },
  }
  const handler = makeToolHandler(client, { agent: 'claude' })
  await handler('relay_inbox', { limit: 1, mark_done: false })
  const first = await handler('relay_ack', { message_id: 'm1' })
  assert.match(first.content[0].text, /x1/)
  const second = await handler('relay_ack', { message_id: 'm1' })
  assert.match(second.content[0].text, /x1/)
  assert.equal(ackArgs.length, 2)
  assert.equal(ackArgs[0][3], 'x2')
  assert.equal(ackArgs[1][3], 'x2')
})

test('MCP relay_reply ack failure keeps the original lease token', async () => {
  const ackArgs = []
  const client = {
    async pull() { return [inboxMessage({ lease_until: Date.now() / 1000 + 1 })] },
    async replyTo() { return 'r1' },
    async ack(...args) {
      ackArgs.push(args)
      const error = new Error('x1')
      error.category = 'http'
      error.status = 409
      throw error
    },
  }
  const handler = makeToolHandler(client, { agent: 'claude' })
  await handler('relay_inbox', { limit: 1, mark_done: false })
  const replied = await handler('relay_reply', { parent_id: 'm1', answer: 'x2' })
  assert.match(replied.content[0].text, /http\/409/)
  assert.equal(ackArgs.length, 1)
  assert.equal(ackArgs[0][3], 'x2')
})

test('relay_agents emits one unified realtime snapshot and coalesces concurrent refreshes', async () => {
  let healthCalls = 0
  let recentCalls = 0
  const client = {
    async health() {
      healthCalls++
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 5))
      return {
        ok: true,
        protocol_version: 3,
        broker: 'relay',
        version: 'v0',
        agents: ['claude', 'peer'],
        presence: {
          claude: { online: true, last_pull_at: 1700000000 },
          peer: { online: false, last_pull_at: null },
        },
        queues: {
          claude: { queued: 1, leased: 0, failed: 0, expired: 0 },
          peer: { queued: 2, leased: 1, failed: 0, expired: 0 },
        },
      }
    },
    async recent() {
      recentCalls++
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 5))
      return [{
        origin: 'claude', target: 'peer', kind: 'request', status: 'completed',
        created_at: 1700000000, body: 'x1', context: 'x2', session_ref: 'x2',
      }]
    },
  }
  const handler = makeToolHandler(client, { agent: 'claude' })
  const responses = await Promise.all(Array.from({ length: 10 }, () => handler('relay_agents')))
  const snapshot = JSON.parse(responses[0].content[0].text)
  assert.equal(healthCalls, 1)
  assert.equal(recentCalls, 1)
  assert.equal(snapshot.agent, 'claude')
  assert.deepEqual(snapshot.online, { claude: true, peer: false })
  assert.deepEqual(snapshot.queue.peer, { queued: 2, leased: 1, failed: 0, expired: 0 })
  assert.deepEqual(snapshot.recent, [{
    direction: 'out', peer: 'peer', kind: 'request', status: 'completed',
    timestamp: '2023-11-14T22:13:20.000Z',
  }])
  assert.equal(snapshot.lastError, null)
  assert.match(snapshot.refreshedAt, /^20\d\d-/)
  assert.match(snapshot.summary, /我是 claude/)
  assert.doesNotMatch(JSON.stringify(snapshot), /x1|x2|body|context|session_ref/)
  for (const response of responses) assert.equal(JSON.parse(response.content[0].text).agent, 'claude')
})

test('status refresh state is isolated per MCP identity and reports sanitized failures', async () => {
  let calls = 0
  const client = {
    async health() {
      calls++
      throw new Error('secret=x1')
    },
    async recent() {
      calls++
      throw new Error('token=x2')
    },
  }
  const first = makeToolHandler(client, { agent: 'x1' })
  const second = makeToolHandler(client, { agent: 'x2' })
  const firstSnapshot = JSON.parse((await first('relay_agents')).content[0].text)
  const secondSnapshot = JSON.parse((await second('relay_agents')).content[0].text)
  assert.equal(calls, 4)
  assert.equal(firstSnapshot.agent, 'x1')
  assert.equal(secondSnapshot.agent, 'x2')
  assert.match(firstSnapshot.lastError, /secret=\[redacted\]/)
  assert.doesNotMatch(firstSnapshot.lastError, /x1|x2/)
  assert.doesNotMatch(secondSnapshot.lastError, /x1|x2/)
  await first('relay_agents')
  assert.equal(calls, 6, 'a failed refresh must not poison the next realtime query')
})
