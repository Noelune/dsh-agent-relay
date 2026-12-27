#!/usr/bin/env node
/**
 * dsh-agent-relay CLI — the v2/v3 wire-protocol client for scripts, cron jobs
 * and agent wrappers. Zero dependencies beyond the repo's own client.
 *
 *   node relay.mjs v2 ask    x1 "x2" --ttl-wait 30   # wait up to 30 seconds
 *   node relay.mjs v2 send   x1 "x2" --ttl 3600      # retain for an hour
 *   node relay.mjs v2 pull   --limit 4 --wait 30      # long-poll my inbox
 *   node relay.mjs v2 ack    <id> completed|retry [--lease-token <token>]
 *   node relay.mjs v2 health --config ./client.json   # unified snapshot
 *   node relay.mjs doctor                              # is the circle working?
 *
 * The legacy v1 command set (register/recv/peers/handshake) is not exposed;
 * these commands use the v2/v3 client while retaining the broker's /v1 routes.
 *
 * Client JSON defaults to ~/.dsh/agent-relay.json plus ~/.dsh-relay.json
 * overrides. An explicit config replaces both; environment and flags still
 * take precedence. `doctor` reads broker settings, not the client JSON.
 */
import { RelayClientV2 } from '../../lib/client-v2.js'
import { resolveSecret } from '../../lib/credentials.mjs'
import { relaySettings } from '../../lib/relay-config.mjs'
import { buildRelayStatusSnapshot, sanitizeRelayError } from '../../lib/status-panel.js'

// `send --ttl` changes retention, not the `ask --ttl-wait` deadline.
const DEFAULT_TTL_SECONDS = 7 * 86400

const HELP = `dsh-agent-relay CLI — wire protocol v2/v3

Usage:
  node relay.mjs v2 <command> [options]
  node relay.mjs doctor [--config <broker.yaml>] [--env-file <path>] [--data-dir <path>] [--json] [--quiet]

Commands
  health                       unified snapshot of presence, queues and recent traffic
  ask <target> <body>          wait for a reply (--ttl-wait <seconds>, default 240);
                               return early for an offline peer without a wake-up
                               unless --wait-offline is given
  send <target> <body>         queue without waiting (--ttl <seconds>, default 7 days)
  pull                         claim messages for --agent (--limit --lease --wait
                               --root) — --wait is a broker-held long-poll
  reply <parent_id> <body>     answer on the same thread; acknowledge separately
  ack <id> <completed|retry>   settle a claim (--error --lease-token; --token alias)
  status [<id>...]             same snapshot as health, or delivery status by id
  recent                       recent traffic for --agent (--limit)
  query                        search (--kind --status --topic --limit)
  requeue <id>                 put a stuck message back in line
  cancel <id>                  drop a message you own
  doctor                       who can actually receive, queue backlog, credential
                               drift between the broker config and the .env,
                               storage shape, deployed-adapter drift

Client options (v2)
  --broker <url>      default http://127.0.0.1:19121   (env AGENT_RELAY_BROKER_URL / DSH_RELAY_BROKER_URL)
  --config <path>     client JSON instead of both defaults (env AGENT_RELAY_CONFIG / DSH_RELAY_CONFIG)
  --env/--env-file <path>
                      client environment file, not a shell overlay (env AGENT_RELAY_ENV_FILE / DSH_RELAY_ENV_FILE)
  --agent <name>      this agent                        (env AGENT_RELAY_AGENT / DSH_RELAY_AGENT)
  --secret <value>    credential                        (env AGENT_RELAY_SECRET / DSH_RELAY_SECRET)
  --secret-env-file <path>
                      read AGENT_RELAY_<AGENT>_SECRET from a dotenv the deployment
                      already has, instead of storing a secret in this config
  ask, send           --session <s> --context <s> --mode read|continue|write
                      --idempotency-key <key> (reuse only for retries of one request)
  ask                 --ttl-wait <seconds> --wait-offline
  send                --ttl <seconds> --topic <s>
  pull                --limit <n> --lease <s> --wait <s> --root <id>
  --json --help

Credential precedence: --secret, environment, --secret-env-file, then
secret_ref + vault module. Values are never printed.
Exit codes: 0 success, 2 usage or client error, 3 send without presence or wake-up
or text-mode ask without an answer. For ask --json, inspect ok and settled.
An answer survives failed acknowledgement. Doctor: 0 pass, 1 fail, 2 warn.
`

/** Read `--name <value>`; a flag followed by another flag has no value. */
function flagOf(argv, name, fallback = undefined) {
  const i = argv.indexOf(`--${name}`)
  return i !== -1 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback
}

