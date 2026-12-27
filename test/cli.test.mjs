/**
 * CLI surface for the v2/v3 protocol: held pulls, combined status snapshots,
 * request retries, delivery outcomes and command-specific exit codes.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const cliPath = join(repoRoot, 'adapters', 'cli', 'relay.mjs')
const SECRET = 'x1'

function json(res, payload, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(payload))
}

async function withMockBroker(handler, run) {
  const server = createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    return await run(`http://127.0.0.1:${server.address().port}`)
  } finally {
    server.closeAllConnections?.()
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  }
}

function runCli(args, brokerUrl, jsonOutput = true) {
  return new Promise((resolvePromise, rejectPromise) => {
    const outputFlag = jsonOutput ? ['--json'] : []
    const child = spawn(process.execPath, [cliPath, 'v2', ...args, '--broker', brokerUrl, '--agent', 'cli-test', '--secret', SECRET, ...outputFlag])
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk })
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk })
    child.on('error', rejectPromise)
    child.on('close', (status) => resolvePromise({ status, stdout, stderr }))
  })
}

/** Run with no identity flags at all, against a HOME that holds the config files. */
function runBareCli(args, home, extra = []) {
  return new Promise((resolvePromise, rejectPromise) => {
    const env = { ...process.env, HOME: home, USERPROFILE: home }
    for (const key of ['DSH_RELAY_BROKER_URL', 'DSH_RELAY_AGENT', 'DSH_RELAY_SECRET', 'DSH_RELAY_SECRET_ENV', 'DSH_RELAY_SECRET_ENV_FILE', 'DSH_RELAY_SECRET_REF', 'DSH_RELAY_VAULT_MODULE', 'DSH_RELAY_KEY_ID']) delete env[key]
    const child = spawn(process.execPath, [cliPath, 'v2', ...args, ...extra, '--json'], { env })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk })
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk })
    child.on('error', rejectPromise)
    child.on('close', (status) => resolvePromise({ status, stdout, stderr }))
  })
}

test('every v2 request carries the signed X-Agent-Relay-* headers', async () => {
  const seen = []
  await withMockBroker((req, res) => {
    seen.push({
      url: req.url,
      agent: req.headers['x-agent-relay-agent'],
      signature: req.headers['x-agent-relay-signature'],
      timestamp: req.headers['x-agent-relay-timestamp'],
    })
    json(res, { messages: [] })
  }, async (brokerUrl) => {
    const out = await runCli(['recent'], brokerUrl)
    assert.equal(out.status, 0, out.stderr)
  })
  assert.equal(seen.length, 1)
  assert.equal(seen[0].agent, 'cli-test')
  assert.match(seen[0].signature, /^[0-9a-f]{64}$/)
  assert.ok(Number(seen[0].timestamp) > 0)
})

test('recent and query each issue exactly one request and print one consistent result', async () => {
  const calls = { recent: 0, query: 0 }
  await withMockBroker((req, res) => {
    if (req.url === '/v1/recent') {
      calls.recent += 1
      return json(res, { messages: [{ message_id: `recent-${calls.recent}` }] })
    }
    if (req.url === '/v1/messages/query') {
      calls.query += 1
      return json(res, { messages: [{ message_id: `query-${calls.query}` }] })
    }
    return json(res, { error: { code: 'not_found', message: 'no route' } }, 404)
  }, async (brokerUrl) => {
    const recent = await runCli(['recent'], brokerUrl)
    assert.equal(recent.status, 0, recent.stderr)
    assert.deepEqual(JSON.parse(recent.stdout), { count: 1, messages: [{ message_id: 'recent-1' }] })

    const query = await runCli(['query', '--kind', 'request'], brokerUrl)
    assert.equal(query.status, 0, query.stderr)
    assert.deepEqual(JSON.parse(query.stdout), { count: 1, messages: [{ message_id: 'query-1' }] })
  })
  assert.deepEqual(calls, { recent: 1, query: 1 })
})

test('pull --wait issues a single broker-held long-poll, never a poll loop', async () => {
  const bodies = []
  await withMockBroker((req, res) => {
    if (req.url !== '/v1/pull') return json(res, { error: { code: 'not_found', message: 'no route' } }, 404)
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      bodies.push(JSON.parse(raw))
      // Hold it the way the real broker does, then answer empty at the deadline.
      setTimeout(() => json(res, { messages: [] }), 300)
    })
  }, async (brokerUrl) => {
    const out = await runCli(['pull', '--limit', '4', '--wait', '5'], brokerUrl)
    assert.equal(out.status, 0, out.stderr)
    assert.deepEqual(JSON.parse(out.stdout), { count: 0, messages: [] })
  })
  assert.equal(bodies.length, 1, 'one held request is enough — the CLI must not poll')
  assert.equal(bodies[0].wait_seconds, 5)
  assert.equal(bodies[0].limit, 4)
  assert.equal(bodies[0].agent, 'cli-test')
})

