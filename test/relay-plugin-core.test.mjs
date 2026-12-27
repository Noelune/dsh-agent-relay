import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  relaySessionId, isRelaySessionId, normalizeMessage, buildInboundPrompt,
  extractReplyText, createJsonStore, RELAY_SESSION_PREFIX,
  RELAY_SOURCE_KIND, relayMessageSource,
} from '../lib/relay-plugin-core.js'

// Session format v4 (dsh 0.2.x) refuses the retired `{ kind: 'plugin', plugin }`
// source shape on BOTH the write and the read path, failing the whole turn with
// `SessionFormatError: format v4 message requires a producer-owned source kind`.
// Relay-authored messages must therefore carry a producer-owned kind.
test('relayMessageSource is producer-owned (v4 refuses the retired plugin kind)', () => {
  const source = relayMessageSource()
  assert.equal(source.kind, RELAY_SOURCE_KIND)
  assert.equal(source.kind, 'plugin:dsh-agent-relay')
  assert.notEqual(source.kind, 'plugin')
  assert.ok(source.kind.startsWith('plugin:'))
  assert.equal(source.plugin, undefined, 'the retired plugin field must be gone')
  // A fresh object each call, so callers cannot mutate shared state.
  assert.notEqual(relayMessageSource(), source)
})

test('relaySessionId / isRelaySessionId keep the prefix contract', () => {
  const generated = relaySessionId('x1')
  assert.equal(generated, RELAY_SESSION_PREFIX + 'x1')
  assert.ok(isRelaySessionId(generated))
  assert.ok(isRelaySessionId(RELAY_SESSION_PREFIX + 'x2'))
  assert.ok(!isRelaySessionId('user-session'))
  assert.ok(!isRelaySessionId('agent-relayx1'))
  assert.ok(!isRelaySessionId(null))
  assert.ok(!isRelaySessionId(42))
})

test('normalizeMessage defaults all fields', () => {
  const m = normalizeMessage({ message_id: 'm1', origin: 'a', target: 'b', kind: 'request' })
  assert.equal(m.message_id, 'm1')
  assert.equal(m.root_id, '')
  assert.equal(m.parent_id, null)
  assert.equal(m.execution_mode, 'read')
  assert.equal(m.body, '')
  assert.equal(m.topic, '')
  // Lowercases execution_mode and keeps parent_id null when absent.
  assert.equal(normalizeMessage({ execution_mode: 'Write' }).execution_mode, 'write')
})

test('buildInboundPrompt frames read vs write and includes context', () => {
  const read = buildInboundPrompt({ origin: 'codex', message_id: 'm1', body: 'please review', execution_mode: 'read' })
  assert.ok(read.includes('read-only'))
  assert.ok(read.includes("from agent 'codex'"))
  assert.ok(read.includes('please review'))
  const write = buildInboundPrompt({ origin: 'codex', message_id: 'm2', body: 'edit this', execution_mode: 'write', context: 'path: /x' })
  assert.ok(write.includes('may modify only the assigned workspace'))
  assert.ok(write.includes('path: /x'))
})

test('extractReplyText preserves the legacy session.events fallback', () => {
  const session = {
    events: [
      { seq: 1, type: 'user/message', data: { message: { content: [{ type: 'text', text: 'user' }] } } },
      { seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'first' }] } } },
      { seq: 3, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'final answer' }, { type: 'tool_use' }] } } },
    ],
  }
  assert.equal(extractReplyText(session, 0), 'final answer')
  assert.equal(extractReplyText(session, 3), 'final answer')
  assert.equal(extractReplyText(session, 4), '')
  assert.equal(extractReplyText(null, 0), '')
})

/**
 * Host contract: DSH core 0.1.5-rc.2 dropped the iterable `session.events` in
 * favour of `snapshotEvents(fromSeq)`. That silently broke reply extraction —
 * the relay claimed a session, got no text back and the requester saw a timeout.
 * Both host shapes must keep working, and `fromSeq` is boundary-inclusive.
 */
test('extractReplyText supports the snapshotEvents(fromSeq) host accessor', () => {
  const events = [
    { seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'stale' }] } } },
    { seq: 3, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'answer from snapshot' }] } } },
  ]
  const session = { snapshotEvents: (fromSeq) => events.filter((e) => e.seq >= fromSeq) }
  assert.equal(extractReplyText(session, 0), 'answer from snapshot')
  assert.equal(extractReplyText(session, 3), 'answer from snapshot')
  assert.equal(extractReplyText(session, 4), '')

  // The accessor is preferred; a session exposing both must not double-read.
  const both = { events: [{ seq: 9, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'from array' }] } } }], snapshotEvents: (from) => events.filter((e) => e.seq >= from) }
  assert.equal(extractReplyText(both, 0), 'answer from snapshot')
})

test('extractReplyText survives a throwing or empty host accessor', () => {
  assert.equal(extractReplyText({ snapshotEvents: () => { throw new Error('host moved on') } }, 0), '')
  assert.equal(extractReplyText({ snapshotEvents: () => undefined }, 0), '')
  assert.equal(extractReplyText({}, 0), '')
})

function storeFile(context) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-store-'))
  context.after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'store.json')
}

const day = 86_400_000

