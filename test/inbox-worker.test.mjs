/**
 * The inbox worker is what the DSH plugin uses to hear from the circle; it had
 * no coverage at all before 2026-09-19, which is how "requests arrive up to one
 * poll period late" survived as the default behaviour.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as flush } from 'node:timers/promises'
import { createInboxWorker } from '../lib/inbox-worker.js'

const cfg = { longPollSeconds: 25, fastPollSeconds: 0.05, idlePollSeconds: 0.05, idleAfterSeconds: 3600 }

function makeClient({ batches, failFirst = 0 }) {
  const calls = []
  const acks = []
  let index = 0
  let failures = 0
  return {
    calls,
    acks,
    async pull(opts) {
      calls.push(opts)
      if (failures < failFirst) {
        failures += 1
        throw new Error('connection refused')
      }
      const batch = batches[Math.min(index, batches.length - 1)] ?? []
      index += 1
      return batch
    },
    async ack(...args) {
      acks.push(args)
    },
  }
}

test('the inbox worker long-polls with the configured hold', async () => {
  const seen = []
  const client = makeClient({ batches: [[{ message_id: 'm1' }], []] })
  const worker = createInboxWorker({
    cfg,
    diag: () => {},
    getClient: () => client,
    handleMessage: async (m) => { seen.push(m.message_id) },
    isStopping: () => false,
  })
  worker.scheduleNextPoll()
  await new Promise((r) => setTimeout(r, 120))
  worker.stop()

  assert.ok(seen.length >= 1, 'the message must be handled')
  assert.equal(client.calls[0].waitSeconds, 25, 'pull must be a long-poll, not an immediate claim')
  assert.equal(client.calls[0].limit, 4)
  assert.equal(client.calls[0].leaseSeconds, 600)
})

test('a non-empty batch is drained in the same cycle instead of waiting for the next period', async () => {
  const handled = []
  const client = makeClient({ batches: [[{ message_id: 'a' }, { message_id: 'b' }], [{ message_id: 'c' }], []] })
  const worker = createInboxWorker({
    cfg,
    diag: () => {},
    getClient: () => client,
    handleMessage: async (m) => { handled.push(m.message_id) },
    isStopping: () => false,
  })
  worker.scheduleNextPoll()
  await new Promise((r) => setTimeout(r, 150))
  worker.stop()

  assert.deepEqual(handled, ['a', 'b', 'c'])
  assert.ok(client.calls.length >= 2, 'backlog is drained back-to-back')
})

test('a failing handler retries each delivery with its own lease and keeps polling', async () => {
  const client = makeClient({ batches: [[
    { message_id: 'boom', lease_token: 'fake-first' },
    { message_id: 'next', lease_token: 'fake-second' },
    { message_id: 'legacy' },
  ], []] })
  const logs = []
  const worker = createInboxWorker({
    cfg,
    diag: (m) => logs.push(String(m)),
    getClient: () => client,
    handleMessage: async (message) => {
      throw new Error(message.lease_token ? `handler exploded: ${message.lease_token}` : 'handler exploded')
    },
    isStopping: () => false,
  })
  worker.scheduleNextPoll()
  await new Promise((r) => setTimeout(r, 200))
  worker.stop()

  assert.deepEqual(client.acks, [
    ['boom', 'retry', 'handler exploded: [redacted]', 'fake-first'],
    ['next', 'retry', 'handler exploded: [redacted]', 'fake-second'],
    ['legacy', 'retry', 'handler exploded', ''],
  ])
  assert.ok(!logs.some((line) => line.includes('fake-')))
  assert.ok(client.calls.length >= 2)
})

test('worker fallback never retries a handler exception after losing its lease', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_000_000 })
  const client = makeClient({ batches: [[{ message_id: 'slow', lease_token: 'fake-slow' }], []] })
  client.renewLease = async () => { throw new Error('lease is no longer active') }
  const handler = Promise.withResolvers()
  const worker = createInboxWorker({
    cfg: { ...cfg, leaseSeconds: 15 }, diag: () => {}, getClient: () => client,
    handleMessage: () => handler.promise, isStopping: () => false,
  })
  context.after(() => worker.stop())
  worker.scheduleNextPoll()
  context.mock.timers.tick(50)
  await flush()
  context.mock.timers.tick(5000)
  await flush()
  handler.reject(new Error('late failure'))
  await flush()
  assert.deepEqual(client.acks, [])
  assert.match(worker.getLastError(), /slow.*broker rejected lease/)
})

test('an unreachable broker backs off exponentially and recovers quietly', async () => {
  const client = makeClient({ batches: [[]], failFirst: 1 })
  const logs = []
  const worker = createInboxWorker({
    cfg,
    diag: (m) => logs.push(String(m)),
    getClient: () => client,
    handleMessage: async () => {},
    isStopping: () => false,
  })
  worker.scheduleNextPoll()
  await new Promise((r) => setTimeout(r, 600))
  assert.equal(client.calls.length, 1, 'the first failure must not be retried immediately')
  assert.ok(logs.some((l) => l.includes('broker unreachable') && l.includes('backing off 2000ms')))

  await new Promise((r) => setTimeout(r, 1900))
  worker.stop()
  assert.ok(client.calls.length >= 2, 'it retries on the backoff schedule')
})

test('a missing client or a stopping worker stays quiet', async () => {
  const worker = createInboxWorker({
    cfg, diag: () => {}, getClient: () => null,
    handleMessage: async () => {}, isStopping: () => false,
  })
  worker.scheduleNextPoll()
  await new Promise((r) => setTimeout(r, 80))
  worker.stop()

  const stopped = createInboxWorker({
    cfg, diag: () => {}, getClient: () => makeClient({ batches: [[]] }),
    handleMessage: async () => {}, isStopping: () => true,
  })
  stopped.scheduleNextPoll()
  await new Promise((r) => setTimeout(r, 80))
  stopped.scheduleNextPoll()
  stopped.stop()
})