test('send reports presence and exits 3 when the peer cannot be reached', async () => {
  let online = false
  await withMockBroker((req, res) => {
    if (req.url !== '/v1/messages') return json(res, {}, 404)
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      json(res, {
        message_id: 'f'.repeat(32),
        created: true,
        root_id: 'r1',
        protocol_version: 3,
        target_online: online,
        last_seen_at: online ? Math.floor(Date.now() / 1000) : null,
        will_wake: false,
        ...(online ? {} : { hint: '目标未取件' }),
      })
    })
  }, async (brokerUrl) => {
    online = true
    const ok = await runCli(['send', 'peer', 'hello'], brokerUrl)
    assert.equal(ok.status, 0, ok.stderr)
    assert.equal(JSON.parse(ok.stdout).target_online, true)

    online = false
    const offline = await runCli(['send', 'peer', 'hello again'], brokerUrl)
    assert.equal(offline.status, 3, 'exit 3 so a script can branch on reachability')
    assert.equal(JSON.parse(offline.stdout).target_online, false)
  })
})

test('send reuses an explicit idempotency key and preserves duplicate identity', async () => {
  const requests = []
  await withMockBroker((req, res) => {
    if (req.url === '/v1/messages') {
      let raw = ''
      req.on('data', (chunk) => { raw += chunk })
      req.on('end', () => {
        requests.push(JSON.parse(raw))
        json(res, {
          message_id: 'm1', created: requests.length === 1, root_id: 'r1',
          target_online: true, will_wake: false,
        })
      })
      return
    }
    if (req.url === '/v1/status') return json(res, { messages: [{ message_id: 'm1', root_id: 'r1' }] })
    return json(res, { error: { code: 'not_found', message: 'x1' } }, 404)
  }, async (brokerUrl) => {
    const first = await runCli(['send', 'peer', 'x1', '--idempotency-key', 'x2'], brokerUrl)
    const duplicate = await runCli(['send', 'peer', 'x2', '--idempotency-key', 'x2'], brokerUrl)
    assert.equal(first.status, 0, first.stderr)
    assert.equal(duplicate.status, 0, duplicate.stderr)
    assert.equal(JSON.parse(first.stdout).message_id, 'm1')
    assert.equal(JSON.parse(duplicate.stdout).message_id, 'm1')
    assert.equal(JSON.parse(duplicate.stdout).root_id, 'r1')
  })
  assert.equal(requests.length, 2)
  assert.equal(requests[0].idempotency_key, 'x2')
  assert.equal(requests[1].idempotency_key, 'x2')
  assert.notEqual(requests[0].body, requests[1].body)
})

test('manual ack forwards the lease token and never retries without it', async () => {
  const bodies = []
  await withMockBroker((req, res) => {
    if (req.url !== '/v1/ack') return json(res, { error: { code: 'not_found', message: 'no route' } }, 404)
    let raw = ''
    req.on('data', (chunk) => { raw += chunk })
    req.on('end', () => {
      bodies.push(JSON.parse(raw))
      json(res, { error: { code: 'lease_mismatch', message: 'x1' } }, 409)
    })
  }, async (brokerUrl) => {
    const out = await runCli(['ack', 'm1', 'completed', '--lease-token', 'x2'], brokerUrl)
    assert.equal(out.status, 2)
    assert.match(out.stderr, /x1/)
  })
  assert.equal(bodies.length, 1)
  assert.equal(bodies[0].message_id, 'm1')
  assert.equal(bodies[0].outcome, 'completed')
  assert.equal(bodies[0].lease_token, 'x2')
})

test('ask keeps received replies distinct from failed settlement in text and JSON', async () => {
  let request
  await withMockBroker((req, res) => {
    if (req.url === '/v1/messages') {
      let raw = ''
      req.on('data', (chunk) => { raw += chunk })
      req.on('end', () => {
        request = JSON.parse(raw)
        json(res, { message_id: 'm1', root_id: request.root_id, target_online: true, will_wake: false })
      })
      return
    }
    if (req.url === '/v1/pull') {
      return json(res, { messages: [{
        message_id: 'm2', root_id: request.root_id, origin: 'peer', target: 'cli-test',
        kind: 'reply', body: 'x2', lease_token: 'x2', lease_until: Date.now() / 1000 + 60,
      }] })
    }
    if (req.url === '/v1/ack') return json(res, { error: { code: 'lease_mismatch', message: 'x1' } }, 409)
    return json(res, { error: { code: 'not_found', message: 'x1' } }, 404)
  }, async (brokerUrl) => {
    const text = await runCli(['ask', 'peer', 'x1', '--ttl-wait', '2'], brokerUrl, false)
    assert.equal(text.status, 0, text.stderr)
    assert.match(text.stdout, /x2/)
    assert.match(text.stderr, /已收到，确认未成功/)
    assert.doesNotMatch(text.stderr, /超时/)

    const jsonResult = await runCli(['ask', 'peer', 'x1', '--ttl-wait', '2'], brokerUrl)
    assert.equal(jsonResult.status, 0, jsonResult.stderr)
    const result = JSON.parse(jsonResult.stdout)
    assert.equal(result.ok, true)
    assert.equal(result.settled, false)
    assert.equal(result.settle_error.category, 'http')
    assert.equal(result.settle_error.status, 409)
    assert.notEqual(result.reason, 'timeout')
  })
})

