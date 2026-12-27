import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { createBrokerServer } from '../broker/src/server.js'
import { loadConfig, normalizeConfig } from '../broker/src/config.js'
import { createV2Store } from '../broker/src/store-v2.js'
import { RelayClientV2 } from '../lib/client-v2.js'
import { canonicalBody, makeSignature, SIGNATURE_HEADERS } from '../lib/protocol.js'

const require = createRequire(import.meta.url)
const { DatabaseSync } = require('node:sqlite')
const legacyConfigFixture = readFileSync(new URL('./fixtures/f-legacy-config.yaml', import.meta.url), 'utf8')
const legacyDatabaseFixture = readFileSync(new URL('./fixtures/f-legacy-relay-v2.sql', import.meta.url), 'utf8')
const legacyClientFixture = JSON.parse(readFileSync(new URL('./fixtures/f-legacy-v2-client.json', import.meta.url), 'utf8'))

function writeNodeStub(binDir, logPath) {
  const nodePath = join(binDir, 'node')
  writeFileSync(nodePath, '#!/bin/sh\nprintf "%s\\n" "$*" >> "$ENTRY_LOG"\nexit 0\n')
  chmodSync(nodePath, 0o755)
}

test('legacy config, container mounts, SQLite rows, and /v1 clients remain compatible', async () => {
  const root = mkdtempSync(join(tmpdir(), 'relay-f-legacy-'))
  let server
  let store
  try {
    const legacyData = join(root, 'data')
    const brokerDir = join(root, 'broker')
    mkdirSync(legacyData, { recursive: true })
    mkdirSync(join(brokerDir, 'src'), { recursive: true })
    writeFileSync(join(root, 'config.yaml'), legacyConfigFixture)
    writeFileSync(join(brokerDir, 'config.yaml'), legacyConfigFixture)

    const legacyDb = new DatabaseSync(join(legacyData, 'relay-v2.db'))
    legacyDb.exec(legacyDatabaseFixture)
    legacyDb.close()

    const entrypointPath = join(root, 'entrypoint.sh')
    writeFileSync(entrypointPath, readFileSync('broker/docker-entrypoint.sh', 'utf8').replaceAll('/app', root))
    chmodSync(entrypointPath, 0o755)
    const binDir = join(root, 'bin')
    mkdirSync(binDir)
    const nodeLog = join(root, 'node.log')
    writeNodeStub(binDir, nodeLog)
    const entrypoint = spawnSync('/bin/sh', [entrypointPath], {
      encoding: 'utf8',
      env: {
        PATH: `${binDir}:/usr/bin:/bin`,
        RELAY_SECRET: 'legacy-fixture-secret',
        RELAY_HOST: '127.0.0.1',
        ENTRY_LOG: nodeLog,
      },
    })
    assert.equal(entrypoint.status, 0, entrypoint.stderr)
    assert.equal(readlinkSync(join(brokerDir, 'data')), join(root, 'data'))
    const nodeCalls = readFileSync(nodeLog, 'utf8').trim().split('\n')
    assert.match(nodeCalls.at(-1), new RegExp(`--config ${join(root, 'config.yaml').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`))

    const configPath = join(root, 'config.yaml')
    const configText = readFileSync(configPath, 'utf8')
    assert.match(configText, /host: 127\.0\.0\.1/)
    assert.match(configText, /secret: legacy-fixture-secret/)
    const config = normalizeConfig(loadConfig(configPath))
    assert.equal(config.storage, 'sqlite')
    assert.equal(config.agents.beta.wakeCommand, 'node adapters/relay-agent.mjs --agent beta --once')
    assert.equal(config.rateLimitLoopback, undefined)
    assert.equal(config.lockAfterFailures, undefined)

    store = createV2Store({
      dataDir: join(brokerDir, 'data'),
      persist: true,
      leaseSeconds: config.leaseSeconds,
      maxAttempts: config.maxAttempts,
    })
    const migratedDb = new DatabaseSync(join(legacyData, 'relay-v2.db'))
    try {
      const columns = new Set(migratedDb.prepare('PRAGMA table_info(relay_v2_messages)').all().map((row) => row.name))
      assert.equal(columns.has('lease_token'), true)
      assert.equal(columns.has('allow_shared_write'), true)
      const indexes = migratedDb.prepare('PRAGMA index_list(relay_v2_messages)').all().map((row) => row.name)
      assert.equal(indexes.includes('idx_v2_ready'), false)
      assert.equal(indexes.includes('idx_v2_claim'), true)
    } finally {
      migratedDb.close()
    }

    const serverConfig = { ...config, host: '127.0.0.1', port: 0 }
    server = createBrokerServer({ config: serverConfig, storeV2: store })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const beta = new RelayClientV2({
      endpoint: `http://127.0.0.1:${server.address().port}`,
      secret: config.secret,
      agent: 'beta',
    })
    const [message] = await beta.pull({ limit: 1 })
    assert.equal(message.message_id, 'legacy-message-1')
    assert.equal(message.body, 'legacy fixture payload')
    assert.ok(message.lease_token)
    await beta.ack(message.message_id, 'completed')
    assert.equal(store.get(message.message_id).status, 'completed')
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve))
    store?.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('legacy compose command keeps the old /app/data mount visible to the new broker layout', () => {
  const root = mkdtempSync(join(tmpdir(), 'relay-f-legacy-compose-'))
  let store
  try {
    const legacyData = join(root, 'data')
    const brokerDir = join(root, 'broker')
    const configPath = join(root, 'config.yaml')
    mkdirSync(legacyData, { recursive: true })
    mkdirSync(join(brokerDir, 'src'), { recursive: true })
    writeFileSync(configPath, legacyConfigFixture)

    const legacyDb = new DatabaseSync(join(legacyData, 'relay-v2.db'))
    legacyDb.exec(legacyDatabaseFixture)
    legacyDb.close()

    const entrypointPath = join(root, 'entrypoint.sh')
    writeFileSync(entrypointPath, readFileSync('broker/docker-entrypoint.sh', 'utf8').replaceAll('/app', root))
    chmodSync(entrypointPath, 0o755)
    const binDir = join(root, 'bin')
    mkdirSync(binDir)
    const nodeLog = join(root, 'node.log')
    writeNodeStub(binDir, nodeLog)
    const entrypoint = spawnSync('/bin/sh', [
      entrypointPath, 'node', 'src/index.js', '--config', configPath,
    ], {
      encoding: 'utf8',
      env: {
        PATH: `${binDir}:/usr/bin:/bin`,
        RELAY_SECRET: 'legacy-fixture-secret',
        RELAY_HOST: '127.0.0.1',
        ENTRY_LOG: nodeLog,
      },
    })
    assert.equal(entrypoint.status, 0, entrypoint.stderr)
    assert.equal(readlinkSync(join(brokerDir, 'data')), legacyData)

    store = createV2Store({
      dataDir: join(brokerDir, 'data'),
      persist: true,
      leaseSeconds: 600,
      maxAttempts: 3,
    })
    assert.equal(store.get('legacy-message-1').body, 'legacy fixture payload')
  } finally {
    store?.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('legacy v2 client fixture pulls and tokenless-acks migrated data', async () => {
  const root = mkdtempSync(join(tmpdir(), 'relay-f-legacy-client-'))
  let server
  let store
  try {
    const legacyData = join(root, 'data')
    const brokerDir = join(root, 'broker')
    mkdirSync(legacyData, { recursive: true })
    mkdirSync(join(brokerDir, 'src'), { recursive: true })
    writeFileSync(join(root, 'config.yaml'), legacyConfigFixture)
    const legacyDb = new DatabaseSync(join(legacyData, 'relay-v2.db'))
    legacyDb.exec(legacyDatabaseFixture)
    legacyDb.close()

    const entrypointPath = join(root, 'entrypoint.sh')
    writeFileSync(entrypointPath, readFileSync('broker/docker-entrypoint.sh', 'utf8').replaceAll('/app', root))
    chmodSync(entrypointPath, 0o755)
    const binDir = join(root, 'bin')
    mkdirSync(binDir)
    const nodeLog = join(root, 'node.log')
    writeNodeStub(binDir, nodeLog)
    const entrypoint = spawnSync('/bin/sh', [entrypointPath], {
      encoding: 'utf8',
      env: {
        PATH: `${binDir}:/usr/bin:/bin`,
        RELAY_SECRET: 'legacy-fixture-secret',
        RELAY_HOST: '127.0.0.1',
        ENTRY_LOG: nodeLog,
      },
    })
    assert.equal(entrypoint.status, 0, entrypoint.stderr)

    const config = normalizeConfig(loadConfig(join(root, 'config.yaml')))
    store = createV2Store({
      dataDir: join(brokerDir, 'data'),
      persist: true,
      leaseSeconds: config.leaseSeconds,
      maxAttempts: config.maxAttempts,
    })
    server = createBrokerServer({ config: { ...config, host: '127.0.0.1', port: 0 }, storeV2: store })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const endpoint = `http://127.0.0.1:${server.address().port}`

    for (const request of [legacyClientFixture.pull, legacyClientFixture.ack]) {
      const body = canonicalBody(request.payload)
      const timestamp = String(Math.floor(Date.now() / 1000))
      const response = await fetch(endpoint + request.path, {
        method: request.method,
        headers: {
          'content-type': 'application/json',
          [SIGNATURE_HEADERS.agent]: request.payload.agent,
          [SIGNATURE_HEADERS.timestamp]: timestamp,
          [SIGNATURE_HEADERS.signature]: makeSignature(
            request.payload.agent,
            config.secret,
            request.method,
            request.path,
            timestamp,
            body,
          ),
        },
        body,
      })
      const result = await response.json()
      assert.equal(response.status, 200, JSON.stringify(result))
      if (request === legacyClientFixture.pull) {
        assert.equal(result.messages[0].message_id, 'legacy-message-1')
        assert.equal(result.messages[0].body, 'legacy fixture payload')
        assert.ok(result.messages[0].lease_token)
      } else {
        assert.deepEqual(result, { ok: true })
      }
    }
    assert.equal(store.get('legacy-message-1').status, 'completed')
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve))
    store?.close()
    rmSync(root, { recursive: true, force: true })
  }
})