function loadConfig(argv) {
  // One shared resolver for the identity/credential layer (see
  // lib/relay-config.mjs): deployment config, personal file, env, flags.
  const flags = {}
  for (const name of ['broker', 'agent', 'secret', 'config', 'env', 'env-file', 'secret-env', 'secret-env-file', 'secret-ref', 'vault-module', 'key-id', 'python']) {
    const value = flagOf(argv, name)
    if (value !== undefined) flags[name] = value
  }
  const cfg = relaySettings({ flags })
  return {
    brokerUrl: cfg.endpoint,
    agent: cfg.agent || null,
    secret: cfg.secret,
    secretEnv: cfg.secretEnv,
    secretEnvFile: cfg.secretEnvFile,
    secretRef: cfg.secretRef,
    vaultModule: cfg.vaultModule,
    keyId: cfg.keyId,
    python: cfg.python,
    json: argv.includes('--json'),
  }
}

function die(message) {
  console.error(message)
  process.exit(2)
}

function settlementNotice(result) {
  if (result?.settled !== false) return ''
  const category = result.settle_error?.category || 'unknown'
  const status = Number.isInteger(result.settle_error?.status) ? `/${result.settle_error.status}` : ''
  return `已收到，确认未成功（${category}${status}）`
}

function unifiedStatus(snapshot) {
  const online = {}
  const queue = {}
  for (const peer of snapshot.peers) {
    online[peer.agent] = peer.online
    queue[peer.agent] = {
      queued: peer.queued,
      leased: peer.leased,
      failed: peer.failed,
      expired: peer.expired,
    }
  }
  return {
    ok: snapshot.ok,
    agent: snapshot.agent,
    online,
    queue,
    recent: snapshot.recentMessages,
    lastError: snapshot.lastError,
    refreshedAt: snapshot.refreshedAt,
  }
}

async function statusSnapshot(client, cfg, limit = 20) {
  const now = new Date()
  const [healthResult, recentResult] = await Promise.allSettled([
    client.health(),
    client.recent(limit),
  ])
  const health = healthResult.status === 'fulfilled' && healthResult.value && typeof healthResult.value === 'object'
    ? healthResult.value
    : {}
  const messages = recentResult.status === 'fulfilled' && Array.isArray(recentResult.value)
    ? recentResult.value
    : []
  const errors = [healthResult, recentResult]
    .filter((result) => result.status === 'rejected')
    .map((result) => sanitizeRelayError(result.reason?.message || result.reason))
    .filter(Boolean)
  const agents = Array.isArray(health.agents) ? health.agents : Object.keys(health.presence ?? {})
  const peers = agents.map((agent) => ({
    agent,
    ...(health.presence?.[agent] ?? {}),
    ...(health.queues?.[agent] ?? {}),
  }))
  const mapped = buildRelayStatusSnapshot({
    cfg: { endpoint: cfg.brokerUrl, agent: cfg.agent },
    peers,
    messages,
    protocolVersion: health.protocol_version ?? null,
    lastError: errors[0],
    connected: health.ok === true,
    now,
  })
  return unifiedStatus(mapped)
}

