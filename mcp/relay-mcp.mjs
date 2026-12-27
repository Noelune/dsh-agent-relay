#!/usr/bin/env node
/**
 * relay-mcp — the Model Context Protocol front door to the agent relay.
 *
 * The host runs this adapter for the session. It pulls on demand; no separate
 * inbox poller is needed. Manual claims are local to this server instance.
 *
 * Transport: stdio JSON-RPC 2.0, newline-delimited (per the MCP stdio
 * transport). Zero dependencies beyond the repo's own client.
 *
 * Tools (seven, all of them a single call away):
 *   relay_ask     — hand off and wait for the answer (the synchronous shape)
 *   relay_send    — hand off without waiting
 *   relay_inbox   — claim messages; acknowledge after writing unless mark_done=false
 *   relay_reply   — answer a request, then confirm its staged parent if present
 *   relay_status  — get a snapshot or check delivery and local acknowledgements by id
 *   relay_ack     — confirm a message staged with mark_done=false
 *   relay_agents  — who is in the circle, who is awake right now
 *
 * --config replaces ~/.dsh/agent-relay.json and ~/.dsh-relay.json. Environment
 * and flags override client JSON. Example: {"agent":"x1","ask_timeout":90}
 * Ask wait time (seconds): timeout_seconds > --ask-timeout >
 * AGENT_RELAY_ASK_TIMEOUT > ask_timeout > 240. Shared environment options include:
 *   AGENT_RELAY_AGENT / AGENT_RELAY_SECRET / AGENT_RELAY_BROKER_URL
 *   AGENT_RELAY_CONFIG / AGENT_RELAY_ENV_FILE
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { RelayClientV2 } from '../lib/client-v2.js'
import { resolveSecret } from '../lib/credentials.mjs'
import { loadRelayConfig, relaySettings } from '../lib/relay-config.mjs'
import { normalizeMessage, buildInboundPrompt } from '../lib/relay-plugin-core.js'
import { buildRelayStatusSnapshot, sanitizeRelayError } from '../lib/status-panel.js'

const PROTOCOL_LATEST = '2025-06-18'
const SERVER_INFO = { name: 'agent-relay', version: readVersion() }
const DEFAULT_ASK_SECONDS = 240

function readVersion() {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version || '0.0.0'
  } catch {
    return '0.0.0'
  }
}

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i]
    if (!key.startsWith('--')) continue
    const name = key.slice(2)
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) out[name] = true
    else {
      out[name] = next
      i++
    }
  }
  return out
}

const str = (v) => (typeof v === 'string' ? v : undefined)
const normalizeAskSeconds = (value) => {
  const seconds = Number(value)
  return Number.isFinite(seconds) ? Math.max(1, seconds) : DEFAULT_ASK_SECONDS
}

/** Identity + credentials come from the shared resolver; only MCP adds a default. */
export function resolveSettings(flags = {}, env = process.env, file) {
  const sourceFile = file ?? loadRelayConfig({ flags, env }).file
  return {
    ...relaySettings({ flags, env, file: sourceFile }),
    defaultAskSeconds: normalizeAskSeconds(str(flags['ask-timeout']) ?? env.AGENT_RELAY_ASK_TIMEOUT ?? sourceFile.ask_timeout ?? DEFAULT_ASK_SECONDS),
  }
}

const text = (value) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] })
const toolError = (message) => ({ isError: true, content: [{ type: 'text', text: message }] })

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

