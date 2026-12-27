import { PRESENCE_STALE_SECONDS } from './protocol.js'

const MAX_LIST = 20
const MAX_ERROR = 240

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function count(value) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0
}

function nullableCount(value) {
  if (value == null || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : null
}

function timestamp(value) {
  const date = typeof value === 'number' ? new Date(value * 1000) : new Date(String(value || ''))
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

export function sanitizeRelayError(value, maxLength = MAX_ERROR) {
  const source = text(value)
  if (!source) return null
  return source
    .replace(/(authorization|proxy-authorization)\s*:\s*[^\r\n]+/ig, '$1: [redacted]')
    .replace(/(cookie|set-cookie)\s*:\s*[^\r\n]+/ig, '$1: [redacted]')
    .replace(/\bbearer\s+[a-z0-9._~+/=-]+/ig, 'Bearer [redacted]')
    .replace(/\b[a-f0-9]{64}\b/ig, '[redacted-signature]')
    .replace(/(secret|token|signature|password|passwd|api[_-]?key|lease[_-]?token|session[_-]?ref)\s*[:=]\s*[^\s,;]+/ig, '$1=[redacted]')
    .slice(0, Math.max(1, Math.floor(Number(maxLength) || MAX_ERROR)))
}

function mapQueue(queue) {
  return {
    queued: count(queue?.queued),
    leased: count(queue?.leased),
    failed: count(queue?.failed),
    expired: count(queue?.expired),
  }
}

export function mapRelayHealthPeers(health, now = new Date()) {
  const agents = Array.isArray(health?.agents) ? health.agents : []
  const seconds = now.getTime() / 1000
  return agents.map(text).filter(Boolean).sort().map((agent) => {
    const presence = health.presence?.[agent]
    const lastPull = presence?.last_pull_at ?? health.last_pull_at?.[agent]
    const age = nullableCount(presence?.age_seconds)
      ?? (Number.isFinite(lastPull) ? Math.max(0, seconds - lastPull) : null)
    const queue = health.queues?.[agent]
    return {
      agent,
      online: typeof presence?.online === 'boolean' ? presence.online : age != null && age <= PRESENCE_STALE_SECONDS,
      last_seen_seconds: age == null ? null : Math.round(age),
      ...mapQueue(queue),
      completed: count(queue?.completed),
    }
  })
}

export function mapRelayPeer(peer) {
  return {
    agent: text(peer?.agent),
    online: peer?.online === true,
    lastSeenSeconds: nullableCount(peer?.last_seen_seconds ?? peer?.lastSeenSeconds),
    ...mapQueue(peer),
  }
}

export function mapRelayMessage(message, localAgent) {
  const origin = text(message?.origin ?? message?.from)
  const target = text(message?.target ?? message?.to)
  const outgoing = origin === text(localAgent)
  return {
    direction: outgoing ? 'out' : 'in',
    peer: outgoing ? target : origin,
    kind: text(message?.kind ?? message?.type) || 'message',
    status: text(message?.status) || 'unknown',
    timestamp: timestamp(message?.created_at ?? message?.ts),
  }
}

export function buildRelayStatusSnapshot({ cfg, health, peers, messages, protocolVersion, lastError, connected, now = new Date() } = {}) {
  const configured = Boolean(cfg && text(cfg.endpoint) && text(cfg.agent))
  const isConnected = configured && (connected ?? health?.ok) === true
  const refreshed = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date()
  const members = Array.isArray(peers) ? peers : mapRelayHealthPeers(health, refreshed)
  return {
    ok: isConnected,
    broker: { connected: isConnected, protocolVersion: nullableCount(protocolVersion ?? health?.protocol_version) },
    agent: configured ? text(cfg.agent) : null,
    refreshedAt: refreshed.toISOString(),
    peers: members.map(mapRelayPeer).filter((peer) => peer.agent).slice(0, MAX_LIST),
    recentMessages: Array.isArray(messages) ? messages.map((message) => mapRelayMessage(message, cfg?.agent)).filter((message) => message.peer).slice(0, MAX_LIST) : [],
    lastError: sanitizeRelayError(lastError),
  }
}
