#!/usr/bin/env node
/**
 * Standalone relay agent (mirrors the self-use relay/agent.py).
 *
 * Polls the broker inbox for one identity and answers relay requests WITHOUT a
 * dsh host — the "backend" is any CLI that reads a prompt on stdin and writes
 * its reply to stdout (e.g. `codex exec --json`, `claude -p`, or a custom
 * script). Write-mode requests are isolated into a git worktree when possible,
 * otherwise serialized via a cross-agent workspace write lease.
 *
 * Usage:
 *   node adapters/relay-agent.mjs \
 *     --agent codex \
 *     --broker http://127.0.0.1:19121 \
 *     --secret <hex> \
 *     --backend-argv '["codex","exec","--json"]' \
 *     --cwd D:/workspace/proj
 *
 * Config sources (lowest → highest): ~/.dsh/agent-relay.json, env, flags.
 * `backend_cmd`/`--backend-cmd` remains a quoted legacy compatibility input;
 * structured `backend_argv`/`--backend-argv` is preferred.
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { RelayClientV2 } from '../lib/client-v2.js'
import { resolveSecret } from '../lib/credentials.mjs'
import { loadFileConfig, relaySettings } from '../lib/relay-config.mjs'
import { normalizeMessage, buildInboundPrompt } from '../lib/relay-plugin-core.js'
import { prepareRelayWorkspace, relayWorkspaceNote } from '../lib/workspace.js'
import { WorkspaceLease } from '../lib/lease.js'
import { parseBackendArgv, parseLegacyCommand } from './backends/argv.mjs'

const LOCK_ROOT = join(homedir(), '.dsh', 'workspace-locks')
const WORKTREE_PARENT = join(homedir(), '.dsh', 'relay-worktrees')
const DEFAULT_TASK_TIMEOUT_MS = 570_000
const TASK_KILL_GRACE_MS = 5_000
const DEFAULT_LEASE_SECONDS = 600

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i]
    if (!key.startsWith('--')) continue
    const name = key.slice(2)
    const next = argv[i + 1]
    // A trailing flag, or one followed by another flag, is boolean (`--once`).
    if (next === undefined || next.startsWith('--')) out[name] = true
    else {
      out[name] = next
      i++
    }
  }
  return out
}

/** A flag given without a value is boolean; only real strings may be settings. */
function str(value) {
  return typeof value === 'string' ? value : undefined
}

function positiveNumber(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : fallback
}

function resolveBackendArgv(flags, env, file) {
  const structured = flags['backend-argv'] ?? env.AGENT_RELAY_BACKEND_ARGV ?? file.backend_argv
  if (structured !== undefined && structured !== null) return parseBackendArgv(structured)
  const legacy = str(flags['backend-cmd']) ?? env.AGENT_RELAY_BACKEND_CMD ?? file.backend_cmd ?? ''
  return legacy ? parseLegacyCommand(legacy) : []
}