/** Tool names, descriptions and argument schemas advertised by tools/list. */
export const TOOLS = [
  {
    name: 'relay_ask',
    description: '委派任务并等待回答。对方离线且未触发唤醒时默认立即返回 peer_offline；传 wait_offline=true 可继续等待。收到回答但确认失败时仍返回回答，无需重新委派。',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: '接收方 agent 名（用 relay_agents 查在线成员）' },
        request: { type: 'string', description: '自包含的请求：对方看不到你当前的对话，请写足背景与你要的产出格式' },
        context: { type: 'string', description: '可选：项目路径、约束、相关记忆摘录' },
        mode: { type: 'string', enum: ['read', 'continue', 'write'], description: 'read=只读审查（默认）；write=允许对方在隔离工作区改动' },
        timeout_seconds: { type: 'integer', description: '本次等待秒数，覆盖服务端配置（未配置时为 240 秒）；超时后可用 relay_status 查投递状态' },
        wait_offline: { type: 'boolean', description: '对方暂时不在线时继续等待（默认 false）' },
        idempotency_key: { type: 'string', description: '可选：同一逻辑任务重试时复用；不传则每次独立发送' },
      },
      required: ['target', 'request'],
    },
  },
  {
    name: 'relay_send',
    description: '异步投递：交出去就返回，不等回答。适合不阻塞当前任务的委托，之后用 relay_status 查。',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string' },
        request: { type: 'string' },
        context: { type: 'string' },
        mode: { type: 'string', enum: ['read', 'continue', 'write'] },
        idempotency_key: { type: 'string', description: '可选：同一逻辑任务重试时复用；不传则每次独立发送' },
      },
      required: ['target', 'request'],
    },
  },
  {
    name: 'relay_inbox',
    description: '领取收件箱消息。完整写出结果后默认自动确认；传 mark_done=false 则在本次会话暂存租约，交由 relay_ack 或 relay_reply 确认。',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', description: '最多取几条（1-8，默认 4）' },
        wait_seconds: { type: 'integer', description: '无消息时的长轮询秒数（默认 0，立即返回；上限 120）' },
        mark_done: { type: 'boolean', description: '成功写出后自动确认（默认 true）；false 则暂存，租约过期后需重新领取' },
      },
    },
  },
  {
    name: 'relay_reply',
    description: '用 relay_inbox 返回的 message_id 作为 parent_id 回复请求。发送成功后尝试确认本会话暂存的父消息；确认失败可用 relay_ack 重试。',
    inputSchema: {
      type: 'object',
      properties: {
        parent_id: { type: 'string', description: '要回答的那条请求的 message_id' },
        answer: { type: 'string', description: '回答正文（对方看不到你的会话，结论和必要依据要写全）' },
      },
      required: ['parent_id', 'answer'],
    },
  },
  {
    name: 'relay_ack',
    description: '确认 relay_inbox 传 mark_done=false 暂存的消息；每条消息只结算一次，租约过期后需重新领取。',
    inputSchema: {
      type: 'object',
      properties: {
        message_id: { type: 'string', description: 'relay_inbox 返回的 message_id' },
      },
      required: ['message_id'],
    },
  },
  {
    name: 'relay_status',
    description: '省略 message_ids 或传空列表时返回实时状态快照；指定消息时查询投递状态及本会话的确认结果。',
    inputSchema: {
      type: 'object',
      properties: {
        message_ids: { type: 'array', items: { type: 'string' }, description: '要查询的消息 ID，最多取前 50 个非空值；可用 relay_inbox 的 ID 查看自动确认失败原因' },
      },
    },
  },
  {
    name: 'relay_agents',
    description: '列出协作圈成员、谁此刻在线（最近取过件）、各自队列积压，用来决定找谁。',
    inputSchema: { type: 'object', properties: {} },
  },
]

/**
 * Direct callers receive manual claims on return. The stdio adapter defers
 * staging until its write succeeds. Automatic confirmations always wait for
 * `settleDelivery(result)`; never call it after a failed write.
 * @param {RelayClientV2} client
 * @param {object} settings
 * @param {object} [options]
 * @param {boolean} [options.deferStagingUntilWrite=false]
 */
