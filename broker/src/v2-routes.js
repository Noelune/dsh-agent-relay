/**
 * v2/v3 wire-protocol routes (docs/PROTOCOL-V2.md) — messages, pull, ack,
 * lease renew, status, recent, query and the admin helpers.
 *
 * Handlers map protocol and storage failures to JSON responses. 2026-08-29
 * split out of server.js.
 */
import {
  PROTOCOL_VERSION as V2_VERSION,
  MAX_BODY_CHARS as V2_MAX_BODY,
  EXECUTION_MODES as V2_MODES,
  TTL_MIN_SECONDS as V2_TTL_MIN,
  TTL_MAX_SECONDS as V2_TTL_MAX,
  DEFAULT_REQUEST_TTL_SECONDS as V2_TTL_DEFAULT,
  PRESENCE_STALE_SECONDS,
  MAX_WAIT_SECONDS,
  RelayMessage,
} from './protocol.js'
import { sendJson, errorBody, parseJsonObject, cryptoRandomHex } from './http-utils.js'
import { MAX_AGENT_CHARS, v2CanSend, v2PublicMessage } from './v2-auth.js'

const FIELD_LIMITS = {
  agent: MAX_AGENT_CHARS, origin: MAX_AGENT_CHARS, target: MAX_AGENT_CHARS,
  kind: 32, execution_mode: 32, status: 32, outcome: 32,
  root_id: 64, match_root_id: 64, message_id: 128, parent_id: 128, lease_token: 128,
  body: V2_MAX_BODY, context: V2_MAX_BODY, session_ref: 300, topic: 200, idempotency_key: 120, error: 300,
}

function validTextField(res, field, value) {
  if (typeof value !== 'string') {
    sendJson(res, 400, errorBody('bad_request', `${field} must be a string`))
    return false
  }
  const max = FIELD_LIMITS[field]
  if (value.length <= max) return true
  let offset = 0
  for (let count = 0; count < max && offset < value.length; count++) {
    offset += value.codePointAt(offset) > 0xffff ? 2 : 1
  }
  if (offset === value.length) return true
  sendJson(res, 413, errorBody('field_too_long', `${field} exceeds ${max} code points`))
  return false
}

function readRequest(rawBody, res, { agent, fields = [] }) {
  const parsed = parseJsonObject(rawBody)
  if (!parsed) {
    sendJson(res, 400, errorBody('bad_request', 'body must be a JSON object'))
    return null
  }
  if (agent !== undefined && parsed.agent !== undefined) {
    if (!validTextField(res, 'agent', parsed.agent)) return null
    if (parsed.agent.trim().toLowerCase() !== agent) {
      sendJson(res, 403, errorBody('forbidden', 'agent does not match authenticated identity'))
      return null
    }
  }
  for (const field of fields) {
    if (parsed[field] != null && !validTextField(res, field, parsed[field])) return null
  }
  return parsed
}

function sendStoreError(res, error) {
  if (error?.code === 'forbidden') {
    sendJson(res, 403, errorBody('forbidden', 'message is not assigned to this agent'))
    return
  }
  if (error?.code === 'lease_mismatch' || (!error?.code && error?.message === 'lease is no longer active')) {
    sendJson(res, 409, errorBody('lease_mismatch', 'lease is no longer active'))
    return
  }
  if (error?.code === 'bad_request') {
    sendJson(res, 400, errorBody('bad_request', 'request could not be accepted'))
    return
  }
  console.error(`[relay-broker] store operation failed${error?.code ? ` (${error.code})` : ''}`)
  sendJson(res, 503, errorBody('busy', 'internal broker error'))
}

function notifyFailedSendersSafely(notifyFailedSenders) {
  if (typeof notifyFailedSenders !== 'function') return
  try {
    notifyFailedSenders()
  } catch {
    console.error('[relay-broker] failed to scan undelivered message notices')
  }
}

/**
 * @param {object} deps
 * @param {(agent: string, opts: object) => boolean} [deps.wakeAgent] - wake a
 *   held long-poll or start the target worker (see broker/src/server.js).
 * @param {(agent: string, opts: object) => Promise<object[]>} [deps.waitFor] -
 *   hold a pull request until a message arrives or `waitSeconds` elapses.
 */
