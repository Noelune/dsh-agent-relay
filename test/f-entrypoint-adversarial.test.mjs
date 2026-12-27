import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { loadConfig } from '../broker/src/config.js'

const canRunShell = process.platform !== 'win32' && existsSync('/bin/sh')

function runEntrypoint({
  secret,
  host,
  failSed = false,
  nodeVersionCheck = 'pass',
  sqliteCheck = 'pass',
  args = [],
}) {
  const root = mkdtempSync(join(tmpdir(), 'relay-entrypoint-adversarial-'))
  const configPath = join(root, 'broker', 'config.yaml')
  const nodeLog = join(root, 'node.log')
  const markerPath = join(root, 'marker')
  try {
    mkdirSync(join(root, 'broker', 'src'), { recursive: true })
    writeFileSync(configPath, 'broker:\n  host: 127.0.0.1\n  secret: CHANGE_ME_RUN_SETUP_INIT\n')

    const entrypointPath = join(root, 'entrypoint.sh')
    writeFileSync(entrypointPath, readFileSync('broker/docker-entrypoint.sh', 'utf8').replaceAll('/app', root))
    chmodSync(entrypointPath, 0o755)

    const binPath = join(root, 'bin')
    mkdirSync(binPath)
    const nodeStub = join(binPath, 'node')
    writeFileSync(nodeStub, `#!/bin/sh
printf "%s\\n" "$*" >> "$ENTRY_LOG"
case "$*" in
  *process.versions.node*) [ "$NODE_VERSION_CHECK" = fail ] && exit 1 ;;
  *DatabaseSync*) [ "$SQLITE_CHECK" = fail ] && exit 1 ;;
esac
exit 0
`)
    chmodSync(nodeStub, 0o755)
    if (failSed) {
      const sedStub = join(binPath, 'sed')
      writeFileSync(sedStub, '#!/bin/sh\nexit 42\n')
      chmodSync(sedStub, 0o755)
    }

    const result = spawnSync('/bin/sh', [entrypointPath, ...args], {
      encoding: 'utf8',
      env: {
        PATH: `${binPath}:/usr/bin:/bin`,
        RELAY_SECRET: secret,
        RELAY_HOST: host.replaceAll('__MARKER__', markerPath),
        ENTRY_LOG: nodeLog,
        NODE_VERSION_CHECK: nodeVersionCheck,
        SQLITE_CHECK: sqliteCheck,
      },
    })
    return {
      status: result.status,
      stderr: result.stderr,
      config: readFileSync(configPath, 'utf8'),
      parsedSecret: loadConfig(configPath).broker?.secret,
      nodeLog: existsSync(nodeLog) ? readFileSync(nodeLog, 'utf8') : '',
      markerExists: existsSync(markerPath),
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test('entrypoint rejects injection/unrepresentable secrets and propagates sed failure', { skip: !canRunShell }, () => {
  const hostileHost = runEntrypoint({ secret: 'safe-secret', host: '127.0.0.1; touch __MARKER__' })
  assert.equal(hostileHost.status, 78)
  assert.match(hostileHost.stderr, /RELAY_HOST contains unsupported characters/)
  assert.match(hostileHost.config, /CHANGE_ME_RUN_SETUP_INIT/)
  assert.equal(hostileHost.markerExists, false)

  const newlineSecret = runEntrypoint({ secret: 'A&B/C\\D\nSECOND', host: '127.0.0.1' })
  assert.equal(newlineSecret.status, 78)
  assert.match(newlineSecret.stderr, /RELAY_SECRET contains unsupported YAML scalar characters/)
  assert.match(newlineSecret.config, /CHANGE_ME_RUN_SETUP_INIT/)

  const commentSecret = runEntrypoint({ secret: 'abc#def', host: '127.0.0.1' })
  assert.equal(commentSecret.status, 78)
  assert.match(commentSecret.stderr, /RELAY_SECRET contains unsupported YAML scalar characters/)
  assert.match(commentSecret.config, /CHANGE_ME_RUN_SETUP_INIT/)

  const sedFailure = runEntrypoint({ secret: 'safe-secret', host: '127.0.0.1', failSed: true })
  assert.equal(sedFailure.status, 42)
  assert.equal(sedFailure.config.includes('safe-secret'), false)
  assert.equal(sedFailure.nodeLog.split('\n').filter(Boolean).length, 2)

  const escapedScalar = runEntrypoint({ secret: 'A&B/C\\D', host: '127.0.0.1' })
  assert.equal(escapedScalar.status, 0)
  assert.match(escapedScalar.config, /secret: A&B\/C\\D/)
  assert.equal(escapedScalar.parsedSecret, 'A&B/C\\D')
  assert.equal(escapedScalar.nodeLog.split('\n').filter(Boolean).length, 3)
})

test('entrypoint rejects a missing --config value instead of starting with the default config', { skip: !canRunShell }, () => {
  const result = runEntrypoint({ secret: 'safe-secret', host: '127.0.0.1', args: ['--config'] })
  assert.equal(result.status, 78)
  assert.match(result.stderr, /--config requires a path/)
  assert.match(result.config, /CHANGE_ME_RUN_SETUP_INIT/)
  const nodeCalls = result.nodeLog.split('\n').filter(Boolean)
  assert.equal(nodeCalls.length, 2)
  assert.equal(nodeCalls.some((call) => call.includes('/broker/src/index.js')), false)
})

test('entrypoint rejects an unsupported Node runtime before starting the broker', { skip: !canRunShell }, () => {
  const result = runEntrypoint({
    secret: 'safe-secret',
    host: '127.0.0.1',
    nodeVersionCheck: 'fail',
  })
  assert.equal(result.status, 78)
  assert.match(result.stderr, /Node\.js >=22\.13 is required/)
  assert.match(result.config, /CHANGE_ME_RUN_SETUP_INIT/)
  assert.equal(result.nodeLog.split('\n').filter(Boolean).length, 1)
})

test('entrypoint rejects a runtime without node:sqlite DatabaseSync', { skip: !canRunShell }, () => {
  const result = runEntrypoint({
    secret: 'safe-secret',
    host: '127.0.0.1',
    sqliteCheck: 'fail',
  })
  assert.equal(result.status, 78)
  assert.match(result.stderr, /node:sqlite DatabaseSync is required/)
  assert.match(result.config, /CHANGE_ME_RUN_SETUP_INIT/)
  assert.equal(result.nodeLog.split('\n').filter(Boolean).length, 2)
})

test('entrypoint rejects the setup placeholder secret before starting the broker', { skip: !canRunShell }, () => {
  const result = runEntrypoint({ secret: 'CHANGE_ME_RUN_SETUP_INIT', host: '127.0.0.1' })
  assert.equal(result.status, 78)
  assert.match(result.stderr, /RELAY_SECRET must not be the setup placeholder/)
  assert.match(result.config, /CHANGE_ME_RUN_SETUP_INIT/)
  const nodeCalls = result.nodeLog.split('\n').filter(Boolean)
  assert.equal(nodeCalls.length, 2)
  assert.equal(nodeCalls.some((call) => call.includes('/broker/src/index.js')), false)
})
