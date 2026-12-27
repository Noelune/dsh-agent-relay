/**
 * The one broker liveness probe used by setup, selfcheck, and doctor.
 *
 * The health endpoint is public, but its response must still be treated as
 * untrusted input. Probe failures therefore describe only a safe category and
 * never echo response bodies or fetch error text.
 */
import { PROTOCOL_VERSION } from '../lib/protocol.js'

export const DEFAULT_HEALTH_TIMEOUT_MS = 4000
export const HEALTH_PATH = '/healthz'
export const HEALTH_STORAGE = 'sqlite'

function safeUrl(input) {
  try {
    const url = new URL(String(input))
    if (!['http:', 'https:'].includes(url.protocol)) return '<broker>'
    url.username = ''
    url.password = ''
    url.pathname = HEALTH_PATH
    url.search = ''
    url.hash = ''
    return url.toString().replace(/\/$/, '')
  } catch {
    return '<broker>'
  }
}

function healthUrl(input) {
  const url = new URL(String(input))
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('unsupported broker URL scheme')
  url.pathname = HEALTH_PATH
  url.search = ''
  url.hash = ''
  return url
}

function observedType(value) {
  if (value === undefined) return 'missing'
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

function failure(code, message, details = {}) {
  return { ok: false, code, message, ...details }
}

/**
 * Check a broker's public health endpoint.
 *
 * @param {string} brokerUrl base broker URL, without a required path
 * @param {object} options
 * @param {number} [options.timeoutMs=4000]
 * @param {number} [options.expectedProtocolVersion=3]
 * @param {string} [options.expectedStorage='sqlite']
 * @param {Function} [options.fetchImpl=globalThis.fetch] test-only fetch hook
 * @returns {Promise<{ok: boolean, code: string, message: string, health?: object, status?: number, url: string}>}
 */
export async function checkBroker(brokerUrl, {
  timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS,
  expectedProtocolVersion = PROTOCOL_VERSION,
  expectedStorage = HEALTH_STORAGE,
  fetchImpl = globalThis.fetch,
} = {}) {
  const displayUrl = safeUrl(brokerUrl)
  let endpoint
  try {
    endpoint = healthUrl(brokerUrl)
  } catch {
    return failure('invalid_url', `${displayUrl} broker URL 无效`, { url: displayUrl })
  }
  if (typeof fetchImpl !== 'function') {
    return failure('unavailable', `${displayUrl} 无法使用 fetch`, { url: displayUrl })
  }
  const budget = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Math.max(1, Math.round(Number(timeoutMs)))
    : DEFAULT_HEALTH_TIMEOUT_MS

  let response
  try {
    response = await fetchImpl(endpoint, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(budget),
    })
  } catch (error) {
    const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError'
    return failure(
      timedOut ? 'timeout' : 'unreachable',
      timedOut ? `${displayUrl} 健康检查超时（${budget}ms）` : `${displayUrl} 不可达`,
      { url: displayUrl },
    )
  }

  if (!response || !Number.isInteger(response.status) || response.status < 200 || response.status >= 300) {
    return failure('http', `${displayUrl} 健康检查返回 HTTP ${Number.isInteger(response?.status) ? response.status : 'unknown'}`, {
      url: displayUrl,
      status: response?.status,
    })
  }

  let health
  try {
    health = await response.json()
  } catch {
    return failure('invalid_json', `${displayUrl} 健康检查返回非 JSON`, {
      url: displayUrl,
      status: response.status,
    })
  }
  if (!health || typeof health !== 'object' || Array.isArray(health)) {
    return failure('invalid_payload', `${displayUrl} 健康检查返回无效 JSON`, {
      url: displayUrl,
      status: response.status,
    })
  }
  if (health.protocol_version !== expectedProtocolVersion) {
    const observed = Number.isSafeInteger(health.protocol_version)
      ? health.protocol_version
      : observedType(health.protocol_version)
    return failure(
      'protocol_version',
      `${displayUrl} protocol_version 不匹配（期望 ${expectedProtocolVersion}，实际 ${observed}）`,
      { url: displayUrl, status: response.status },
    )
  }
  if (health.storage !== expectedStorage) {
    return failure(
      'storage',
      `${displayUrl} storage 不匹配（期望 ${expectedStorage}，实际 ${observedType(health.storage)}）`,
      { url: displayUrl, status: response.status },
    )
  }
  return {
    ok: true,
    code: 'ok',
    message: `${displayUrl} is healthy (protocol v${expectedProtocolVersion}, storage=${expectedStorage})`,
    url: displayUrl,
    status: response.status,
    health,
  }
}

export function formatBrokerProbe(probe) {
  return probe?.message ?? '<broker> health check failed'
}