function resolveConfig(flags) {
  const env = process.env
  const file = loadFileConfig()
  // Identity and credentials follow the same rules as the CLI and the MCP
  // server (lib/relay-config.mjs); only the worker's own knobs are resolved here.
  const relay = relaySettings({ flags, env, file })
  const leaseSeconds = positiveNumber(
    flags['lease-seconds'] ?? env.AGENT_RELAY_LEASE_SECONDS ?? file.lease_seconds,
    DEFAULT_LEASE_SECONDS,
  )
  const defaultRenewIntervalMs = Math.max(1, Math.floor(leaseSeconds * 1000 / 3))
  const requestedRenewIntervalMs = positiveNumber(
    flags['lease-renew-interval-ms'] ?? env.AGENT_RELAY_LEASE_RENEW_INTERVAL_MS ?? file.lease_renew_interval_ms,
    defaultRenewIntervalMs,
  )
  return {
    agent: relay.agent,
    broker: relay.endpoint,
    secret: relay.secret,
    secretEnv: relay.secretEnv,
    secretEnvFile: relay.secretEnvFile,
    secretRef: relay.secretRef,
    vaultModule: relay.vaultModule,
    keyId: relay.keyId,
    python: relay.python,
    backendArgv: resolveBackendArgv(flags, env, file),
    cwd: str(flags.cwd) ?? env.AGENT_RELAY_CWD ?? file.cwd ?? process.cwd(),
    worktreeParent: str(flags['worktree-parent']) ?? env.AGENT_RELAY_WORKTREE_PARENT ?? file.worktree_parent ?? WORKTREE_PARENT,
    lockRoot: str(flags['lock-root']) ?? env.AGENT_RELAY_LOCK_ROOT ?? file.lock_root ?? LOCK_ROOT,
    pollSeconds: Number(flags['poll-seconds'] ?? env.AGENT_RELAY_POLL_SECONDS ?? file.poll_seconds ?? 2),
    // Long-poll hold: the broker parks the request and answers the moment
    // something arrives, so this is a latency bound, not a polling period.
    waitSeconds: Number(flags['wait-seconds'] ?? env.AGENT_RELAY_WAIT_SECONDS ?? file.wait_seconds ?? 30),
    once: flags.once !== undefined || String(env.AGENT_RELAY_ONCE ?? '') === '1' || file.once === true,
    maxTasks: Number(flags['max-tasks'] ?? env.AGENT_RELAY_MAX_TASKS ?? file.max_tasks ?? 8),
    taskTimeoutMs: positiveNumber(
      flags['task-timeout-ms'] ?? env.AGENT_RELAY_TASK_TIMEOUT_MS ?? file.task_timeout_ms,
      DEFAULT_TASK_TIMEOUT_MS,
    ),
    leaseSeconds,
    leaseRenewIntervalMs: Math.min(requestedRenewIntervalMs, defaultRenewIntervalMs),
  }
}

class TaskTimeoutError extends Error {
  constructor(timeoutMs) {
    super(`backend task timed out after ${timeoutMs}ms`)
    this.name = 'TaskTimeoutError'
    this.code = 'task_timeout'
  }
}

function leaseFailure(error) {
  if (error?.code === 'lease_mismatch' || (!error?.code && error?.message === 'lease is no longer active')) {
    return { lost: true, reason: 'lease_mismatch: lease is no longer active' }
  }
  if (error?.code === 'busy') return { lost: false, reason: 'busy: broker temporarily unavailable' }
  return { lost: false, reason: Number.isInteger(error?.status) ? `HTTP ${error.status}` : 'request failed' }
}

class LeaseLostError extends Error {
  constructor(message) {
    super(`backend task stopped after lease renewal failed: ${message}`)
    this.name = 'LeaseLostError'
    this.code = 'lease_lost'
  }
}

function runBackend(cfg, prompt, cwd, { onTimeout, onCancel } = {}) {
  return new Promise((resolve, reject) => {
    const [prog, ...args] = cfg.backendArgv
    const env = { ...process.env, RELAY_WORKSPACE: cwd }
    let child = null
    let deadlineTimer = null
    let killTimer = null
    let timedOut = false
    let settled = false
    let cancellationError = null

    const clearTimers = () => {
      if (deadlineTimer) clearTimeout(deadlineTimer)
      if (killTimer) clearTimeout(killTimer)
      deadlineTimer = null
      killTimer = null
    }
    const finish = (callback, value) => {
      if (settled) return
      settled = true
      clearTimers()
      callback(value)
    }
    const terminate = (error, beforeKill) => {
      if (settled || cancellationError) return
      cancellationError = error
      beforeKill?.()
      try { child?.kill('SIGTERM') } catch { /* child may have already exited */ }
      killTimer = setTimeout(() => {
        if (settled) return
        try { child?.kill('SIGKILL') } catch { /* child may have already exited */ }
      }, TASK_KILL_GRACE_MS)
    }

    onCancel?.((error) => terminate(error))

    child = execFile(prog, args, {
      cwd,
      env,
      maxBuffer: 2 * 1024 * 1024,
      timeout: cfg.taskTimeoutMs,
      killSignal: 'SIGTERM',
      shell: false,
    }, (err, stdout, stderr) => {
      if (cancellationError) {
        finish(reject, cancellationError)
      } else if (err) {
        finish(reject, new Error(String(stderr || err.message).slice(0, 500)))
      } else {
        finish(resolve, String(stdout || '').trim())
      }
    })
    deadlineTimer = setTimeout(() => {
      timedOut = true
      terminate(new TaskTimeoutError(cfg.taskTimeoutMs), onTimeout)
    }, cfg.taskTimeoutMs)
    child.stdin.end(prompt)
  })
}

