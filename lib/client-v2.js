/**
 * RelayClientV2 — v2/v3 client using the broker's /v1 routes.
 *
 * Speaks both signature schemes against a bilingual broker: pass `keyId` to
 * sign with the v3 keyring scheme (X-Agent-Relay-Key-Id header), or leave it
 * empty for the v2 legacy scheme. Newer brokers include `lease_token` /
 * `lease_until`; pass the token to `ack()` for the strict single-use guard and
 * use `renewLease()` while a long-running turn is in flight.
 */
import { createHash, randomUUID } from 'node:crypto'
import {
  canonicalBody, makeSignature, SIGNATURE_HEADERS,
  DEFAULT_REQUEST_TTL_SECONDS, MAX_WAIT_SECONDS, RelayMessage,
} from './protocol.js'

function stableRootId(agent, idempotencyKey) {
  return createHash('sha256').update(`${agent}\0${idempotencyKey}`).digest('hex').slice(0, 32)
}

const DEFAULT_ASK_TIMEOUT_SECONDS = 240

export class RelayClientV2 {
  /**
   * @param {object} opts
   * @param {string} opts.endpoint - e.g. http://127.0.0.1:19121
   * @param {string} opts.agent - this agent's name (lowercase)
   * @param {string} opts.secret - the agent's HMAC secret
   * @param {string} [opts.keyId] - key id for v3 signatures (empty = v2 scheme)
   * @param {number} [opts.timeoutMs=15000]
   */
  constructor({ endpoint, agent, secret, keyId = '', timeoutMs = 15000 }) {
    this.endpoint = String(endpoint).replace(/\/$/, '')
    this.agent = String(agent).trim().toLowerCase()
    this.secret = secret
    this.keyId = String(keyId || '').trim()
    this.timeoutMs = timeoutMs
  }

