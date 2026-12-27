/**
 * Inbound message dispatch: request → local relay turn → reply to peer;
 * reply → steer the originating session. Deduplicates redelivery while a
 * turn is in flight and replays completed receipts.
 *
 * Extracted from lib/index.js (2026-08-29 stabilization split). Accessors are
 * used for client/receipts/routes because they are created asynchronously
 * after the plugin mounts.
 */
import { normalizeMessage, MAX_BODY_CHARS, relayMessageSource } from './relay-plugin-core.js'
import { ackDelivery } from './inbox-worker.js'

export function createMessageHandlers({ ctx, diag, getClient, getReceipts, getRoutes, sessionManager }) {
  const inFlight = new Map()
  const { runRelayTurn } = sessionManager

  async function handleRequest(msg, lease) {
    const client = getClient()
    const messageId = msg.message_id
    if (!client) return
    const active = inFlight.get(messageId)
    if (active) {
      if (msg.lease_token && active.leaseToken !== msg.lease_token) {
        active.superseded = true
        active.lease?.stop()
        diag('request ' + messageId + ' lease superseded during processing')
        await ackDelivery(client, msg, 'retry', { diag, lease, error: 'request already in flight' })
      }
      return
    }
    const delivery = { leaseToken: msg.lease_token, lease, superseded: false }
    inFlight.set(messageId, delivery)
    try {
      const receipts = getReceipts()
      const receipt = receipts?.get(messageId)
      let replyText
      if (receipt?.status === 'completed' && receipt.response_text) {
        diag('replay reply from receipt for ' + messageId)
        replyText = receipt.response_text
      } else {
        replyText = await runRelayTurn(msg, lease)
        if (delivery.superseded || (lease && !(await lease.ready()))) return
        receipts?.set(messageId, { id: messageId, status: 'completed', response_text: replyText.slice(0, MAX_BODY_CHARS) })
      }
      if (lease && !lease.active()) return
      await client.sendReply(msg, replyText, `reply:${messageId}`)
      if (delivery.superseded) return
      if (await ackDelivery(client, msg, 'completed', { diag, lease })) diag('request ' + messageId + ' completed')
    } catch (error) {
      if (!delivery.superseded) await ackDelivery(client, msg, 'retry', { diag, error, lease })
    } finally {
      inFlight.delete(messageId)
    }
  }

  async function handleReply(msg, lease) {
    const client = getClient()
    if (!client) return
    const retry = (error) => ackDelivery(client, msg, 'retry', { diag: lease?.reportError ?? diag, error, lease })
    const route = msg.parent_id && getRoutes()?.get(msg.parent_id)
    if (!route) return retry('reply route missing')

    let agent
    try {
      agent = ctx.agents.get(String(route.session_id || ''))
      if (!agent) return retry('reply session unavailable')
      if (lease && !lease.active()) return
      await agent.steer({
        id: `relay-reply-${Date.now()}`,
        role: 'user',
        content: [{ type: 'text', text: `[来自 ${msg.origin} 的 agent-relay 回复]\n\n${msg.body}` }],
        source: relayMessageSource(),
      })
    } catch {
      return retry(agent ? 'reply steer failed' : 'reply session unavailable')
    }
    await ackDelivery(client, msg, 'completed', { diag, lease })
  }

  async function handleMessage(msg, lease) {
    const m = normalizeMessage(msg)
    if (m.kind === 'reply') { await handleReply(m, lease); return }
    if (m.kind === 'request') { await handleRequest(m, lease); return }
    const client = getClient()
    if (client) await ackDelivery(client, m, 'completed', { diag, lease })
  }

  return { handleMessage }
}