test('createJsonStore loads legacy records without _ts', (context) => {
  const file = storeFile(context)
  const legacy = { receipts: [{ id: 'x1', response_text: 'x2' }] }
  writeFileSync(file, JSON.stringify(legacy), 'utf8')

  const store = createJsonStore(file, { keyField: 'receipts', ttlMs: day })
  assert.deepEqual(store.get('x1'), legacy.receipts[0])
  store.set('x2', { id: 'x2', response_text: 'x3' })

  const reopened = createJsonStore(file, { keyField: 'receipts', ttlMs: day })
  assert.equal(reopened.get('x1').response_text, 'x2')
  assert.equal(reopened.get('x2').response_text, 'x3')
})

for (const [keyField, ttlMs] of [['receipts', day], ['routes', 7 * day]]) {
  test(`createJsonStore forgets expired ${keyField} on get and reload`, (context) => {
    const file = storeFile(context)
    const options = { keyField, ttlMs }
    context.mock.timers.enable({ apis: ['Date'], now: day })
    const store = createJsonStore(file, options)
    store.set('x1', { id: 'x1' })
    context.mock.timers.tick(ttlMs - 1)
    assert.equal(store.get('x1').id, 'x1')
    context.mock.timers.tick(1)
    assert.equal(store.get('x1'), null)
    const reopened = createJsonStore(file, options)
    context.mock.timers.setTime(day)
    assert.equal(store.get('x1'), null, 'get must delete, not merely hide the expired value')
    assert.equal(reopened.get('x1'), null, 'load must discard expired values')
  })
}

for (const [operation, count] of [['entries', 2000], ['size', 2000], ['save', 10_000]]) {
  test(`createJsonStore ${operation} removes ${count} expired records from memory`, (context) => {
    const file = storeFile(context)
    const options = { keyField: 'receipts', ttlMs: day, maxEntries: count }
    context.mock.timers.enable({ apis: ['Date'], now: day })
    const receipts = Array.from({ length: count }, (_, index) => ({ id: String(index), _ts: day }))
    writeFileSync(file, JSON.stringify({ receipts }))
    const store = createJsonStore(file, options)
    assert.equal(store.size(), count)
    context.mock.timers.tick(day + 1)
    const result = store[operation]()
    if (operation === 'entries') assert.equal(result.length, 0)
    if (operation === 'size') assert.equal(result, 0)
    context.mock.timers.setTime(day)
    assert.equal(store.size(), 0, 'clock rollback must not restore a filtered view')
    if (operation !== 'save') store.save()
    assert.equal(createJsonStore(file, options).size(), 0)
  })
}

test('createJsonStore bounds live records by age on load and write, after pruning expired items', (context) => {
  const file = storeFile(context)
  const options = { keyField: 'receipts', ttlMs: day, maxEntries: 2 }
  context.mock.timers.enable({ apis: ['Date'], now: day + 10 })
  writeFileSync(file, JSON.stringify({ receipts: [
    { id: 'x2', _ts: day + 2 }, { id: 'x3', _ts: day + 3 }, { id: 'x1', _ts: day + 1 },
  ] }))
  const store = createJsonStore(file, options)
  assert.equal(store.get('x1'), null)
  assert.equal(store.size(), 2)
  store.set('x2', { id: 'x2', response_text: 'x5' })
  context.mock.timers.tick(1)
  store.set('x4', { id: 'x4' })
  store.set('x1', { id: 'x1', _ts: 1 })
  assert.equal(store.get('x3'), null)
  assert.equal(store.get('x1'), null)
  const reopened = createJsonStore(file, { keyField: 'receipts' })
  assert.equal(reopened.size(), 2)
  assert.equal(reopened.get('x2').response_text, 'x5')
  assert.equal(reopened.get('x4').id, 'x4')
})

test('createJsonStore enforces the default limit even when writes share a timestamp', (context) => {
  const file = storeFile(context)
  context.mock.timers.enable({ apis: ['Date'], now: day })
  const routes = Array.from({ length: 2049 }, (_, index) => ({ id: String(index), _ts: day }))
  writeFileSync(file, JSON.stringify({ routes }))
  const store = createJsonStore(file, { keyField: 'routes', ttlMs: 7 * day })
  assert.equal(store.size(), 2048)
  assert.equal(store.get('0'), null)
  store.set('1', { id: '1', session_id: 'x1' })
  store.set('x2', { id: 'x2' })
  assert.equal(store.size(), 2048)
  assert.equal(store.get('1').session_id, 'x1')
  assert.equal(store.get('2'), null)
})

test('createJsonStore keeps the last durable receipt if atomic replacement is interrupted', (context) => {
  const file = storeFile(context)
  const open = () => createJsonStore(file, { keyField: 'receipts' })
  const store = open()
  store.set('x1', { id: 'x1', response_text: 'x2' })
  mkdirSync(file + '.tmp')
  store.set('x1', { id: 'x1', response_text: 'x3' })
  assert.equal(open().get('x1').response_text, 'x2')
  rmSync(file + '.tmp', { recursive: true })
  store.save()
  assert.equal(open().get('x1').response_text, 'x3')
  assert.equal(store.delete('x1'), true)
  assert.equal(open().size(), 0)
})
