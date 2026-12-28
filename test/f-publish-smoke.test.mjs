import test from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const read = (relativePath) => readFileSync(join(ROOT, relativePath), 'utf8')
const loadJson = (relativePath) => JSON.parse(read(relativePath))

const rootPackage = loadJson('package.json')
const rootLock = loadJson('package-lock.json')
const brokerPackage = loadJson('broker/package.json')
const ciWorkflow = read('.github/workflows/ci.yml')
const pullRequestTemplate = read('.github/PULL_REQUEST_TEMPLATE.md')

test('publish smoke: package engines and lock metadata stay aligned', () => {
  const lockRoot = rootLock.packages?.['']
  assert.ok(lockRoot, 'package-lock.json must contain root package metadata')
  assert.equal(rootPackage.version, rootLock.version)
  assert.equal(rootPackage.version, lockRoot.version)
  assert.equal(rootPackage.version, brokerPackage.version)
  assert.equal(rootPackage.engines?.node, '>=22.13')
  assert.equal(lockRoot.engines?.node, rootPackage.engines.node)
  assert.equal(brokerPackage.engines?.node, rootPackage.engines.node)
  assert.deepEqual(lockRoot.peerDependencies, rootPackage.peerDependencies)
  assert.deepEqual(lockRoot.peerDependenciesMeta, rootPackage.peerDependenciesMeta)
  assert.equal(rootPackage.dependencies, undefined)
  assert.equal(rootPackage.devDependencies, undefined)
  assert.equal(rootPackage.optionalDependencies, undefined)
  assert.equal(brokerPackage.dependencies, undefined)
  assert.equal(brokerPackage.devDependencies, undefined)
  assert.equal(brokerPackage.optionalDependencies, undefined)
  assert.equal(lockRoot.dependencies, undefined)
  assert.equal(lockRoot.devDependencies, undefined)
  assert.equal(lockRoot.optionalDependencies, undefined)
})

test('publish smoke: broker image and entrypoint pin the supported runtime without swallowed failures', () => {
  const dockerfile = read('broker/Dockerfile')
  const entrypoint = read('broker/docker-entrypoint.sh')

  assert.match(dockerfile, /^FROM node:24-alpine$/m)
  assert.match(dockerfile, /^WORKDIR \/app$/m)
  assert.match(dockerfile, /^COPY broker\/src \.\/broker\/src$/m)
  assert.match(dockerfile, /^COPY lib\/protocol\.js \.\/lib\/protocol\.js$/m)
  assert.match(dockerfile, /^COPY broker\/config\.example\.yaml \.\/broker\/config\.yaml$/m)
  assert.match(dockerfile, /^COPY broker\/docker-entrypoint\.sh \.\/broker\/docker-entrypoint\.sh$/m)
  assert.doesNotMatch(dockerfile, /^FROM node:20(?:[-:\s]|$)/m)
  assert.doesNotMatch(dockerfile, /\|\|\s*true\b/)
  assert.doesNotMatch(entrypoint, /\|\|\s*true\b/)
  assert.doesNotMatch(dockerfile, /\bnpm\s+(?:install|ci)\b[\s\S]*\|\|\s*true\b/)
  assert.match(entrypoint, /^set -eu$/m)
  assert.match(entrypoint, /process\.versions\.node/)
  assert.match(entrypoint, /import \{ DatabaseSync \} from "node:sqlite"/)
  assert.match(entrypoint, /^exec node \/app\/broker\/src\/index\.js "\$@"$/m)
})