export function makeToolHandler(client, settings, { deferStagingUntilWrite = false } = {}) {
  const sessionRef = settings.agent
  const pendingDeliveries = new WeakMap()
  const pendingLeases = new Map()
  const ackResults = new Map()
  let statusInFlight = null

  async function statusSnapshot(limit = 15) {
    if (statusInFlight) return statusInFlight
    const work = (async () => {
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
        cfg: { endpoint: settings.endpoint || 'relay', agent: settings.agent },
        peers,
        messages,
        protocolVersion: health.protocol_version ?? null,
        lastError: errors[0],
        connected: health.ok === true,
        now,
      })
      return {
        ...unifiedStatus(mapped),
        broker: {
          name: typeof health.broker === 'string' ? health.broker : null,
          version: typeof health.version === 'string' ? health.version : null,
          protocolVersion: health.protocol_version ?? null,
        },
      }
    })()
    statusInFlight = work
    try {
      return await work
    } finally {
      if (statusInFlight === work) statusInFlight = null
    }
  }

  function clearPendingLease(messageId) {
    const entry = pendingLeases.get(messageId)
    if (entry?.timer) clearTimeout(entry.timer)
    pendingLeases.delete(messageId)
  }

  function prunePendingLeases() {
    const now = Date.now()
    for (const [messageId, entry] of pendingLeases) {
      if (entry.leaseUntil != null && entry.leaseUntil * 1000 <= now) clearPendingLease(messageId)
    }
  }

  function stagePendingLease(message) {
    clearPendingLease(message.message_id)
    const entry = {
      leaseToken: message.lease_token,
      leaseUntil: Number.isFinite(message.lease_until) && message.lease_until > 0 ? message.lease_until : null,
      state: 'pending',
    }
    pendingLeases.set(message.message_id, entry)
    if (entry.leaseUntil != null) {
      entry.timer = setTimeout(() => {
        const current = pendingLeases.get(message.message_id)
        if (current === entry) pendingLeases.delete(message.message_id)
      }, Math.max(0, entry.leaseUntil * 1000 - Date.now()))
      entry.timer.unref?.()
    }
  }

  function describeAckError(error) {
    const status = Number.isInteger(error?.status) ? error.status : null
    return {
      category: error?.category || (status === null ? 'transport' : 'http'),
      ...(status === null ? {} : { status }),
      message: sanitizeRelayError(error?.message || error) || 'ack failed',
    }
  }

  async function settleDelivery(result) {
    const delivery = pendingDeliveries.get(result)
    if (!delivery) return
    pendingDeliveries.delete(result)
    for (const message of delivery.staged) stagePendingLease(message)
    for (const plan of delivery.plans) {
      try {
        await client.ack(plan.messageId, 'completed', undefined, plan.leaseToken)
        ackResults.set(plan.messageId, { settled: true, status: 'completed' })
      } catch (error) {
        ackResults.set(plan.messageId, { settled: false, status: 'ack_failed', error: describeAckError(error) })
      }
    }
  }

  async function settlePendingLease(messageId) {
    prunePendingLeases()
    const previous = ackResults.get(messageId)
    const entry = pendingLeases.get(messageId)
    if (!entry) {
      return previous?.status === 'completed'
        ? { ok: true, already: true }
        : { ok: false, missing: true }
    }
    if (entry.state === 'settling') return { ok: false, inProgress: true }
    entry.state = 'settling'
    try {
      await client.ack(messageId, 'completed', undefined, entry.leaseToken)
      clearPendingLease(messageId)
      ackResults.set(messageId, { settled: true, status: 'completed' })
      return { ok: true, already: false }
    } catch (error) {
      entry.state = 'pending'
      const detail = describeAckError(error)
      ackResults.set(messageId, { settled: false, status: 'ack_failed', error: detail })
      return { ok: false, error: detail }
    }
  }

  const callTool = async function callTool(name, args = {}) {
    const target = String(args.target ?? '').trim().toLowerCase()
    switch (name) {
      case 'relay_ask': {
        if (!target || !args.request) return toolError('relay_ask 需要 target 与 request')
        const result = await client.ask({
          target,
          body: String(args.request),
          context: args.context ? String(args.context) : undefined,
          sessionRef,
          executionMode: args.mode ? String(args.mode) : 'read',
          idempotencyKey: args.idempotency_key ? String(args.idempotency_key) : undefined,
          timeoutSeconds: Number(args.timeout_seconds ?? settings.defaultAskSeconds),
          waitOffline: Boolean(args.wait_offline),
        })
        if (!result.ok && result.reason === 'peer_offline') {
          return text([
            `对方当前不在线：${target}（${result.hint ?? '请求已留存'}）`,
            `message_id=${result.message_id}${result.root_id ? ` root_id=${result.root_id}` : ''}，稍后可用 relay_status 查结果，或让对方上线后自动投递。`,
          ].join('\n'))
        }
        if (!result.ok) {
          return text(`等待超时（${result.waited_seconds}s），请求仍在留存中：message_id=${result.message_id}${result.root_id ? ` root_id=${result.root_id}` : ''}，可用 relay_status 继续追。`)
        }
        const identity = result.message_id
          ? `message_id=${result.message_id}${result.root_id ? ` root_id=${result.root_id}` : ''}`
          : ''
        const answer = [`【${target} 的回答 · ${result.waited_seconds}s】`, identity, result.reply].filter(Boolean).join('\n')
        const notice = settlementNotice(result)
        return text(notice ? `${answer}\n${notice}` : answer)
      }
      case 'relay_send': {
        if (!target || !args.request) return toolError('relay_send 需要 target 与 request')
        const sent = await client.sendRequestDetailed({
          target, body: String(args.request), context: args.context ? String(args.context) : undefined,
          sessionRef, idempotencyKey: args.idempotency_key ? String(args.idempotency_key) : undefined,
          executionMode: args.mode ? String(args.mode) : 'read',
        })
        return text([
          `已投递给 ${target}：message_id=${sent.message_id}${sent.root_id ? ` root_id=${sent.root_id}` : ''}`,
          sent.target_online === false ? `注意：对方此刻不在线，消息将留存等待自动投递（${sent.hint ?? ''}）` : '对方在线，稍后可用 relay_status 查结果',
        ].join('\n'))
      }
      case 'relay_inbox': {
        const limit = Math.max(1, Math.min(Number(args.limit ?? 4) || 4, 8))
        const messages = await client.pull({ limit, waitSeconds: Number(args.wait_seconds ?? 0) || 0 })
        if (!messages.length) return text('收件箱为空。')
        const markDone = args.mark_done !== false
        const rendered = []
        const plans = []
        const staged = []
        for (const raw of messages) {
          const msg = normalizeMessage(raw)
          rendered.push(`--- ${msg.origin} → 我 · ${msg.kind} · id=${msg.message_id} · ${msg.execution_mode} ---\n${buildInboundPrompt(msg)}\n（回答请用 relay_reply，parent_id=${msg.message_id}）`)
          if (markDone) plans.push({ messageId: msg.message_id, leaseToken: msg.lease_token })
          else staged.push(msg)
        }
        const result = text(rendered.join('\n\n'))
        pendingDeliveries.set(result, { plans, staged })
        if (!markDone && !deferStagingUntilWrite) await settleDelivery(result)
        return result
      }
      case 'relay_reply': {
        const parentId = String(args.parent_id ?? '').trim()
        const answer = String(args.answer ?? '')
        if (!parentId || !answer) return toolError('relay_reply 需要 parent_id 与 answer')
        try {
          const replyId = await client.replyTo(parentId, answer)
          const settlement = await settlePendingLease(parentId)
          const note = settlement.error
            ? `；父消息确认失败（${settlement.error.category}${settlement.error.status ? `/${settlement.error.status}` : ''}），可重试 relay_ack`
            : settlement.missing ? '' : '；父消息已确认'
          return text(`已回答 ${parentId.slice(0, 8)}…：reply_id=${replyId}（对方在线时会自动收到）${note}`)
        } catch (err) {
          return toolError(`relay_reply 失败：${err?.message ?? err}`)
        }
      }
      case 'relay_ack': {
        const messageId = String(args.message_id ?? '').trim()
        if (!messageId) return toolError('relay_ack 需要 message_id')
        const settlement = await settlePendingLease(messageId)
        if (settlement.ok) {
          return text(settlement.already ? `消息 ${messageId} 已确认，未重复结算。` : `消息 ${messageId} 已确认。`)
        }
        if (settlement.error) return toolError(`relay_ack 失败：${settlement.error.message}`)
        return toolError(`消息 ${messageId} 没有可确认的暂存租约。`)
      }
      case 'relay_status': {
        prunePendingLeases()
        const ids = Array.isArray(args.message_ids) ? args.message_ids.map(String).filter(Boolean).slice(0, 50) : []
        if (!ids.length) {
          return text(await statusSnapshot(15))
        }
        const rows = await client.status(ids)
        return text(rows.map((m) => {
          const local = ackResults.get(String(m.message_id))
          const pending = pendingLeases.has(String(m.message_id))
          const ack = pending
            ? '  ack=pending'
            : local?.status === 'ack_failed'
            ? `  ack=failed(${local.error.category}${local.error.status ? `/${local.error.status}` : ''}): ${local.error.message}`
            : local?.status === 'completed' ? '  ack=completed' : ''
          return `id=${m.message_id}  ${m.origin}→${m.target}  ${m.status}  attempts=${m.attempts}${m.last_error ? `  error=${m.last_error}` : ''}${ack}`
        }).join('\n'))
      }
      case 'relay_agents': {
        const snapshot = await statusSnapshot(15)
        const broker = snapshot.broker
        return text({
          ...snapshot,
          summary: `我是 ${settings.agent}（broker ${broker.name ?? '?'} v${broker.version ?? '?'}，协议 v${broker.protocolVersion ?? '?'}）`,
        })
      }
      default:
        return toolError(`未知工具：${name}`)
    }
  }

  callTool.settleDelivery = settleDelivery
  return callTool
}

