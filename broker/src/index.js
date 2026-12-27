/**
 * dsh-agent-relay broker entrypoint.
 *
 *   node broker/src/index.js [--config path/to/config.yaml]
 *
 * Default config path: ./config.yaml (relative to the broker directory).
 */
import { resolve, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig, normalizeConfig } from './config.js'
import { createV2Store } from './store-v2.js'
import { createBrokerServer } from './server.js'

const here = dirname(fileURLToPath(import.meta.url))
const BROKER_DIR = resolve(here, '..')

function parseArgs(argv) {
  const args = { config: join(BROKER_DIR, 'config.yaml') }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--config' && argv[i + 1]) {
      args.config = resolve(argv[i + 1])
      i++
    }
  }
  return args
}

const { config: configPath } = parseArgs(process.argv.slice(2))
const config = normalizeConfig(loadConfig(configPath))
// Resolve dataDir against the broker directory: a relative dataDir (the
// './data' default) must not depend on the process CWD.
const storeV2 = createV2Store({
  dataDir: resolve(BROKER_DIR, config.dataDir),
  persist: config.persist,
  leaseSeconds: config.leaseSeconds,
  maxAttempts: config.maxAttempts,
  requireLeaseToken: config.requireLeaseToken,
})
const server = createBrokerServer({ config, storeV2 })

server.listen(config.port, config.host, () => {
  console.log(`[relay-broker] listening on http://${config.host}:${config.port}`)
  console.log(`[relay-broker] protocol v${config.protocolVersion ?? 3} | storage=sqlite | persist=${config.persist} | retention=${config.messageTtlDays}d`)
})

server.on('error', (err) => {
  console.error(`[relay-broker] fatal: ${err.message}`)
  process.exit(1)
})

/**
 * Server-side housekeeping. This interval belongs to the standalone entrypoint
 * only: createBrokerServer() is also embedded by tests/hosts and intentionally
 * does not inherit a process-wide timer. Embedded callers must schedule cleanup
 * and notifyFailedSenders themselves when they need periodic maintenance.
 * Here it runs on its own timer so expiry bookkeeping and "undelivered" notices
 * do not depend on some agent happening to poll: with the old wiring (notify
 * only from the pull/ack routes) a recipient that never came online produced no
 * signal at all for its sender.
 */
const SWEEP_INTERVAL_MS = 60 * 1000
const sweep = setInterval(() => {
  try {
    storeV2.cleanup(Date.now() / 1000)
    server.notifyFailedSenders?.({ force: true })
  } catch (err) {
    console.error(`[relay-broker] sweep failed: ${err.message}`)
  }
}, SWEEP_INTERVAL_MS)
sweep.unref()

// A held long-poll must be released before shutdown; otherwise `server.close()`
// waits out every remaining `wait_seconds` and the process looks wedged.
let shuttingDown = false
function shutdown() {
  if (shuttingDown) return
  shuttingDown = true
  clearInterval(sweep)
  server.releaseWaiters?.() // answer held long-polls instead of hanging the close
  server.clearWakeGuards?.() // clear detached-worker fallback timers as well
  storeV2.close?.()
  server.closeAllConnections?.()
  server.close(() => process.exit(0))
}
process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)
