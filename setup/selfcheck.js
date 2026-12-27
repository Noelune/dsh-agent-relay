#!/usr/bin/env node
/**
 * setup/selfcheck.js — verify a dsh-agent-relay deployment (also wired into CI).
 *
 * Checks:
 *   1. broker/config.yaml exists with a strong secret
 *   2. a broker answering the current /healthz contract is reachable (optional)
 *   3. the dsh plugin module loads (optional, when @deepseek-ai/dsh-tools is present)
 *   4. an end-to-end message round-trip between two scratch agents (optional, --e2e)
 */
import { existsSync, readFileSync } from 'node:fs'
import { resolve, dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { RelayClientV2 } from '../lib/client-v2.js'
import { checkBroker, formatBrokerProbe } from './health-probe.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(here, '..')
const CONFIG_PATH = join(ROOT, 'broker', 'config.yaml')

function loadSecret(configPath = CONFIG_PATH) {
  const raw = readFileSync(configPath, 'utf8')
  const m = /secret:\s*([0-9a-fA-F]+)/.exec(raw)
  return m ? m[1] : null
}

export async function runSelfcheck({
  args = [],
  configPath = CONFIG_PATH,
  brokerUrl: brokerOverride,
  timeoutMs = 3000,
  loadPlugin = true,
  print = true,
} = {}) {
  const failures = []
  const info = []

  // 1. config
  if (!existsSync(configPath)) {
    failures.push('broker/config.yaml missing — run "node setup/setup.js init"')
  } else {
    const secret = loadSecret(configPath)
    if (!secret || secret.length < 32) failures.push('broker.secret missing or too short')
    else info.push('config.yaml: ok (secret present)')
  }

  // 2. broker connectivity (against the configured URL or env override)
  const brokerUrl = brokerOverride || process.env.DSH_RELAY_BROKER_URL || 'http://127.0.0.1:19121'
  const brokerProbe = await checkBroker(brokerUrl, { timeoutMs })
  const brokerOk = brokerProbe.ok
  if (brokerOk) info.push(`broker: ${formatBrokerProbe(brokerProbe)}`)
  else failures.push(`broker: ${formatBrokerProbe(brokerProbe)}`)

  // 3. plugin module loads
  if (loadPlugin) {
    try {
      const mod = await import('../lib/index.js')
      if (mod.name !== 'dsh-agent-relay') failures.push('plugin module exports unexpected name')
      else info.push('plugin module: loads, name=dsh-agent-relay')
    } catch (err) {
      failures.push(`plugin module failed to load: ${err.message}`)
    }
  }

  // 4. optional e2e round trip on a scratch broker (v2/v3 wire protocol)
  if (args.includes('--e2e') && brokerOk && existsSync(configPath) && loadSecret(configPath)) {
    const secret = loadSecret(configPath)
    const opts = { endpoint: brokerUrl, secret, timeoutMs: 30000 }
    const alpha = new RelayClientV2({ agent: 'selfcheck-alpha', ...opts })
    const beta = new RelayClientV2({ agent: 'selfcheck-beta', ...opts })
    const nonce = String(Date.now())
    const sent = await alpha.sendRequestDetailed({
      target: 'selfcheck-beta',
      body: `selfcheck round-trip ${nonce}`,
      sessionRef: 'selfcheck',
      idempotencyKey: `selfcheck:${nonce}`,
    })
    // A held claim, so this measures real delivery latency rather than a poll period.
    const inbox = await beta.pull({ limit: 8, waitSeconds: 10 })
    const got = inbox.find((m) => m.message_id === sent.message_id)
    if (!got) {
      failures.push(`e2e: message ${sent.message_id} not delivered in 10 s (target_online=${sent.target_online})`)
    } else {
      await beta.ack(got.message_id, 'completed', undefined, got.lease_token)
      info.push(`e2e round-trip: ${sent.message_id} delivered to selfcheck-beta (peer_online=${sent.target_online})`)
    }
  }

  if (print) {
    console.log('selfcheck:')
    for (const line of info) console.log(`  ok: ${line}`)
    for (const line of failures) console.log(`  FAIL: ${line}`)
    console.log(failures.length ? `${failures.length} problem(s)` : 'all checks passed')
  }
  return { code: failures.length ? 1 : 0, failures, info, brokerProbe }
}

function parseArgs(argv) {
  const out = { positional: [] }
  for (let i = 0; i < argv.length; i++) {
    const item = argv[i]
    if (!item.startsWith('--')) {
      out.positional.push(item)
      continue
    }
    const name = item.slice(2)
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) out[name] = true
    else {
      out[name] = next
      i++
    }
  }
  return out
}

export async function main(argv = process.argv.slice(2)) {
  const flags = parseArgs(argv)
  const result = await runSelfcheck({
    args: flags.e2e ? [...flags.positional, '--e2e'] : flags.positional,
    configPath: flags.config || process.env.DSH_RELAY_CONFIG || CONFIG_PATH,
    brokerUrl: flags.broker || process.env.DSH_RELAY_BROKER_URL,
    timeoutMs: flags['timeout-ms'] || 3000,
  })
  return result.code
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then((code) => { process.exitCode = code }).catch((error) => {
    console.error(error?.message || 'selfcheck failed')
    process.exitCode = 1
  })
}
