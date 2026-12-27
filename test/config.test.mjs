import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig, normalizeConfig } from '../broker/src/config.js'

function baseConfig(overrides = {}) {
  return {
    broker: {
      secret: 'test-secret',
      ...overrides.broker,
    },
    security: {
      ...overrides.security,
    },
    agents: overrides.agents,
  }
}

test('config: rejects invalid delivery limits at startup', () => {
  const invalid = [
    ['broker.messageTtlDays', baseConfig({ broker: { messageTtlDays: -1 } })],
    ['broker.leaseSeconds', baseConfig({ broker: { leaseSeconds: 0 } })],
    ['broker.leaseSeconds', baseConfig({ broker: { leaseSeconds: 14 } })],
    ['broker.leaseSeconds', baseConfig({ broker: { leaseSeconds: 86401 } })],
    ['broker.maxAttempts', baseConfig({ broker: { maxAttempts: -1 } })],
    ['broker.maxAttempts', baseConfig({ broker: { maxAttempts: 0 } })],
  ]

  for (const [name, loaded] of invalid) {
    assert.throws(() => normalizeConfig(loaded), new RegExp(`invalid ${name.replace('.', '\\.')}`))
  }
})

test('config: accepts the store minimum lease and attempt count unchanged', () => {
  const config = normalizeConfig(baseConfig({ broker: { leaseSeconds: 15, maxAttempts: 1 } }))
  assert.equal(config.leaseSeconds, 15)
  assert.equal(config.maxAttempts, 1)
})

test('config: admin_agents must be an array when provided', () => {
  for (const value of ['Alpha', false, null, {}]) {
    assert.throws(
      () => normalizeConfig(baseConfig({ security: { admin_agents: value } })),
      /security\.admin_agents.*array/,
    )
  }
  const config = normalizeConfig(baseConfig({ security: { admin_agents: ['Alpha', 'ALPHA', 'Beta'] } }))
  assert.deepEqual(config.adminAgents, new Set(['alpha', 'beta']))
  assert.equal(normalizeConfig(baseConfig()).adminAgents.size, 0)
})

test('config: every agent ACL list must be an array when provided', () => {
  for (const field of ['allowed_targets', 'allowed_read_targets', 'allowed_continue_targets', 'allowed_write_targets']) {
    assert.throws(
      () => normalizeConfig(baseConfig({ agents: { alpha: { [field]: 'beta' } } })),
      new RegExp(`agents\\.alpha\\.${field}.*array`),
    )
  }
})

test('config: the retired v1 rate-limit and lockout keys are ignored, not fatal', () => {
  // They were never enforced by the v2/v3 broker, and deployments still have
  // them in config.yaml. Loading must keep working — a broker that refuses to
  // start over a dead key is how a documented upgrade becomes a manual outage.
  const config = normalizeConfig(baseConfig({
    broker: { rateLimitLoopback: 600, rateLimitRemote: 120 },
    security: { lockAfterFailures: 5, lockMinutes: 5 },
  }))
  assert.equal(config.rateLimitLoopback, undefined)
  assert.equal(config.lockAfterFailures, undefined)
  assert.equal(config.port, 19121)
})

test('config: a legacy YAML keeps old keys and wake_command loadable, with a redacted case migration hint', (context) => {
  const loaded = loadConfigLines(context, [
    'broker:',
    '  secret: legacy-secret',
    '  rateLimitLoopback: 600',
    '  rateLimitRemote: 120',
    'security:',
    '  lockAfterFailures: 5',
    '  lockMinutes: 5',
    'agents:',
    '  LegacyAgent:',
    '    wake_command: "node worker.mjs --once"',
  ])
  const warnings = []
  const config = normalizeConfig(loaded, { onWarning: (message) => warnings.push(message) })
  assert.equal(config.agents.legacyagent.wakeCommand, 'node worker.mjs --once')
  assert.equal(config.agents.legacyagent.wakeArgv, null)
  assert.equal(config.rateLimitLoopback, undefined)
  assert.equal(config.lockAfterFailures, undefined)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /mixed-case.*lowercase.*migrate/i)
  assert.doesNotMatch(warnings[0], /LegacyAgent/i)
})