  async #request(method, path, payload, { timeoutMs } = {}) {
    const hasBody = !['GET', 'HEAD'].includes(method.toUpperCase())
    const body = canonicalBody(payload ?? {})
    // The broker only reads a request body for POST/PUT/PATCH and verifies the
    // signature against the raw bytes it received — for GET it sees an empty
    // body, so the client signs over empty bytes and sends none.
    const wireBody = hasBody ? body : Buffer.alloc(0)
    const timestamp = String(Math.floor(Date.now() / 1000))
    const headers = {
      'content-type': 'application/json',
      [SIGNATURE_HEADERS.agent]: this.agent,
      [SIGNATURE_HEADERS.timestamp]: timestamp,
      [SIGNATURE_HEADERS.signature]: makeSignature(this.agent, this.secret, method, path, timestamp, wireBody, this.keyId),
    }
    if (this.keyId) headers[SIGNATURE_HEADERS.keyId] = this.keyId
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs ?? this.timeoutMs)
    try {
      const res = await fetch(this.endpoint + path, {
        method,
        headers,
        body: hasBody ? wireBody : undefined,
        signal: controller.signal,
      })
      const text = await res.text()
      let data = null
      try { data = text ? JSON.parse(text) : null } catch { data = null }
      if (res.status >= 400) {
        const error = new Error(String(data?.error?.message || `relay request failed (${res.status})`).slice(0, 500))
        error.category = 'http'
        error.status = res.status
        if (typeof data?.error?.code === 'string') error.code = data.error.code
        throw error
      }
      return data
    } finally {
      clearTimeout(timer)
    }
  }

  /** GET /healthz — raw broker health, not the combined CLI/MCP snapshot. */
  async health() {
    return this.#request('GET', '/healthz', {})
  }

  /**
   * Return the broker receipt. `target_online` reflects recent activity, not
   * delivery. Older brokers may omit it and `will_wake`.
   * Reuse `idempotencyKey` for retries of one request. It also gives the
   * request a stable root unless `rootId` is supplied. Omit it for a new send.
   */
  async sendRequestDetailed({
    target, body, sessionRef, idempotencyKey = '', ttlSeconds = DEFAULT_REQUEST_TTL_SECONDS,
    executionMode = 'read', context, topic, rootId,
  }) {
    const explicitKey = String(idempotencyKey || '').trim()
    const key = explicitKey || randomUUID().replace(/-/g, '')
    const payload = {
      origin: this.agent,
      target: String(target).trim().toLowerCase(),
      kind: 'request',
      body,
      session_ref: sessionRef,
      idempotency_key: key,
      ttl_seconds: ttlSeconds,
      execution_mode: executionMode,
    }
    if (rootId) payload.root_id = String(rootId)
    else if (explicitKey) payload.root_id = stableRootId(this.agent, key)
    if (context) payload.context = context
    if (topic) payload.topic = topic
    const data = await this.#request('POST', '/v1/messages', payload)
    return data
  }

  /** Return the message_id, including the original id on a deduplicated retry. */
  async sendRequest(args) {
    const data = await this.sendRequestDetailed(args)
    return data.message_id
  }

  /** Reply to an incoming message. Returns the new reply message_id. */
  async sendReply(incoming, body, idempotencyKey) {
    const now = Date.now() / 1000
    const ttl = Math.max(60, Math.floor((Number(incoming.expires_at) || 0) - now))
    const payload = {
      origin: this.agent,
      target: incoming.origin,
      kind: 'reply',
      body,
      session_ref: incoming.session_ref,
      parent_id: incoming.message_id,
      idempotency_key: idempotencyKey,
      ttl_seconds: ttl,
    }
    const data = await this.#request('POST', '/v1/messages', payload)
    return data.message_id
  }

  /**
   * Answer a message by id alone, for callers (CLI, MCP tool) that hold just the
   * id they pulled rather than the full envelope. One `status` lookup resolves
   * who asked, then this defers to `sendReply` so the wire payload — and the
   * broker's reply authority check against the parent's (target, origin) — is
   * shaped in exactly one place.
   */
  async replyTo(parentId, body, idempotencyKey = `${this.agent}:reply:${parentId}`) {
    const [parent] = await this.status([parentId])
    if (!parent || parent.status === 'not_found') {
      const err = new Error(`no such message (or you are not a party to it): ${parentId}`)
      err.code = 'no_such_message'
      throw err
    }
    if (parent.kind !== 'request') {
      const err = new Error(`message ${parentId} is a ${parent.kind}, not a request to answer`)
      err.code = 'bad_request'
      throw err
    }
    return this.sendReply(
      { message_id: parent.message_id, origin: parent.origin, target: parent.target, expires_at: parent.expires_at },
      body,
      idempotencyKey,
    )
  }

  /**
   * Lease queued messages addressed to this agent.
   *
   * `waitSeconds` requests one long-poll (at most 120 seconds). `matchRootId`
   * restricts the claim to one conversation, leaving other messages queued.
   */
  async pull({ limit, leaseSeconds, waitSeconds = 0, matchRootId } = {}) {
    const payload = { agent: this.agent }
    if (limit !== undefined) payload.limit = limit
    if (leaseSeconds !== undefined) payload.lease_seconds = leaseSeconds
    if (matchRootId) payload.match_root_id = String(matchRootId)
    if (waitSeconds > 0) payload.wait_seconds = Math.min(Math.floor(waitSeconds), MAX_WAIT_SECONDS)
    // The held request outlives the default 15 s socket timeout on purpose.
    const timeoutMs = waitSeconds > 0 ? waitSeconds * 1000 + 10_000 : undefined
    const data = await this.#request('POST', '/v1/pull', payload, { timeoutMs })
    return (data.messages || []).map((m) => RelayMessage.fromDict(m))
  }

  /**
   * Send once and repeat root-scoped long-polls until a reply or the deadline.
   * An offline peer without a wake-up returns early unless `waitOffline` is set.
   * Reuse `idempotencyKey` to retry the same request, not to group new work.
   * `ok` means a reply arrived. A failed acknowledgement leaves the reply and
   * its id intact with `settled: false`; it never triggers another send.
   *
   * @returns {Promise<object>} result with `ok`, message/root ids, presence,
   *   optional `reply`/`reply_message_id`, `settled`/`settle_error`, or
   *   `reason`/`hint`; `waited_seconds` is always included.
   */
  async ask({ target, body, context, sessionRef = '', idempotencyKey, timeoutSeconds = DEFAULT_ASK_TIMEOUT_SECONDS, executionMode = 'read', waitOffline = false }) {
    const explicitKey = String(idempotencyKey || '').trim()
    const rootId = explicitKey ? stableRootId(this.agent, explicitKey) : randomUUID().replace(/-/g, '')
    const started = Date.now() / 1000
    const requestedTimeout = Number(timeoutSeconds)
    const effectiveTimeout = Number.isFinite(requestedTimeout)
      ? Math.max(1, requestedTimeout)
      : DEFAULT_ASK_TIMEOUT_SECONDS
    const sent = await this.sendRequestDetailed({
      target, body, sessionRef: sessionRef || this.agent,
      idempotencyKey: explicitKey || `ask:${rootId}`,
      executionMode, context, rootId,
    })
    const result = {
      message_id: sent.message_id,
      root_id: sent.root_id ?? rootId,
      target_online: sent.target_online !== false,
      will_wake: sent.will_wake === true,
    }
    // Returning early does not cancel the queued request.
    if (!result.target_online && !result.will_wake && !waitOffline) {
      return {
        ok: false,
        ...result,
        reason: 'peer_offline',
        waited_seconds: 0,
        hint: sent.hint ?? `请求已留存，等 ${target} 上线后会自动投递`,
      }
    }
    const deadline = started + effectiveTimeout
    for (;;) {
      const remaining = deadline - Date.now() / 1000
      if (remaining <= 0) {
        return {
          ok: false,
          ...result,
          reason: sent.target_online === false
            ? 'peer_offline'
            : 'timeout',
          waited_seconds: Math.round(Date.now() / 1000 - started),
          hint: sent.hint ?? '请求已留存，稍后可用 relay_inbox 或 agent_relay_status 取回结果',
        }
      }
      const held = Math.min(remaining, MAX_WAIT_SECONDS)
      const messages = await this.pull({
        limit: 4, waitSeconds: held, matchRootId: result.root_id, leaseSeconds: 300,
      })
      const answer = messages.find((m) => m.kind === 'reply') ?? messages[0]
      if (answer) {
        let settled = false
        let settleError = null
        try {
          await this.ack(answer.message_id, 'completed', undefined, answer.lease_token)
          settled = true
        } catch (error) {
          settleError = {
            category: error?.category || (error?.name === 'AbortError' ? 'transport' : 'transport'),
            ...(Number.isInteger(error?.status) ? { status: error.status } : {}),
            message: String(error?.message || error).slice(0, 240),
          }
        }
        return {
          ok: true,
          ...result,
          reply: answer.body,
          reply_message_id: answer.message_id,
          settled,
          settle_error: settleError,
          waited_seconds: Math.round(Date.now() / 1000 - started),
        }
      }
    }
  }

  /**
   * Acknowledge a message leased by `pull()` through POST `/v1/ack`.
   *
   * `leaseToken` is optional for v2 compatibility. When present, the broker
   * checks that it belongs to the active, unexpired lease before settling the
   * message; callers should pass the token returned with the same pull result.
   *
   * @param {string} messageId message identifier returned by `pull()`.
   * @param {'completed'|'retry'} outcome settlement outcome.
   * @param {string} [error=''] retry detail, truncated by the broker if needed.
   * @param {string} [leaseToken=''] lease token returned by `pull()`.
   * @returns {Promise<object|null>} broker acknowledgement response.
   */
  async ack(messageId, outcome, error, leaseToken = '') {
    const payload = { agent: this.agent, message_id: messageId, outcome }
    if (error) payload.error = error
    if (leaseToken) payload.lease_token = leaseToken
    return this.#request('POST', '/v1/ack', payload)
  }

  /**
   * Extend an active message lease through POST `/v1/lease/renew`.
   *
   * The token is required so a stale or replayed lease cannot be extended.
   * Omit `leaseSeconds` to use the broker default; the returned Unix timestamp
   * is the lease expiry to use for the next renewal decision.
   *
   * @param {string} messageId message identifier returned by `pull()`.
   * @param {string} leaseToken lease token returned by the same `pull()`.
   * @param {number} [leaseSeconds] requested extension in seconds.
   * @returns {Promise<number>} new `lease_until` Unix timestamp.
   */
  async renewLease(messageId, leaseToken, leaseSeconds) {
    const payload = { agent: this.agent, message_id: messageId, lease_token: leaseToken }
    if (leaseSeconds !== undefined) payload.lease_seconds = leaseSeconds
    const data = await this.#request('POST', '/v1/lease/renew', payload)
    return data.lease_until
  }

  /** Batch status lookup for message ids this agent is party to. */
  async status(messageIds) {
    const data = await this.#request('POST', '/v1/status', { agent: this.agent, message_ids: messageIds })
    return data.messages || []
  }

  /** Most recent messages this agent was involved in. */
  async recent(limit = 20) {
    const data = await this.#request('POST', '/v1/recent', { agent: this.agent, limit })
    return data.messages || []
  }

  /** Read-only search of this agent's messages. */
  async query(filters = {}) {
    const data = await this.#request('POST', '/v1/messages/query', { agent: this.agent, ...filters })
    return data.messages || []
  }

  /** Admin: requeue a failed/expired/leased message. */
  async requeue(messageId) {
    return this.#request('POST', '/v1/admin/requeue', { agent: this.agent, message_id: messageId })
  }

  /** Admin: cancel a non-terminal message. */
  async cancel(messageId) {
    return this.#request('POST', '/v1/admin/cancel', { agent: this.agent, message_id: messageId })
  }

  /** Admin: list stuck (non-terminal) messages targeting this agent. */
  async adminStatus(limit = 50) {
    const data = await this.#request('POST', '/v1/admin/status', { agent: this.agent, limit })
    return data.messages || []
  }
}