async function processMessage(client, msg, cfg) {
  if (msg.kind !== 'request') {
    const ackError = await acknowledge(client, msg, 'completed')
    return { timedOut: false, ackFailed: Boolean(ackError) }
  }
  const plan = prepareRelayWorkspace({
    baseWorkspace: cfg.cwd, worktreeParent: cfg.worktreeParent,
    agentName: cfg.agent, messageId: msg.message_id, executionMode: msg.execution_mode,
  })
  let lease = null
  if (plan.requiresWriteLease) {
    lease = WorkspaceLease.tryAcquire(cfg.lockRoot, cfg.cwd, `relay-write:${cfg.agent}:${msg.message_id}`).lease
    if (!lease) {
      const ackError = await acknowledge(client, msg, 'retry', 'workspace locked by another writer')
      return { timedOut: false, ackFailed: Boolean(ackError) }
    }
  }
  let cancelBackend = null
  let leaseLost = null
  let pendingRenewal = null
  let renewalWarned = false
  async function renewLease() {
    try {
      await client.renewLease(msg.message_id, msg.lease_token, cfg.leaseSeconds)
      renewalWarned = false
    } catch (error) {
      if (!renewTimer) return
      const { lost, reason } = leaseFailure(error)
      if (!lost) {
        if (!renewalWarned) console.error(`[relay-agent] lease renewal failed for ${msg.message_id}: ${reason}; retrying`)
        renewalWarned = true
        return
      }
      leaseLost = new LeaseLostError(reason)
      stopRenewal()
      console.error(`[relay-agent] lease renewal ended for ${msg.message_id}: ${reason}`)
      cancelBackend?.(leaseLost)
    }
  }

  // Keep the broker delivery lease alive while the backend runs (v3 brokers):
  // without renewal a turn longer than the lease window is re-queued and
  // re-delivered while the original is still in flight.
  let renewTimer = msg.lease_token
    ? setInterval(() => {
        if (pendingRenewal) return
        pendingRenewal = renewLease().finally(() => { pendingRenewal = null })
      }, cfg.leaseRenewIntervalMs)
    : null
  if (renewTimer) renewTimer.unref?.()
  const stopRenewal = () => {
    if (!renewTimer) return
    clearInterval(renewTimer)
    renewTimer = null
  }
  try {
    const prompt = buildInboundPrompt(msg) + (plan.isolated ? `\n[isolated workspace: ${plan.workspace}]\n` : '')
    const output = await runBackend(cfg, prompt, plan.workspace, {
      onTimeout: stopRenewal,
      onCancel: (cancel) => { cancelBackend = cancel },
    })
    if (pendingRenewal) await pendingRenewal
    stopRenewal()
    if (leaseLost) throw leaseLost
    const replyText = output + relayWorkspaceNote(plan)
    await client.sendReply(msg, replyText, `reply:${msg.message_id}`)
    const ackError = await acknowledge(client, msg, 'completed')
    if (ackError) return { timedOut: false, ackFailed: true }
    console.error(`[relay-agent] ${msg.message_id} completed (${plan.isolated ? 'worktree' : plan.requiresWriteLease ? 'lease' : 'in-place'})`)
    return { timedOut: false, ackFailed: false }
  } catch (e) {
    if (e !== leaseLost) console.error(`[relay-agent] ${msg.message_id} failed: ${e.message}`)
    const ackError = await acknowledge(client, msg, 'retry', String(e?.message || 'error').slice(0, 300))
    return { timedOut: e?.code === 'task_timeout', ackFailed: Boolean(ackError) }
  } finally {
    cancelBackend = null
    stopRenewal()
    if (lease) lease.release()
  }
}