test('config: pre-v3 legacy fixture preserves ACLs, wake command and compatibility defaults', (context) => {
  const loaded = loadConfigLines(context, [
    'broker:',
    '  secret: legacy-fixture-secret',
    '  port: 19122',
    '  messageTtlDays: 7',
    '  leaseSeconds: 600',
    '  maxAttempts: 3',
    '  rateLimitLoopback: 600',
    '  rateLimitRemote: 120',
    'security:',
    '  admin_agents: [LegacyAdmin]',
    '  lockAfterFailures: 5',
    '  lockMinutes: 5',
    'agents:',
    '  Sender:',
    '    allowed_targets: [Receiver]',
    '    wake_command: "node worker.mjs --agent {agent} --once"',
    '  Receiver:',
  ])

  const config = normalizeConfig(loaded, { onWarning: () => {} })
  assert.equal(config.requireLeaseToken, false)
  assert.equal(config.healthzDetail, 'local')
  assert.deepEqual(config.adminAgents, new Set(['legacyadmin']))
  assert.deepEqual(config.agents.sender.allowedTargets, ['receiver'])
  assert.deepEqual(config.agents.sender.allowedReadTargets, ['receiver'])
  assert.deepEqual(config.agents.sender.allowedContinueTargets, ['receiver'])
  assert.deepEqual(config.agents.sender.allowedWriteTargets, [])
  assert.equal(config.agents.sender.wakeCommand, 'node worker.mjs --agent {agent} --once')
  assert.equal(config.agents.sender.wakeArgv, null)
  assert.equal(config.agents.sender.keys.legacy.secret, 'legacy-fixture-secret')
  assert.equal(config.agents.receiver.keys.legacy.secret, 'legacy-fixture-secret')
  assert.equal(config.rateLimitLoopback, undefined)
  assert.equal(config.lockAfterFailures, undefined)
})

test('config: rejects the removed TLS label instead of claiming HTTPS', () => {
  assert.throws(() => normalizeConfig(baseConfig({ broker: { tls: true } })), /broker\.tls.*not supported/)
})

function loadConfigLines(context, lines) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-config-'))
  context.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'config.yaml')
  writeFileSync(path, lines.join('\n'), 'utf8')
  return loadConfig(path)
}

test('config: defaults to local health details and optional lease tokens', () => {
  const config = normalizeConfig(baseConfig())
  assert.equal(config.healthzDetail, 'local')
  assert.equal(config.requireLeaseToken, false)
})

test('config: parses healthzDetail and requireLeaseToken from broker YAML', (context) => {
  for (const [healthzDetail, requireLeaseToken] of [['local', true], ['full', false], ['minimal', true]]) {
    const loaded = loadConfigLines(context, [
      'broker:',
      `  healthzDetail: ${healthzDetail}`,
      `  requireLeaseToken: ${requireLeaseToken}`,
    ])
    const config = normalizeConfig(baseConfig(loaded))
    assert.equal(config.healthzDetail, healthzDetail)
    assert.equal(config.requireLeaseToken, requireLeaseToken)
  }
})

test('config: rejects unknown healthzDetail modes and non-string values', () => {
  for (const healthzDetail of ['remote', 'FULL', '', null, false, ['full']]) {
    assert.throws(
      () => normalizeConfig(baseConfig({ broker: { healthzDetail } })),
      /broker\.healthzDetail.*local.*full.*minimal/,
    )
  }
})

test('config: requireLeaseToken must be a boolean, not a string or number', () => {
  for (const requireLeaseToken of ['false', 'true', 0, 1, null]) {
    assert.throws(
      () => normalizeConfig(baseConfig({ broker: { requireLeaseToken } })),
      /broker\.requireLeaseToken.*true or false/,
    )
  }
})

test('config: strips comments only outside quoted values', (context) => {
  const loaded = loadConfigLines(context, [
    '# comment with an unmatched "',
    "single: 'one#two' # ignored",
    "doubled: 'it''s#quoted' # ignored",
    'double: "three#four" # ignored',
    String.raw`escaped: "five\"#six" # ignored`,
    `items: ['a#b', "c#d"] # ignored`,
    'plain: value # ignored',
    "dataDir: ./worker's-data # ignored",
  ])
  assert.deepEqual(loaded, {
    single: 'one#two',
    doubled: "it''s#quoted",
    double: 'three#four',
    escaped: String.raw`five\"#six`,
    items: ['a#b', 'c#d'],
    plain: 'value',
    dataDir: "./worker's-data",
  })
})

