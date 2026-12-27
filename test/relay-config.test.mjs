/**
 * The shared config resolver: every command-line entrypoint (CLI, MCP server,
 * inbox worker) reads identity and credentials through this, so one rule about
 * precedence and key spelling holds for all three.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadRelayConfig, relaySettings, resolveRelayPaths } from '../lib/relay-config.mjs'

const FILE = {
  endpoint: 'http://127.0.0.1:19121',
  agent: 'Dsh',
  secret_ref: 'x1',
  vault_module: 'D:/vault/module.py',
  key_id: 'legacy',
}

test('layers resolve lowest to highest: file, then environment, then flag', () => {
  const fromFile = relaySettings({ flags: {}, env: {}, file: FILE })
  assert.deepEqual(
    { agent: fromFile.agent, endpoint: fromFile.endpoint, secretRef: fromFile.secretRef, keyId: fromFile.keyId },
    { agent: 'dsh', endpoint: 'http://127.0.0.1:19121', secretRef: 'x1', keyId: 'legacy' },
    'the agent name is folded to lowercase because that is the wire identity',
  )

  const fromEnv = relaySettings({ flags: {}, env: { AGENT_RELAY_AGENT: 'codex' }, file: FILE })
  assert.equal(fromEnv.agent, 'codex')

  const fromFlag = relaySettings({ flags: { agent: 'claude' }, env: { AGENT_RELAY_AGENT: 'codex' }, file: FILE })
  assert.equal(fromFlag.agent, 'claude')
})

test('both env prefixes and both key spellings are accepted', () => {
  // The CLI historically documented DSH_RELAY_*, the worker and MCP AGENT_RELAY_*;
  // the deployment file mixes secret_ref with secretRef. A member should not have
  // to know which file it is reading.
  const older = relaySettings({ flags: {}, env: { DSH_RELAY_AGENT: 'zcode', DSH_RELAY_BROKER_URL: 'http://127.0.0.1:2' }, file: {} })
  assert.deepEqual({ agent: older.agent, endpoint: older.endpoint }, { agent: 'zcode', endpoint: 'http://127.0.0.1:2' })

  const camel = relaySettings({ flags: {}, env: {}, file: { agent: 'qoder', secretRef: 'x1', vaultModule: 'v.py', keyId: 'k2' } })
  assert.deepEqual(
    { agent: camel.agent, secretRef: camel.secretRef, vaultModule: camel.vaultModule, keyId: camel.keyId },
    { agent: 'qoder', secretRef: 'x1', vaultModule: 'v.py', keyId: 'k2' },
  )
})

test('an empty value never shadows a real one, and the endpoint still defaults', () => {
  const out = relaySettings({ flags: { agent: '   ', broker: '' }, env: { AGENT_RELAY_AGENT: 'hermes' }, file: { endpoint: '' } })
  assert.equal(out.agent, 'hermes', 'a blank flag must not silence the env layer')
  assert.equal(out.endpoint, 'http://127.0.0.1:19121', 'a blank file entry falls through to the loopback default')
  assert.equal(relaySettings({ flags: {}, env: {}, file: {} }).endpoint, 'http://127.0.0.1:19121')
})

test('explicit config and env paths override defaults and are loaded consistently', () => {
  const home = mkdtempSync(join(tmpdir(), 'relay-config-'))
  try {
    const configPath = join(home, 'custom', 'relay.json')
    const envPath = join(home, 'custom', 'vars.env')
    mkdirSync(join(home, 'custom'), { recursive: true })
    writeFileSync(configPath, JSON.stringify({ agent: 'x2', endpoint: 'http://127.0.0.1:2' }))
    const options = {
      flags: { config: 'custom/relay.json', env: 'custom/vars.env' },
      env: { AGENT_RELAY_CONFIG: 'ignored.json', AGENT_RELAY_ENV_FILE: 'ignored.env' },
      homeDir: home,
      cwd: home,
    }
    const paths = resolveRelayPaths(options)
    assert.equal(paths.config, configPath)
    assert.deepEqual(paths.configFiles, [configPath])
    assert.equal(paths.envFile, envPath)
    assert.deepEqual(paths.warnings, [])

    const loaded = loadRelayConfig(options)
    assert.equal(loaded.file.agent, 'x2')
    assert.equal(loaded.file.endpoint, 'http://127.0.0.1:2')
    assert.equal(relaySettings(options).secretEnvFile, envPath)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('legacy config fixture keeps the old path and snake_case keys readable', () => {
  const home = mkdtempSync(join(tmpdir(), 'relay-config-'))
  try {
    const legacyPath = join(home, '.dsh-relay.json')
    copyFileSync(new URL('./fixtures/relay-config-legacy.json', import.meta.url), legacyPath)
    const loaded = loadRelayConfig({ homeDir: home, env: {}, platform: 'linux' })
    assert.equal(loaded.paths.usedLegacy, true)
    assert.equal(loaded.file.agent, 'x1')
    assert.equal(loaded.file.secret_ref, 'x1')
    assert.equal(loaded.file.vault_module, 'x2')
    assert.equal(loaded.paths.config, legacyPath)
    assert.equal(loaded.warnings.length, 1)
    assert.match(loaded.warnings[0], /旧配置路径/)
    assert.deepEqual(
      relaySettings({ homeDir: home, env: {}, platform: 'linux' }),
      {
        agent: 'x1',
        endpoint: 'http://127.0.0.1:19121',
        secret: '',
        secretEnv: '',
        secretEnvFile: '',
        secretRef: 'x1',
        vaultModule: 'x2',
        keyId: 'x1',
        python: '',
      },
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('Windows path resolution uses USERPROFILE and preserves separators', () => {
  const paths = resolveRelayPaths({
    platform: 'win32',
    env: { USERPROFILE: 'C:\\Users\\x1' },
    cwd: 'C:\\work',
    flags: { config: 'cfg\\relay.json', env: 'vars\\file.env' },
  })
  assert.equal(paths.home, 'C:\\Users\\x1')
  assert.equal(paths.deploymentConfig, 'C:\\Users\\x1\\.dsh\\agent-relay.json')
  assert.equal(paths.config, 'C:\\work\\cfg\\relay.json')
  assert.equal(paths.envFile, 'C:\\work\\vars\\file.env')
  assert.equal(paths.personalConfig, 'C:\\Users\\x1\\.dsh-relay.json')
})
