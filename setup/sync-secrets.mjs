#!/usr/bin/env node
/**
 * Cross-check relay member secrets between the broker YAML and the agent-side
 * .env file. The broker authenticates with agents.<name>.secret from the YAML
 * while every client signs with AGENT_RELAY_<NAME>_SECRET from .env — when
 * the two drift, members start receiving 401s. This tool detects (and
 * optionally repairs) that drift. Secret values are never printed.
 *
 * Usage:
 *   node setup/sync-secrets.mjs                    # check: report drift, exit 1 on mismatch
 *   node setup/sync-secrets.mjs --apply            # copy .env values into the YAML (backs up first)
 *   node setup/sync-secrets.mjs --config <yaml> --env <file>
 */

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import {
  commitSecretFiles,
  compareSecrets,
  envKeyFor,
  parseEnvSecrets,
  parseYamlAgents,
  preserveTextFormat,
  recoverSecretFiles,
  transactionMarkerPath,
} from './secret-io.mjs'

const DEFAULT_ENV = 'D:\\AI机器人\\飞书CodexClaude机器人\\.env'

function defaultConfigPath() {
  return join(homedir(), '.dsh', 'relay-broker', 'config-19121.yaml')
}

export async function main(argv = process.argv.slice(2), { transactionHooks } = {}) {
  const apply = argv.includes('--apply')
  const configIndex = argv.indexOf('--config')
  const envIndex = argv.indexOf('--env')
  const configPath = configIndex === -1 ? defaultConfigPath() : argv[configIndex + 1]
  const envPath = envIndex === -1 ? DEFAULT_ENV : argv[envIndex + 1]
  const markerPath = transactionMarkerPath(configPath)

  try {
    recoverSecretFiles({ markerPath })
  } catch {
    console.error('secret recovery failed; refusing to modify files')
    return 1
  }

  if (!existsSync(configPath) || !existsSync(envPath)) {
    console.error(`config or .env not found:\n  config: ${configPath}\n  env:    ${envPath}`)
    console.error('usage: node setup/sync-secrets.mjs [--apply] [--config <yaml>] [--env <file>]')
    return 2
  }

  const configText = readFileSync(configPath, 'utf8')
  const { lines, agents } = parseYamlAgents(configText)
  const envSecrets = parseEnvSecrets(readFileSync(envPath, 'utf8'))
  const { ok, drift, onlyYaml, onlyEnv } = compareSecrets(agents, envSecrets)

  console.log(`config: ${configPath}`)
  console.log(`env:    ${envPath}`)
  console.log(`ok=${ok} drift=${drift.length} only-in-yaml=${onlyYaml.length} only-in-env=${onlyEnv.length}`)
  for (const name of drift) console.log(`  DRIFT: ${name} (values differ)`)
  for (const name of onlyYaml) console.log(`  MISSING-IN-ENV: ${name}`)
  for (const name of onlyEnv) console.log(`  MISSING-IN-YAML: ${name}`)

  if (!apply) return drift.length || onlyYaml.length || onlyEnv.length ? 1 : 0

  if (!drift.length) {
    console.log('nothing to apply; YAML already matches .env')
    return 0
  }

  const stamp = `${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 15)}-${randomBytes(4).toString('hex')}`
  const backupPath = `${configPath}.bak-syncsecrets-${stamp}`
  for (const name of drift) {
    const rec = agents.get(name)
    lines[rec.secretLineIndex] = rec.secretPrefix + envSecrets.get(envKeyFor(name, envSecrets))
  }
  const nextConfig = preserveTextFormat(configText, lines)
  const validateConfig = (text) => {
    const verify = parseYamlAgents(text)
    return drift.every((name) => verify.agents.get(name)?.secret === envSecrets.get(envKeyFor(name, envSecrets)))
  }

  try {
    commitSecretFiles({
      markerPath,
      hooks: transactionHooks,
      files: [{ path: configPath, content: nextConfig, backupPath, validate: validateConfig }],
    })
  } catch {
    console.error('secret update failed; original file was restored where possible; rerun to recover if needed')
    return 1
  }
  console.log(`applied .env values for: ${drift.join(', ')}`)
  console.log(`backup: ${backupPath}`)
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main()
}