/* -- JSON-RPC over stdio -------------------------------------------------- */

function writeLine(output, line) {
  return new Promise((resolvePromise, rejectPromise) => {
    try {
      output.write(line, (error) => error ? rejectPromise(error) : resolvePromise())
    } catch (error) {
      rejectPromise(error)
    }
  })
}

async function reply(output, id, result) {
  await writeLine(output, `${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`)
}

async function replyError(output, id, code, message) {
  await writeLine(output, `${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`)
}

export async function serve({ input = process.stdin, output = process.stdout, settings, client: suppliedClient } = {}) {
  const resolved = { ...(settings ?? resolveSettings(parseArgs(process.argv.slice(2)))) }
  if (!resolved.agent) throw new Error('relay-mcp: missing agent name (--agent / AGENT_RELAY_AGENT)')
  let client = suppliedClient
  if (!client) {
    if (!resolved.secret) resolved.secret = await resolveSecret(resolved)
    if (!resolved.secret) throw new Error(`relay-mcp: no credential for ${resolved.agent} — set AGENT_RELAY_SECRET, or secret_ref + vault_module for a DPAPI-backed entry`)
    client = new RelayClientV2({
      endpoint: resolved.endpoint, agent: resolved.agent, secret: resolved.secret, keyId: resolved.keyId,
      // ask() holds a request for up to its deadline; the socket must outlast it.
      timeoutMs: normalizeAskSeconds(resolved.defaultAskSeconds) * 1000 + 30_000,
    })
  }
  const callTool = makeToolHandler(client, resolved, { deferStagingUntilWrite: true })
  let buffer = ''

  input.setEncoding('utf8')
  for await (const chunk of input) {
    buffer += chunk
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (!line) continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        continue // non-JSON noise on stdin is not ours to answer
      }
      await handle(message)
    }
  }

  async function handle(message) {
    const { id, method, params } = message
    if (method === 'initialize') {
      return reply(output, id, {
        protocolVersion: PROTOCOL_LATEST,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
        instructions: '本机 Agent 协作圈。委派任务优先用 relay_ask（会直接等到回答）；不确定谁在线先查 relay_agents。',
      })
    }
    if (method === 'notifications/initialized' || method?.startsWith('notifications/')) return undefined
    if (method === 'ping') return reply(output, id, {})
    if (method === 'tools/list') return reply(output, id, { tools: TOOLS })
    if (method === 'tools/call') {
      const name = String(params?.name ?? '')
      try {
        const result = await callTool(name, params?.arguments ?? {})
        await reply(output, id, result)
        await callTool.settleDelivery(result)
        return undefined
      } catch (err) {
        return reply(output, id, toolError(`调用 ${name} 失败：${err.message}`))
      }
    }
    if (id !== undefined) return replyError(output, id, -32601, `method not found: ${method}`)
    return undefined
  }
}

// Only start serving when executed directly (`node mcp/relay-mcp.mjs`), so the
// module stays importable from tests and from other entrypoints.
const invokedDirectly = process.argv[1]
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (invokedDirectly) {
  serve().catch((err) => {
    process.stderr.write(`relay-mcp: ${err.message}\n`)
    process.exitCode = 1
  })
}
