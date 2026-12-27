/**
 * Inbox polling worker.
 *
 * Against a 0.6+ broker this is a **long-poll**: one held request that the
 * broker answers when a message lands, so delivery latency and empty-response
 * chatter no longer depend on the polling period. Adaptive backoff is kept for
 * the *error* path and doubles as the fallback cadence for an older broker
 * that ignores `wait_seconds`.
 *
 * Logging is rate-limited: first failure, backoff-step changes and every
 * ~10 minutes at the cap log one line; recovery logs exactly once.
 *
 * Extracted from lib/index.js (2026-08-29 stabilization split).
 */
export const DEFAULT_LEASE_SECONDS = 600

function watchLease(client, message, leaseSeconds, stopping, reportError) {
  const token = message.lease_token
  let deadline = message.lease_until == null ? null : Number(message.lease_until) * 1000
  if (token && deadline == null) deadline = Date.now() + leaseSeconds * 1000
  let timer = null
  let pending = null
  let closed = false

  function stop() {
    if (closed) return
    closed = true
    clearTimeout(timer)
    pending?.resolve()
    pending = null
  }

  function lose(reason) {
    if (closed) return
    stop()
    reportError('message ' + message.message_id + ' lease lost: ' + reason)
  }

  function active() {
    if (stopping()) stop()
    if (closed) return false
    if (deadline != null && (!Number.isFinite(deadline) || deadline <= Date.now())) {
      lose('expired or invalid deadline')
      return false
    }
    return true
  }

  async function ready() {
    if (pending && active()) await pending.promise
    return active()
  }

  function schedule() {
    if (!active() || !token) return
    const remaining = deadline - Date.now()
    timer = setTimeout(renew, Math.max(1, Math.floor(remaining / 3)))
    timer.unref?.()
  }

  async function renew() {
    if (!active()) return
    pending = Promise.withResolvers()
    timer = setTimeout(() => lose('renewal timed out'), Math.max(1, deadline - Date.now()))
    timer.unref?.()
    try {
      const until = await client.renewLease(message.message_id, token, leaseSeconds)
      if (!active()) return
      clearTimeout(timer)
      deadline = Number(until) * 1000
      if (!Number.isFinite(deadline) || deadline <= Date.now()) {
        lose('renewal failed: invalid deadline')
        return
      }
      pending.resolve()
      pending = null
      schedule()
    } catch (error) {
      const rejected = error?.code === 'lease_mismatch' || error?.message === 'lease is no longer active'
      lose(rejected ? 'renewal failed: broker rejected lease' : 'renewal failed: request error')
    }
  }

  schedule()
  return { active, ready, stop, reportError }
}

export async function ackDelivery(client, message, outcome, { diag, error, lease }) {
  if (lease && !(await lease.ready())) return false
  lease?.stop()
  const leaseToken = message.lease_token ?? ''
  let reason
  if (outcome === 'retry') {
    const detail = String(error?.message || error || 'error')
    reason = (leaseToken ? detail.replaceAll(leaseToken, '[redacted]') : detail).slice(0, 300)
    diag('message ' + message.message_id + ' handling failed: ' + reason)
  }
  try {
    await client.ack(message.message_id, outcome, reason, leaseToken)
    return true
  } catch {
    diag('message ' + message.message_id + ' ' + outcome + ' ack failed')
    return false
  }
}

export function createInboxWorker({ cfg, diag, getClient, handleMessage, isStopping }) {
  const leaseSeconds = cfg.leaseSeconds ?? DEFAULT_LEASE_SECONDS
  let stopped = false
  const stopping = () => stopped || isStopping()
  let batch = []
  let lastDeliveryError = null
  let inboxBusy = false
  let lastError = null
  let lastPollAt = null
  let pollTimer = null
  let retryAfterMs = 0
  let consecutiveFailures = 0
  let lastLoggedBackoffMs = 0
  let lastActivityAt = Date.now()

  function reportError(reason) {
    lastDeliveryError = reason
    diag(reason)
  }

  function stopBatch() {
    for (const { lease } of batch) lease.stop()
    batch = []
  }

  async function inboxTick() {
    const client = getClient()
    if (!client || inboxBusy || stopping()) return
    inboxBusy = true
    try {
      const messages = await client.pull({ limit: 4, waitSeconds: cfg.longPollSeconds, leaseSeconds })
      if (stopping()) return
      if (lastError && consecutiveFailures > 0) {
        // 恢复只报一次；连续失败期间按退避步长限制日志频率。
        diag('broker reachable again after ' + consecutiveFailures + ' failed attempt(s)')
      }
      retryAfterMs = 0
      consecutiveFailures = 0
      lastError = null
      if (messages.length) lastDeliveryError = null
      for (const message of messages) {
        batch.push({ message, lease: watchLease(client, message, leaseSeconds, stopping, reportError) })
      }
      for (const { message, lease } of batch) {
        if (stopping()) break
        if (!(await lease.ready())) continue
        lastActivityAt = Date.now()
        try {
          await handleMessage(message, lease)
        } catch (error) {
          await ackDelivery(client, message, 'retry', { diag, error, lease })
        } finally {
          lease.stop()
        }
      }
      return messages.length
    } catch (e) {
      retryAfterMs = retryAfterMs === 0 ? 2000 : Math.min(retryAfterMs * 2, 30000)
      lastError = e?.message || String(e)
      consecutiveFailures += 1
      // First failure, each backoff step change, and one line every ~10 min at
      // the cap get logged; the rest stay silent.
      const shouldLog = consecutiveFailures === 1
        || retryAfterMs !== lastLoggedBackoffMs
        || consecutiveFailures % 20 === 0
      if (shouldLog) {
        lastLoggedBackoffMs = retryAfterMs
        diag('broker unreachable, backing off ' + retryAfterMs + 'ms (consecutive ' + consecutiveFailures + '): ' + lastError)
      }
      return 0
    } finally {
      stopBatch()
      inboxBusy = false
      lastPollAt = new Date().toISOString()
    }
  }

  function scheduleNextPoll() {
    if (stopping() || pollTimer) return
    let delay = cfg.fastPollSeconds * 1000
    if (retryAfterMs > 0) {
      delay = retryAfterMs
    } else if (Date.now() - lastActivityAt > cfg.idleAfterSeconds * 1000) {
      delay = cfg.idlePollSeconds * 1000
    }
    // Use a plain setTimeout (not ctx.timeout, which is registered as a cordis
    // effect and can drop the recursive chain on some harnesses).
    pollTimer = setTimeout(() => {
      pollTimer = null
      inboxTick()
        .then((count) => {
          // Backlog: drain immediately instead of idling for another period.
          if (count > 0 && !stopping()) return inboxTick()
          return undefined
        })
        .catch((e) => diag('inbox tick error: ' + e.message))
        .finally(() => scheduleNextPoll())
    }, delay)
  }

  function stop() {
    stopped = true
    stopBatch()
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null }
  }

  return {
    scheduleNextPoll,
    stop,
    getLastError: () => lastError || lastDeliveryError,
    getLastPollAt: () => lastPollAt,
  }
}