test('config: parses documented inline ACL arrays', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-config-'))
  const path = join(dir, 'config.yaml')
  try {
    writeFileSync(path, [
      'broker:',
      '  secret: test-secret',
      'agents:',
      '  alpha:',
      '    allowed_targets: [beta, gamma]',
    ].join('\n'), 'utf8')
    const config = normalizeConfig(loadConfig(path))
    assert.deepEqual(config.agents.alpha.allowedTargets, ['beta', 'gamma'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('config: accepts optional per-agent secrets alongside routing ACLs', () => {
  const config = normalizeConfig(baseConfig({
    agents: {
      alpha: { secret: 'alpha-secret', allowed_targets: ['beta'] },
      beta: { secret: 'beta-secret' },
    },
  }))
  assert.deepEqual(config.agents.alpha, {
    secret: 'alpha-secret',
    keys: { legacy: { secret: 'alpha-secret', notAfter: null } },
    allowedTargets: ['beta'],
    allowedReadTargets: ['beta'],
    allowedContinueTargets: ['beta'],
    allowedWriteTargets: [],
    wakeArgv: null,
    wakeCommand: null,
  })
  assert.deepEqual(config.agents.beta, {
    secret: 'beta-secret',
    keys: { legacy: { secret: 'beta-secret', notAfter: null } },
    allowedTargets: null,
    allowedReadTargets: null,
    allowedContinueTargets: null,
    allowedWriteTargets: [],
    wakeArgv: null,
    wakeCommand: null,
  })
})

test('config: old per-agent secret fixture maps to legacy keyrings without new fields', (context) => {
  const loaded = loadConfigLines(context, [
    'broker:',
    '  secret: shared-legacy-fixture-secret',
    '  storage: sqlite',
    '  dataDir: ./legacy-data',
    '  port: 19123',
    '  leaseSeconds: 600',
    '  maxAttempts: 3',
    'security:',
    '  admin_agents: [Operator]',
    'agents:',
    '  Alpha:',
    '    secret: alpha-legacy-secret',
    '    allowed_targets: [Beta]',
    '    wake_command: "node worker.mjs --agent {agent} --once"',
    '  Beta:',
    '    secret: beta-legacy-secret',
  ])
  const warnings = []
  const config = normalizeConfig(loaded, { onWarning: (message) => warnings.push(message) })

  assert.deepEqual(config.adminAgents, new Set(['operator']))
  assert.equal(config.requireLeaseToken, false)
  assert.equal(config.healthzDetail, 'local')
  assert.deepEqual(config.agents.alpha.keys, {
    legacy: { secret: 'alpha-legacy-secret', notAfter: null },
  })
  assert.deepEqual(config.agents.beta.keys, {
    legacy: { secret: 'beta-legacy-secret', notAfter: null },
  })
  assert.deepEqual(config.agents.alpha.allowedTargets, ['beta'])
  assert.equal(config.agents.alpha.wakeCommand, 'node worker.mjs --agent {agent} --once')
  assert.equal(config.agents.alpha.wakeArgv, null)
  assert.equal(config.agents.beta.wakeCommand, null)
  assert.equal(config.agents.beta.wakeArgv, null)
  assert.equal(warnings.length, 1)
  assert.doesNotMatch(warnings[0], /alpha-legacy-secret|beta-legacy-secret|shared-legacy-fixture-secret/)
})

test('config: per-mode ACL — write closed by default, read/continue from allowed_targets', () => {
  const config = normalizeConfig(baseConfig({
    agents: {
      alpha: { allowed_targets: ['beta'], allowed_write_targets: ['gamma'] },
      delta: { allowed_read_targets: ['beta'], allowed_continue_targets: ['beta', 'gamma'], allowed_write_targets: ['beta'] },
    },
  }))
  assert.deepEqual(config.agents.alpha.allowedReadTargets, ['beta'])
  assert.deepEqual(config.agents.alpha.allowedContinueTargets, ['beta'])
  assert.deepEqual(config.agents.alpha.allowedWriteTargets, ['gamma'])
  assert.deepEqual(config.agents.delta.allowedReadTargets, ['beta'])
  assert.deepEqual(config.agents.delta.allowedContinueTargets, ['beta', 'gamma'])
  assert.deepEqual(config.agents.delta.allowedWriteTargets, ['beta'])
})

test('config: agent names and target lists are lowercased together with a migration hint', () => {
  const warnings = []
  const config = normalizeConfig(baseConfig({
    agents: {
      AlPhA: { allowed_targets: ['Beta'], allowed_read_targets: ['Gamma', 'beta'] },
    },
  }), { onWarning: (message) => warnings.push(message) })
  assert.deepEqual(Object.keys(config.agents), ['alpha'])
  assert.deepEqual(config.agents.alpha.allowedTargets, ['beta'])
  assert.deepEqual(config.agents.alpha.allowedReadTargets, ['gamma', 'beta'])
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /migrate.*lowercase/i)
  assert.doesNotMatch(warnings[0], /AlPhA/i)
})

test('config: rejects agent names that differ only by case', () => {
  const loaded = baseConfig({ agents: { Alpha: {}, alpha: {} } })
  assert.throws(() => normalizeConfig(loaded), /invalid agents.*duplicate.*case/i)
})

test('config: wake_argv preserves JSON argument boundaries, escapes and placeholders', (context) => {
  const argv = [
    'node', String.raw`C:\test dir\worker.mjs`, '--label', 'one,two', '"quoted",#literal',
    '', '  padded  ', ';|&$()', '{agent}', '{message_id}', '--root={root_id}',
  ]
  const loaded = loadConfigLines(context, [
    'agents:',
    '  Alpha:',
    `    wake_argv: ${JSON.stringify(argv)} # ignored`,
  ])
  assert.deepEqual(loaded.agents.Alpha.wake_argv, argv)
  const agent = normalizeConfig(baseConfig(loaded), { onWarning: () => {} }).agents.alpha
  assert.deepEqual(agent.wakeArgv, argv)
  assert.equal(agent.wakeCommand, null)
})

test('config: JSON string lists keep commas without coercing unquoted ACL names', (context) => {
  const loaded = loadConfigLines(context, [
    'items: ["one,two", "three"]',
    'agents:',
    '  alpha:',
    '    allowed_targets: [1e3]',
  ])
  assert.deepEqual(loaded.items, ['one,two', 'three'])
  assert.deepEqual(normalizeConfig(baseConfig(loaded)).agents.alpha.allowedTargets, ['1e3'])
})

test('config: malformed wake_argv cannot fall back to a comma-separated ACL list', (context) => {
  for (const raw of ['[node, fixture]', "['node', 'fixture']", '["node", "fixture",]']) {
    assert.throws(
      () => loadConfigLines(context, ['agents:', '  alpha:', `    wake_argv: ${raw}`]),
      (error) => /wake_argv.*JSON/.test(error.message) && !error.message.includes('fixture'),
    )
  }
})

test('config: wake_argv requires a non-blank executable and string arguments without NUL', () => {
  for (const value of ['node', null, {}, [], [''], ['  '], [1], ['node', false], ['node', null], ['node', 'a\0b']]) {
    assert.throws(
      () => normalizeConfig(baseConfig({ agents: { alpha: { wake_argv: value } } })),
      /agents\.alpha\.wake_argv/,
    )
  }
})

test('config: wake_command is carried per agent, and an empty one is rejected', () => {
  const config = normalizeConfig(baseConfig({
    agents: {
      codex: { wake_command: 'node adapters/relay-agent.mjs --agent codex --once' },
    },
  }))
  assert.equal(config.agents.codex.wakeCommand, 'node adapters/relay-agent.mjs --agent codex --once')
  assert.equal(config.agents.codex.wakeArgv, null)
  assert.throws(
    () => normalizeConfig(baseConfig({ agents: { codex: { wake_command: '   ' } } })),
    /wake_command: must not be empty/,
  )
})

test('config: legacy wake_command preserves quoted and escaped literal arguments', () => {
  const command = String.raw`node worker.mjs 'a;b|c' "d&e>f" a\;b {agent} {message_id} {root_id}`
  const config = normalizeConfig(baseConfig({ agents: { alpha: { wake_command: command } } }))
  assert.equal(config.agents.alpha.wakeCommand, command)
})

test('config: unsafe legacy wake_command gives a redacted wake_argv migration error', () => {
  for (const symbol of [';', '&', '|', '>', '<', '`', '$', '(', ')', '\n', '\r']) {
    const loaded = baseConfig({ agents: { alpha: { wake_command: `node fixture ${symbol} text` } } })
    assert.throws(
      () => normalizeConfig(loaded),
      (error) => /wake_command.*migrate.*wake_argv/i.test(error.message) && !error.message.includes('fixture'),
    )
  }
})

test('config: legacy wake_command rejects shell expansion inside double quotes', () => {
  for (const command of ['node "worker $(id)"', 'node "worker `id`"', 'node "worker $HOME"']) {
    assert.throws(
      () => normalizeConfig(baseConfig({ agents: { alpha: { wake_command: command } } })),
      /wake_command.*migrate.*wake_argv/i,
    )
  }
})

test('config: malformed legacy wake_command must be migrated rather than guessed', () => {
  for (const command of [['node'], 'node "open', "node 'open", 'node trailing\\', 'node a\0b']) {
    assert.throws(
      () => normalizeConfig(baseConfig({ agents: { alpha: { wake_command: command } } })),
      /wake_command.*wake_argv/,
    )
  }
})
