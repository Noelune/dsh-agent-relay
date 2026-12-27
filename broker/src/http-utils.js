/**
 * Small HTTP and request-resource helpers shared by the broker routes
 * (2026-08-29 split out of server.js). Route and authentication policy lives
 * elsewhere.
 */
import { randomBytes } from 'node:crypto'

export const MAX_BODY_BYTES = 1024 * 1024
// Keep upload protection independent from the long-poll wait deadline.
export const DEFAULT_BODY_TIMEOUT_MS = 30 * 1000

/** 32-hex-char id (matches the self-use broker's uuid.uuid4().hex). */
export function cryptoRandomHex(bytes = 16) {
  return randomBytes(bytes).toString('hex')
}

export function sendJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(payload)
}

export function errorBody(code, message) {
  return { error: { code, message } }
}

export function parseJson(raw) {
  try { return JSON.parse(raw) } catch { return null }
}

export function parseJsonObject(raw) {
  const parsed = parseJson(raw)
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
}


function bodyError(code, message, status) {
  return Object.assign(new Error(message), { code, status })
}

export function readBody(req, { timeoutMs = DEFAULT_BODY_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    let size = 0
    let settled = false
    let timer = null
    const chunks = []
    const remove = (event, listener) => req.removeListener?.(event, listener)
    const stopReading = () => {
      try { req.pause?.() } catch {}
    }
    const cleanup = () => {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      remove('data', onData)
      remove('end', onEnd)
      remove('error', onError)
      remove('aborted', onAborted)
      remove('close', onClose)
    }
    const fail = (error, stop = true) => {
      if (settled) return
      settled = true
      cleanup()
      if (stop) stopReading()
      reject(error)
    }
    const finish = () => {
      if (settled) return
      settled = true
      cleanup()
      resolve(Buffer.concat(chunks).toString('utf8'))
    }
    const onData = (chunk) => {
      if (settled) return
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += buffer.length
      if (size > MAX_BODY_BYTES) {
        fail(bodyError('payload_too_large', 'request body exceeds 1 MiB', 413))
        return
      }
      chunks.push(buffer)
    }
    const onEnd = () => finish()
    const onError = (error) => fail(error)
    const onAborted = () => fail(bodyError('body_aborted', 'request body was aborted'))
    const onClose = () => {
      if (!settled) fail(bodyError('body_closed', 'request body closed before completion'))
    }

    req.on('error', onError)
    const declaredLength = Number(req.headers?.['content-length'])
    if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
      fail(bodyError('payload_too_large', 'request body exceeds 1 MiB', 413))
      return
    }

    req.on('data', onData)
    req.on('end', onEnd)
    req.on('aborted', onAborted)
    req.on('close', onClose)
    const normalizedTimeout = Number(timeoutMs)
    const effectiveTimeout = Number.isFinite(normalizedTimeout)
      ? Math.max(0, normalizedTimeout)
      : DEFAULT_BODY_TIMEOUT_MS
    timer = setTimeout(() => {
      fail(bodyError('body_timeout', 'request body read timed out', 408))
    }, effectiveTimeout)
  })
}