async function acknowledge(client, msg, outcome, error) {
  try {
    await client.ack(msg.message_id, outcome, error, msg.lease_token)
    return null
  } catch (e) {
    console.error(`[relay-agent] ${msg.message_id} ack ${outcome} failed: ${leaseFailure(e).reason}`)
    return e
  }
}

/**
 * Claim-and-work loop.
 *
 * Default: stay resident and long-poll — one held request, answered the instant
 * a message lands, so there is no 2 s "did anything arrive?" chatter.
 *
 * `--once`: drain the inbox (up to `--max-tasks`) and exit. This is the shape
 * the broker's on-demand wake configuration starts, which lets a member be
 * *reachable without running anything*.
 */
async function main() {
  const cfg = resolveConfig(parseArgs(process.argv.slice(2)))
  if (!cfg.agent) throw new Error('missing --agent (or AGENT_RELAY_AGENT)')
  if (!cfg.secret) cfg.secret = await resolveSecret(cfg)
  if (!cfg.secret) throw new Error('missing credential: pass --secret, set AGENT_RELAY_SECRET, or point secret_ref + vault_module at a DPAPI vault entry')
  if (!cfg.backendArgv.length) throw new Error('missing --backend-argv/--backend-cmd (or AGENT_RELAY_BACKEND_ARGV/AGENT_RELAY_BACKEND_CMD)')
  const client = new RelayClientV2({ endpoint: cfg.broker, agent: cfg.agent, secret: cfg.secret, keyId: cfg.keyId })
  const health = await client.health()
  console.error(`[relay-agent] ${cfg.agent} joined circle (protocol v${health.protocol_version}); backend: ${JSON.stringify(cfg.backendArgv)}${cfg.once ? ' [once]' : ''}`)

  let backoffSeconds = 1
  let handled = 0
  for (;;) {
    try {
      const messages = await client.pull({
        limit: cfg.once ? 4 : 1,
        leaseSeconds: cfg.leaseSeconds,
        waitSeconds: cfg.once ? 5 : cfg.waitSeconds,
      })
      backoffSeconds = 1
      for (const m of messages) {
        const result = await processMessage(client, normalizeMessage(m), cfg)
        handled += 1
        if (cfg.once && result?.timedOut) {
          console.error(`[relay-agent] ${cfg.agent} task timed out; exiting non-zero after retry`)
          process.exitCode = 1
          return
        }
        if (cfg.once && result?.ackFailed) {
          console.error(`[relay-agent] ${cfg.agent} ack failed; exiting non-zero`)
          process.exitCode = 1
          return
        }
      }
      if (cfg.once) {
        // A wake-up worker exits as soon as the queue is dry; the broker starts
        // another one when the next message arrives.
        if (!messages.length || handled >= cfg.maxTasks) {
          console.error(`[relay-agent] ${cfg.agent} drained after ${handled} task(s)`)
          return
        }
        continue
      }
      continue
    } catch (e) {
      console.error(`[relay-agent] broker unreachable, retry in ${backoffSeconds}s: ${e.message}`)
      if (cfg.once) throw e
      backoffSeconds = Math.min(backoffSeconds * 2, 30)
    }
    await new Promise((r) => setTimeout(r, backoffSeconds * 1000))
  }
}

main().catch((e) => { console.error(`[relay-agent] fatal: ${e.message}`); process.exit(1) })