test('the default retention sent is days, not the old one hour', async () => {
  let ttl = 0
  await withMockBroker((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      ttl = JSON.parse(raw).ttl_seconds
      json(res, { message_id: 'e'.repeat(32), created: true, target_online: true, will_wake: false })
    })
  }, async (brokerUrl) => {
    const out = await runCli(['send', 'peer', 'body'], brokerUrl)
    assert.equal(out.status, 0, out.stderr)
  })
  assert.equal(ttl, 7 * 86400)
})

test('doctor needs no identity and still reports a broken broker', async () => {
  const child = spawn(process.execPath, [
    cliPath, 'doctor', '--broker', 'http://127.0.0.1:1', '--config', join(repoRoot, 'definitely-missing.yaml'),
  ], { encoding: 'utf8' })
  let stdout = ''
  child.stdout.setEncoding('utf8').on('data', (c) => { stdout += c })
  const status = await new Promise((resolvePromise) => child.once('close', resolvePromise))
  assert.equal(status, 1, stdout)
  assert.match(stdout, /broker\s+.*不可达/)
})

test('a bare `relay v2 recent` speaks as its deployment config, no flags needed', async () => {
  const home = mkdtempSync(join(tmpdir(), 'relay-clihome-'))
  const seen = []
  try {
    await withMockBroker((req, res) => {
      seen.push({ agent: req.headers['x-agent-relay-agent'], keyId: req.headers['x-agent-relay-key-id'] })
      json(res, { messages: [] })
    }, async (brokerUrl) => {
      mkdirSync(join(home, '.dsh'), { recursive: true })
      // The file every member already has: endpoint, own agent name, a key id,
      // and no credential value (a real one names a vault entry instead).
      writeFileSync(join(home, '.dsh', 'agent-relay.json'), JSON.stringify({
        endpoint: brokerUrl, agent: 'from-deployment', secret: SECRET, keyId: 'legacy',
      }))
      const bare = await runBareCli(['recent'], home)
      assert.equal(bare.status, 0, bare.stderr)
      assert.equal(seen.length, 1, 'the endpoint came from the config file, not the default')
      assert.equal(seen[0].agent, 'from-deployment')
      assert.equal(seen[0].keyId, 'legacy', 'keyId in the config switches the CLI to v3 signatures')

      // A personal file overrides the deployment one, and a flag overrides both.
      writeFileSync(join(home, '.dsh-relay.json'), JSON.stringify({ agent: 'personal' }))
      assert.equal((await runBareCli(['recent'], home)).status, 0)
      assert.equal(seen[1].agent, 'personal')

      assert.equal((await runBareCli(['recent'], home, ['--agent', 'flagged'])).status, 0)
      assert.equal(seen[2].agent, 'flagged')
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('health emits the unified realtime snapshot without message bodies or credentials', async () => {
  const calls = []
  await withMockBroker((req, res) => {
    calls.push(req.url)
    if (req.url === '/healthz') {
      return json(res, {
        ok: true,
        protocol_version: 3,
        broker: 'relay',
        version: 'x1',
        agents: ['cli-test', 'peer'],
        presence: {
          'cli-test': { online: true, last_pull_at: 1700000000 },
          peer: { online: false, last_pull_at: null },
        },
        queues: {
          'cli-test': { queued: 1, leased: 2, failed: 0, expired: 0 },
          peer: { queued: 3, leased: 0, failed: 1, expired: 2 },
        },
      })
    }
    if (req.url === '/v1/recent') {
      return json(res, {
        messages: [{
          origin: 'cli-test', target: 'peer', kind: 'request', status: 'completed',
          created_at: 1700000000, body: 'x1', context: 'x2', session_ref: 'x2',
        }],
      })
    }
    return json(res, { error: { code: 'not_found', message: 'x1' } }, 404)
  }, async (brokerUrl) => {
    const out = await runCli(['health'], brokerUrl)
    assert.equal(out.status, 0, out.stderr)
    const snapshot = JSON.parse(out.stdout)
    assert.equal(snapshot.ok, true)
    assert.deepEqual(snapshot.online, { 'cli-test': true, peer: false })
    assert.deepEqual(snapshot.queue.peer, { queued: 3, leased: 0, failed: 1, expired: 2 })
    assert.deepEqual(snapshot.recent, [{
      direction: 'out', peer: 'peer', kind: 'request', status: 'completed',
      timestamp: '2023-11-14T22:13:20.000Z',
    }])
    assert.equal(snapshot.lastError, null)
    assert.match(snapshot.refreshedAt, /^20\d\d-/)
    assert.doesNotMatch(JSON.stringify(snapshot), /x1|x2|body|context|session_ref/)
  })
  assert.deepEqual(calls.sort(), ['/healthz', '/v1/recent'])
})