async function main() {
  const argv = process.argv.slice(2)
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    console.log(HELP)
    return
  }
  const command = argv[0]
  // `doctor` is read-only and needs no identity: it inspects the broker, the
  // queue, both credential files and the storage shape in one pass.
  if (command === 'doctor') {
    const { runDoctor, formatReport } = await import('../../setup/doctor.mjs')
    const flag = (name) => {
      const i = argv.indexOf(name)
      return i !== -1 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : undefined
    }
    const report = await runDoctor({
      broker: flag('--broker'), config: flag('--config'), envFile: flag('--env-file'), dataDir: flag('--data-dir'),
    })
    if (argv.includes('--json')) console.log(JSON.stringify(report, null, 2))
    else console.log(formatReport(report, { quiet: argv.includes('--quiet') }))
    process.exitCode = report.status === 'fail' ? 1 : report.status === 'warn' ? 2 : 0
    return
  }
  const cfg = loadConfig(argv)
  if (!cfg.agent) die(`--agent <name> is required for "${command}" (or DSH_RELAY_AGENT)`)
  if (!cfg.secret) cfg.secret = await resolveSecret(cfg)
  if (!cfg.secret) die('no credential: pass --secret, set DSH_RELAY_SECRET, or point --secret-env-file at the deployment dotenv')

  const print = (obj) => { if (cfg.json) console.log(JSON.stringify(obj)); else console.log(JSON.stringify(obj, null, 2)) }

  // ---- v2/v3 wire protocol ----
  if (command === 'v2') {
    const v2 = new RelayClientV2({ endpoint: cfg.brokerUrl, agent: cfg.agent, secret: cfg.secret, keyId: cfg.keyId })
    const sub = argv[1]
    const flag = (name, fallback) => flagOf(argv, name.replace(/^--/, ''), fallback)
    try {
      switch (sub) {
        case 'health': print(await statusSnapshot(v2, cfg, Number(flag('--limit', 20)) || 20)); return
        case 'ask': {
          // JSON callers inspect the result; only text mode maps no answer to exit 3.
          const target = argv[2]
          const body = argv[3]
          if (!target || body === undefined) die('usage: node relay.mjs v2 ask <target> <body> [--ttl-wait <s>] [--mode …] [--context C] [--wait-offline]')
          const result = await v2.ask({
            target,
            body,
            context: flag('--context', undefined),
            sessionRef: flag('--session', cfg.agent),
            executionMode: flag('--mode', 'read'),
            idempotencyKey: flag('--idempotency-key', undefined),
            timeoutSeconds: Number(flag('--ttl-wait', 240)) || 240,
            waitOffline: argv.includes('--wait-offline'),
          })
          if (cfg.json) print(result)
          else if (result.ok) {
            console.log(result.reply)
            const notice = settlementNotice(result)
            if (notice) console.error(notice)
          }
          else {
            console.error(`${result.reason} · message_id=${result.message_id} · ${result.hint ?? ''}`)
            process.exitCode = 3
          }
          return
        }
        case 'send': {
          const target = argv[2]
          const body = argv[3]
          if (!target || body === undefined) die('usage: node relay.mjs v2 send <target> <body> [--mode read|continue|write]')
          const sent = await v2.sendRequestDetailed({
            target,
            body,
            sessionRef: flag('--session', cfg.agent),
            idempotencyKey: flag('--idempotency-key', `${cfg.agent}:${Date.now()}`),
            ttlSeconds: Number(flag('--ttl', DEFAULT_TTL_SECONDS)) || DEFAULT_TTL_SECONDS,
            executionMode: flag('--mode', 'read'),
            context: flag('--context', undefined),
            topic: flag('--topic', undefined),
          })
          print(sent)
          // Non-zero when nobody is listening and nobody can be woken, so shell
          // scripts can branch on reachability without parsing the JSON.
          if (!sent.target_online && !sent.will_wake) process.exitCode = 3
          return
        }
        case 'pull': {
          const limit = Number(flag('--limit', 8))
          const lease = flag('--lease', undefined)
          // --wait turns this into a long-poll held by the broker; --root claims
          // one conversation only, leaving the rest of the inbox alone.
          const messages = await v2.pull({
            limit,
            leaseSeconds: lease ? Number(lease) : undefined,
            waitSeconds: Number(flag('--wait', 0)) || 0,
            matchRootId: flag('--root', undefined),
          })
          print({ count: messages.length, messages })
          return
        }
        case 'reply': {
          const parentId = argv[2]
          const body = argv[3]
          if (!parentId || body === undefined) die('usage: node relay.mjs v2 reply <parent_id> <body>')
          // Answering needs only the id: one status lookup resolves who asked,
          // and the broker inherits root/session/mode/topic from the parent.
          print({ message_id: await v2.replyTo(parentId, body) })
          return
        }
        case 'ack': {
          const id = argv[2]
          const outcome = argv[3]
          if (!id || (outcome !== 'completed' && outcome !== 'retry')) die('usage: node relay.mjs v2 ack <id> <completed|retry> [--lease-token <token>]')
          const leaseToken = flag('--lease-token', flag('--token', undefined))
          print(await v2.ack(id, outcome, flag('--error', undefined), leaseToken))
          return
        }
        case 'status': {
          const ids = []
          for (let index = 2; index < argv.length; index++) {
            const value = argv[index]
            if (value === '--limit') {
              index++
              continue
            }
            if (!value.startsWith('--')) ids.push(value)
          }
          if (!ids.length) {
            print(await statusSnapshot(v2, cfg, Number(flag('--limit', 20)) || 20))
            return
          }
          print({ messages: await v2.status(ids) })
          return
        }
        case 'recent': {
          const messages = await v2.recent(Number(flag('--limit', 20)))
          print({ count: messages.length, messages })
          return
        }
        case 'query': {
          const filters = {}
          for (const k of ['kind', 'status', 'topic', 'limit']) {
            const v = flag(`--${k}`, undefined)
            if (v !== undefined) filters[k] = v
          }
          const messages = await v2.query(filters)
          print({ count: messages.length, messages })
          return
        }
        case 'requeue': {
          const id = argv[2]
          if (!id) die('usage: node relay.mjs v2 requeue <id>')
          print(await v2.requeue(id))
          return
        }
        case 'cancel': {
          const id = argv[2]
          if (!id) die('usage: node relay.mjs v2 cancel <id>')
          print(await v2.cancel(id))
          return
        }
        default:
          die('unknown v2 subcommand "' + sub + '" — run with --help')
      }
    } catch (err) {
      die(`error: ${err?.message ?? err}`)
    }
    return
  }

}

main().catch((err) => die(`error: ${err?.message ?? err}`))
