/**
 * Credential resolution for the non-plugin entrypoints. The rule this locks:
 * a host config may **name** where a secret lives, but must not become a second
 * plaintext copy of it.
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveSecret, readEnvFileSecret, describeSecretSource } from '../lib/credentials.mjs'

const DIR = mkdtempSync(join(tmpdir(), 'relay-cred-'))

test('readEnvFileSecret picks the member line and nothing else', () => {
  const file = join(DIR, 'bot.env')
  writeFileSync(file, [
    'FEISHU_APP_SECRET="x1"',
    "AGENT_RELAY_CODEX_SECRET='x1'",
    'AGENT_RELAY_CLAUDE_SECRET=x2',
    'AGENT_RELAY_MY_AGENT_SECRET=x1',
    '# AGENT_RELAY_COMMENTED_SECRET=ignored',
    '',
  ].join('\n'), 'utf8')

  assert.equal(readEnvFileSecret(file, 'codex'), 'x1')
  assert.equal(readEnvFileSecret(file, 'CLAUDE'), 'x2')
  assert.equal(readEnvFileSecret(file, 'my-agent'), 'x1', 'dashes map to underscores')
  assert.equal(readEnvFileSecret(file, 'hermes'), '', 'absent member resolves to nothing')
  assert.equal(readEnvFileSecret(join(DIR, 'nope.env'), 'codex'), '', 'a missing file is not an error')
})

test('describeSecretSource export remains named, classified, and redacted', async () => {
  assert.equal(typeof describeSecretSource, 'function')
  const file = join(DIR, 'precedence.env')
  writeFileSync(file, 'AGENT_RELAY_DSH_SECRET=x1\n', 'utf8')

  assert.equal(await resolveSecret({ agent: 'dsh', secret: 'x2', secretEnvFile: file }), 'x2')
  assert.equal(
    await resolveSecret({ agent: 'dsh', secretEnv: 'MY_RELAY', secretEnvFile: file }, { env: { MY_RELAY: 'x2' } }),
    'x2',
  )
  assert.equal(await resolveSecret({ agent: 'dsh', secretEnvFile: file }, { env: {} }), 'x1')
  assert.equal(await resolveSecret({ agent: 'dsh' }, { env: {} }), '')

  assert.equal(describeSecretSource({ agent: 'dsh', secretEnvFile: file }, { env: {} }), `dotenv ${file}`)
  assert.equal(describeSecretSource({ agent: 'dsh', secretEnv: 'MY_RELAY' }, { MY_RELAY: 'x2' }), 'env MY_RELAY')
  assert.equal(describeSecretSource({ agent: 'dsh', secret: 'x1' }, { env: {} }), 'inline secret (prefer secret_env_file or secret_ref)')
  assert.equal(describeSecretSource({ agent: 'dsh', secretRef: 'x1', vaultModule: 'x2' }, { env: {} }), 'vault entry x1')
  assert.equal(describeSecretSource({ agent: 'dsh' }, { env: {} }), 'unresolved')
  assert.doesNotMatch(describeSecretSource({ agent: 'dsh', secret: 'x1' }, { env: {} }), /x1/)
  assert.doesNotMatch(describeSecretSource({ agent: 'dsh', secretEnv: 'MY_RELAY' }, { MY_RELAY: 'x2' }), /x2/)
})

test('an unresolvable vault reference yields no secret instead of throwing', async () => {
  const result = await resolveSecret({
    agent: 'codex', secretRef: 'missing-entry', vaultModule: join(DIR, 'no-such-vault.py'),
  }, { env: {} })
  assert.equal(result, '')
})

after(() => rmSync(DIR, { recursive: true, force: true }))