test('publish smoke: copied broker protocol resolves the shared module layout', () => {
  const root = mkdtempSync(join(tmpdir(), 'relay-f-protocol-layout-'))
  try {
    mkdirSync(join(root, 'broker', 'src'), { recursive: true })
    mkdirSync(join(root, 'lib'), { recursive: true })
    copyFileSync(join(ROOT, 'broker/src/protocol.js'), join(root, 'broker/src/protocol.js'))
    copyFileSync(join(ROOT, 'lib/protocol.js'), join(root, 'lib/protocol.js'))
    const result = spawnSync(process.execPath, [
      '--input-type=module',
      '-e',
      'await import("./broker/src/protocol.js")',
    ], { cwd: root, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('publish smoke: compose agents use Node 24 and broker health is loopback-only', () => {
  const compose = read('setup/docker-compose.yml')
  const nodeImages = [...compose.matchAll(/^\s*image:\s*(node:\S+)\s*$/gm)].map((match) => match[1])

  assert.deepEqual(nodeImages, ['node:24-alpine', 'node:24-alpine'])
  assert.doesNotMatch(compose, /^\s*image:\s*node:20(?:[-:\s]|$)/m)
  assert.match(compose, /dockerfile:\s*broker\/Dockerfile/)
  assert.match(compose, /127\.0\.0\.1:19121:19121/)
  assert.match(compose, /http:\/\/127\.0\.0\.1:19121\/healthz/)
  assert.match(compose, /health\.protocol_version !== 3/)
  assert.match(compose, /health\.storage !== 'sqlite'/)
  assert.match(compose, /condition: service_healthy/)
  assert.match(compose, /DSH_RELAY_BROKER_URL:\s*http:\/\/broker:19121/)
  assert.match(compose, /catch \{\s*process\.exit\(1\)/s)
  assert.doesNotMatch(compose, /healthzDetail/)
})

test('publish smoke: CI covers supported runtimes, clean install, bootstrap, and Docker round-trip', () => {
  assert.match(ciWorkflow, /os: \[ubuntu-latest, macos-latest, windows-latest\]/)
  assert.match(ciWorkflow, /node: \['22\.13\.x', '24\.x'\]/)
  assert.match(ciWorkflow, /Select Python interpreter for parity tests/)
  assert.match(ciWorkflow, /PYTHON=python3/)
  assert.match(ciWorkflow, /PYTHON=python/)
  assert.match(ciWorkflow, /npm ci --ignore-scripts/)
  assert.match(ciWorkflow, /name: Bootstrap smoke/)
  assert.match(ciWorkflow, /name: Docker health\/send\/pull\/ack smoke/)
  assert.match(ciWorkflow, /docker build --no-cache -t dsh-agent-relay-broker:ci -f broker\/Dockerfile \./)
  assert.match(ciWorkflow, /protocol_version !== 3/)
  assert.match(ciWorkflow, /storage !== ['"]sqlite['"]/)
  assert.match(ciWorkflow, /sendRequestDetailed/)
  assert.match(ciWorkflow, /\.pull\(/)
  assert.match(ciWorkflow, /\.ack\(/)
})

test('publish smoke: config example only describes implemented broker options', () => {
  const configExample = read('broker/config.example.yaml')

  assert.match(configExample, /^  storage: sqlite/m)
  assert.match(configExample, /^  leaseSeconds: 600/m)
  assert.match(configExample, /^  maxAttempts: 3/m)
  assert.match(configExample, /^# Optional per-agent routing ACL\./m)
  assert.match(configExample, /^#     wake_command:/m)
  assert.match(configExample, /^  healthzDetail: local\b/m)
})

test('publish smoke: exports, files, process exclusions, and root/broker test wiring are explicit', () => {
  const expectedExports = ['.', './client', './cordis.patch.yml', './package.json', './mcp', './doctor']
  const expectedProcessFiles = ['AGENTS.md', 'CONTRACTS.md', 'TASKBOOK.md', 'HANDOFF.md']
  const testScript = rootPackage.scripts?.test ?? ''

  assert.deepEqual(Object.keys(rootPackage.exports ?? {}), expectedExports)
  assert.equal(rootPackage.files?.length, 13)
  assert.equal(rootPackage.files.includes('adapters'), false)
  assert.equal(rootPackage.files.includes('adapters/hermes'), false)
  assert.deepEqual(
    rootPackage.files.filter((entry) => entry.startsWith('adapters/')),
    [
      'adapters/backends',
      'adapters/cli',
      'adapters/hermes/deployed-adapter.json',
      'adapters/hermes/relay_client_v2.py',
      'adapters/openclaw',
      'adapters/relay-agent.mjs',
    ],
  )
  for (const target of Object.values(rootPackage.exports ?? {})) {
    assert.match(target, /^\.\//)
    assert.equal(existsSync(join(ROOT, target)), true, `missing export target: ${target}`)
  }
  for (const entry of rootPackage.files ?? []) {
    assert.equal(existsSync(join(ROOT, entry)), true, `missing package file entry: ${entry}`)
  }
  for (const processFile of expectedProcessFiles) {
    assert.equal(rootPackage.files.includes(processFile), false, `process file is publish-listed: ${processFile}`)
  }
  assert.equal(rootPackage.files.some((entry) => /(?:^|\/)(?:\.env|[^/]+\.(?:key|pem|p12))$/.test(entry)), false)
  assert.match(testScript, /(?:^|\s)test\/f-publish-smoke\.test\.mjs(?:\s|$)/)
  assert.equal(brokerPackage.scripts?.test, 'npm --prefix .. test')
})

test('publish smoke: broker and root test commands enumerate the same top-level test files', () => {
  const expected = readdirSync(join(ROOT, 'test'))
    .filter((entry) => entry.endsWith('.test.mjs'))
    .map((entry) => `test/${entry}`)
    .sort()
  const actual = rootPackage.scripts.test
    .split(/\s+/)
    .filter((entry) => entry.startsWith('test/') && entry.endsWith('.test.mjs'))
    .sort()
  assert.deepEqual(actual, expected)
})

test('publish smoke: npm pack contains the explicit runtime surface only', () => {
  const npmCli = process.env.npm_execpath || (process.platform === 'win32'
    ? join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
    : null)
  const npm = npmCli ? [process.execPath, npmCli] : ['npm']
  const result = spawnSync(npm[0], [...npm.slice(1), 'pack', '--dry-run', '--json'], {
    cwd: ROOT,
    encoding: 'utf8',
  })
  assert.equal(result.status, 0, result.stderr)
  const [report] = JSON.parse(result.stdout)
  const packaged = new Set(report.files.map(({ path }) => path))
  assert.equal(report.name, rootPackage.name)
  assert.equal(report.version, rootPackage.version)
  for (const expected of [
    'broker/Dockerfile',
    'broker/docker-entrypoint.sh',
    'broker/src/protocol.js',
    'lib/protocol.js',
    'adapters/cli/relay.mjs',
    'mcp/relay-mcp.mjs',
  ]) {
    assert.equal(packaged.has(expected), true, `missing packed file: ${expected}`)
  }
  for (const excluded of ['AGENTS.md', 'CONTRACTS.md', 'TASKBOOK.md', 'HANDOFF.md']) {
    assert.equal(packaged.has(excluded), false, `process file is packed: ${excluded}`)
  }
  assert.equal([...packaged].some((path) => /(?:^|\/)(?:node_modules|test|fixtures)(?:\/|$)/.test(path)), false)
  assert.equal([...packaged].some((path) => /(?:^|\/)(?:\.env|[^/]+\.(?:key|pem|p12|pyc))$/.test(path)), false)
})

test('publish smoke: PR metadata names current compatibility and approval boundaries', () => {
  assert.doesNotMatch(pullRequestTemplate, /Wire Protocol v1\.0/)
  assert.match(pullRequestTemplate, /Wire Protocol v2\/v3/)
  assert.match(pullRequestTemplate, /现役 `\/v1\/\*` 路径/)
  assert.match(pullRequestTemplate, /兼容审批/)
})