export async function handleV2Routes({ config, storeV2, agent, req, res, path, rawBody, notifyFailedSenders, wakeAgent, waitFor }) {
  if (req.method === 'POST' && path === '/v1/messages') {
    const parsed = readRequest(rawBody, res, {
      fields: ['origin', 'target', 'kind', 'body', 'session_ref', 'idempotency_key', 'parent_id',
        'root_id', 'execution_mode', 'topic', 'context'],
    })
    if (!parsed) return
    const origin = (parsed.origin ?? '').trim().toLowerCase()
    const target = (parsed.target ?? '').trim().toLowerCase()
    const kind = (parsed.kind ?? '').trim().toLowerCase()
    const body = (parsed.body ?? '').trim()
    const sessionRef = parsed.session_ref ?? ''
    const idempotencyKey = (parsed.idempotency_key ?? '').trim()
    const parentId = parsed.parent_id ? parsed.parent_id.trim() : null
    const executionMode = (parsed.execution_mode || 'read').trim().toLowerCase()
    let allowSharedWrite = false
    if (parsed.allow_shared_write !== undefined) {
      if (typeof parsed.allow_shared_write !== 'boolean') {
        sendJson(res, 400, errorBody('bad_request', 'allow_shared_write must be a boolean'))
        return
      }
      allowSharedWrite = parsed.allow_shared_write
    }
    if (origin !== agent) {
      sendJson(res, 403, errorBody('forbidden', 'origin does not match authenticated agent'))
      return
    }
    if (kind !== 'request' && kind !== 'reply') {
      sendJson(res, 400, errorBody('bad_request', 'invalid message kind'))
      return
    }
    if (!body || !idempotencyKey) {
      sendJson(res, 400, errorBody('bad_request', 'message body or idempotency key is invalid'))
      return
    }
    const now = Date.now() / 1000
    const requestedTtl = Math.floor(Number(parsed.ttl_seconds) || V2_TTL_DEFAULT)
    const ttl = Math.max(V2_TTL_MIN, Math.min(requestedTtl, V2_TTL_MAX))
    const topic = parsed.topic ?? ''
    let rootId = parsed.root_id || null
    let sessionRefFinal = sessionRef
    let executionModeFinal = executionMode
    let topicFinal = topic
    if (kind === 'request') {
      if (!V2_MODES.includes(executionMode)) {
        sendJson(res, 400, errorBody('bad_request', 'execution_mode must be read, continue, or write'))
        return
      }
      if (!v2CanSend(config, origin, target, executionMode)) {
        sendJson(res, 403, errorBody('forbidden', `target is not allowed for ${executionMode} mode`))
        return
      }
      rootId = rootId ?? cryptoRandomHex()
    } else {
      if (!parentId) {
        sendJson(res, 400, errorBody('bad_request', 'reply requires parent_id'))
        return
      }
      const parent = storeV2.get(parentId)
      if (!parent) {
        sendJson(res, 404, errorBody('no_such_message', 'parent relay message was not found'))
        return
      }
      if (parent.target !== origin || parent.origin !== target) {
        sendJson(res, 403, errorBody('forbidden', 'reply is not authorized for this message'))
        return
      }
      rootId = parent.root_id
      sessionRefFinal = parent.session_ref
      executionModeFinal = parent.execution_mode
      topicFinal = parent.topic
      allowSharedWrite = false // replies never carry write privileges
    }
    const message = new RelayMessage({
      message_id: cryptoRandomHex(),
      root_id: rootId,
      parent_id: parentId,
      origin,
      target,
      kind,
      body,
      session_ref: sessionRefFinal,
      created_at: now,
      expires_at: now + ttl,
      execution_mode: executionModeFinal,
      context: parsed.context ?? '',
      topic: topicFinal,
      allow_shared_write: kind === 'request' ? allowSharedWrite : false,
    })
    const { message_id, created, root_id: storedRootId } = storeV2.create(message, idempotencyKey)
    const acceptedRootId = storedRootId ?? (created ? message.root_id : storeV2.get(message_id)?.root_id)
    if (acceptedRootId == null) {
      sendJson(res, 503, errorBody('busy', 'original message unavailable; retry with the same idempotency key'))
      return
    }
    const willWake = created && typeof wakeAgent === 'function'
      ? wakeAgent(target, { messageId: message_id, rootId: acceptedRootId }) === true
      : false
    // Presence is reported on every accepted send so the caller learns *now*
    // that nobody is listening, instead of discovering it an hour later after
    // the message silently expired. The 2026-09-19 audit showed 4 of 6 circle
    // members had never pulled since the broker restart, so this is the normal
    // case, not the error case. Deliberately additive: the send still succeeds
    // (the message is durably queued) and `message_id` / `created` are unchanged.
    const lastSeenAt = storeV2.lastPullAt?.[target] ?? null
    const targetOnline = lastSeenAt != null && now - lastSeenAt <= PRESENCE_STALE_SECONDS
    sendJson(res, 200, {
      message_id,
      created,
      root_id: acceptedRootId,
      protocol_version: V2_VERSION,
      target_online: targetOnline,
      last_seen_at: lastSeenAt,
      // `will_wake` tells the caller the broker has just started the recipient,
      // so waiting for an answer is worthwhile even though it is not polling.
      will_wake: willWake,
      ...(targetOnline || !created ? {} : {
        hint: willWake
          ? `目标 ${target} 未在线，已按需唤醒其工作进程，回答会自动送达`
          : `目标 ${target} 自 ${lastSeenAt ? new Date(lastSeenAt * 1000).toISOString() : '未连接过'} 未取件，消息已留存 ${Math.round(ttl / 3600)} 小时等待投递；无人处理时发起方会收到未送达通知`,
      }),
    })
    return
  }

  if (req.method === 'POST' && path === '/v1/pull') {
    const parsed = readRequest(rawBody, res, { agent, fields: ['match_root_id'] })
    if (!parsed) return
    let limit = 8
    if (parsed.limit !== undefined) {
      const rawLimit = Number(parsed.limit)
      if (!Number.isFinite(rawLimit)) {
        sendJson(res, 400, errorBody('bad_request', 'limit must be an integer'))
        return
      }
      limit = Math.max(1, Math.min(Math.floor(rawLimit), 8))
    }
    let leaseSeconds
    if (parsed.lease_seconds !== undefined) {
      const raw = Number(parsed.lease_seconds)
      if (!Number.isFinite(raw)) {
        sendJson(res, 400, errorBody('bad_request', 'lease_seconds must be an integer'))
        return
      }
      leaseSeconds = Math.max(15, Math.min(Math.floor(raw), 3600))
    }
    // Optional long-poll: hold the request until a message lands or `wait_seconds`
    // elapses, so delivery latency stops being tied to the client's poll period.
    let waitSeconds = 0
    if (parsed.wait_seconds !== undefined) {
      const raw = Number(parsed.wait_seconds)
      if (!Number.isFinite(raw) || raw < 0) {
        sendJson(res, 400, errorBody('bad_request', 'wait_seconds must be a non-negative number'))
        return
      }
      waitSeconds = Math.min(raw, MAX_WAIT_SECONDS)
    }
    // Optional targeted claim: only messages belonging to one conversation.
    const matchRootId = (parsed.match_root_id ?? '').trim()
    const claim = { limit, leaseSeconds, matchRootId }
    if (config.notifyFailedToSender !== false) notifyFailedSendersSafely(notifyFailedSenders)
    let messages = storeV2.pull(agent, Date.now() / 1000, claim)
    if (!messages.length && waitSeconds > 0 && typeof waitFor === 'function') {
      messages = await waitFor(agent, { ...claim, waitSeconds, res })
    }
    if (res.writableEnded || res.destroyed) return
    sendJson(res, 200, { messages: messages.map(v2PublicMessage) })
    return
  }

  if (req.method === 'POST' && path === '/v1/ack') {
    const parsed = readRequest(rawBody, res, { agent, fields: ['message_id', 'outcome', 'error'] })
    if (!parsed) return
    const messageId = (parsed.message_id ?? '').trim()
    const outcome = (parsed.outcome ?? '').trim().toLowerCase()
    const error = parsed.error ?? ''
    const { lease_token: leaseToken = '' } = parsed
    const requireLeaseToken = config.requireLeaseToken === true
    if (!messageId) {
      sendJson(res, 400, errorBody('bad_request', 'message_id is required'))
      return
    }
    if (typeof leaseToken !== 'string' || (requireLeaseToken && !leaseToken.trim())) {
      sendJson(res, 409, errorBody('lease_mismatch', 'a valid lease_token is required'))
      return
    }
    if (!validTextField(res, 'lease_token', leaseToken)) return
    try {
      storeV2.ack(messageId, agent, outcome, error, Date.now() / 1000, leaseToken, requireLeaseToken)
    } catch (err) {
      sendStoreError(res, err)
      return
    }
    if (outcome === 'retry') notifyFailedSendersSafely(notifyFailedSenders) // a retry may have just exhausted the attempts
    sendJson(res, 200, { ok: true })
    return
  }

  if (req.method === 'POST' && path === '/v1/lease/renew') {
    const parsed = readRequest(rawBody, res, { agent, fields: ['message_id', 'lease_token'] })
    if (!parsed) return
    const messageId = (parsed.message_id ?? '').trim()
    const leaseToken = (parsed.lease_token ?? '').trim()
    if (!messageId || !leaseToken) {
      sendJson(res, 400, errorBody('bad_request', 'message_id and lease_token are required'))
      return
    }
    try {
      const leaseUntil = storeV2.renewLease(messageId, agent, leaseToken, Date.now() / 1000, parsed.lease_seconds)
      sendJson(res, 200, { ok: true, lease_until: leaseUntil })
    } catch (err) {
      sendStoreError(res, err)
    }
    return
  }

  if (req.method === 'POST' && path === '/v1/status') {
    const parsed = readRequest(rawBody, res, { agent })
    if (!parsed) return
    if (!Array.isArray(parsed.message_ids)) {
      sendJson(res, 400, errorBody('bad_request', 'message_ids array is required'))
      return
    }
    const ids = parsed.message_ids.map(String).filter(Boolean).slice(0, 100)
    for (const id of ids) {
      if (!validTextField(res, 'message_id', id)) return
    }
    sendJson(res, 200, { messages: storeV2.statusFor(agent, ids) })
    return
  }

  if (req.method === 'POST' && path === '/v1/recent') {
    const parsed = readRequest(rawBody, res, { agent })
    if (!parsed) return
    const limit = Number.isFinite(Number(parsed.limit))
      ? Math.max(1, Math.min(Math.floor(Number(parsed.limit)) || 20, 50))
      : 20
    sendJson(res, 200, { messages: storeV2.recentFor(agent, Date.now() / 1000, limit) })
    return
  }

  if (req.method === 'POST' && path === '/v1/messages/query') {
    const parsed = readRequest(rawBody, res, {
      agent, fields: ['message_id', 'root_id', 'origin', 'target', 'kind', 'status', 'topic'],
    })
    if (!parsed) return
    let since
    if (parsed.since !== undefined) {
      since = Number(parsed.since)
      if (!Number.isFinite(since)) {
        sendJson(res, 400, errorBody('bad_request', 'since must be a number'))
        return
      }
    }
    const messages = storeV2.queryMessages(agent, {
      limit: parsed.limit,
      message_id: parsed.message_id,
      root_id: parsed.root_id,
      origin: parsed.origin,
      target: parsed.target,
      kind: parsed.kind,
      status: parsed.status,
      topic: parsed.topic,
      since,
    })
    sendJson(res, 200, { agent, messages })
    return
  }

  if (req.method === 'POST' && path === '/v1/admin/status') {
    const parsed = readRequest(rawBody, res, { agent })
    if (!parsed) return
    const limit = Number.isFinite(Number(parsed.limit))
      ? Math.max(1, Math.min(Math.floor(Number(parsed.limit)), 100))
      : 50
    const messages = storeV2.stuckFor(agent, Date.now() / 1000, limit)
    sendJson(res, 200, { agent, messages })
    return
  }

  // Admin helpers mirror the self-use broker's authorization: operators
  // listed in `security.admin_agents` may act on anything, everyone else
  // only on their own side of an unfinished request.
  if (req.method === 'POST' && path === '/v1/admin/requeue') {
    const parsed = readRequest(rawBody, res, { fields: ['message_id'] })
    if (!parsed) return
    const messageId = (parsed.message_id ?? '').trim()
    if (!messageId) {
      sendJson(res, 400, errorBody('bad_request', 'message_id is required'))
      return
    }
    const existing = storeV2.get(messageId)
    if (!existing) {
      sendJson(res, 404, errorBody('no_such_message', 'message was not found'))
      return
    }
    const isAdmin = config.adminAgents?.has(agent) === true
    if (!isAdmin && (existing.target !== agent || existing.kind !== 'request' || existing.status === 'completed')) {
      sendJson(res, 403, errorBody('forbidden', 'only the receiving agent may requeue an unfinished request'))
      return
    }
    if (!storeV2.requeue(messageId, Date.now() / 1000)) {
      sendJson(res, 404, errorBody('no_such_message', 'message is not in a requeue-able state'))
      return
    }
    console.warn(`[relay-broker] admin requeue ${messageId} by ${agent}`) // ids only, never content
    if (typeof wakeAgent === 'function') wakeAgent(existing.target, { messageId, rootId: existing.root_id }) // a requeued message must not wait for the next poll period
    sendJson(res, 200, { ok: true, message_id: messageId })
    return
  }

  if (req.method === 'POST' && path === '/v1/admin/cancel') {
    const parsed = readRequest(rawBody, res, { fields: ['message_id'] })
    if (!parsed) return
    const messageId = (parsed.message_id ?? '').trim()
    if (!messageId) {
      sendJson(res, 400, errorBody('bad_request', 'message_id is required'))
      return
    }
    const existing = storeV2.get(messageId)
    if (!existing) {
      sendJson(res, 404, errorBody('no_such_message', 'message was not found'))
      return
    }
    const isAdmin = config.adminAgents?.has(agent) === true
    if (!isAdmin && (existing.origin !== agent || existing.kind !== 'request')) {
      sendJson(res, 403, errorBody('forbidden', 'only the requesting agent may cancel its request'))
      return
    }
    if (!storeV2.cancel(messageId, Date.now() / 1000)) {
      sendJson(res, 404, errorBody('no_such_message', 'message is not in a cancellable state'))
      return
    }
    console.warn(`[relay-broker] admin cancel ${messageId} by ${agent}`) // ids only, never content
    sendJson(res, 200, { ok: true, message_id: messageId })
    return
  }

  sendJson(res, 404, errorBody('not_found', `no v2 route ${req.method} ${path}`))
}
