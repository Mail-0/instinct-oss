import { createHash } from 'node:crypto'
import { createKeikiHandler, type CreateKeikiHandlerOptions, type KeikiTurnContext } from '@onkeiki/ai-sdk'
import { createTurnClient, signTurnAuth } from '@onkeiki/channels'
import { generateText, isStepCount, tool, type LanguageModel, type ModelMessage, type ToolSet } from 'ai'
import { z } from 'zod'

function key(kind: string, ...parts: string[]) {
  return `${kind}:${createHash('sha256').update(JSON.stringify(parts)).digest('hex')}`
}

type Inbound = KeikiTurnContext['turn']['messages'][number]
type InstinctTurnContext = KeikiTurnContext & { sendAcknowledgment?: KeikiTurnContext['client']['message'] }

function isContactMessage(message: Inbound) {
  return !message.silent && !('notice' in message && message.notice)
}

export function createInstinctHandler(options: Omit<CreateKeikiHandlerOptions, 'onTurn'> & {
  signingSecret: string
  onTurn: (ctx: InstinctTurnContext) => ReturnType<CreateKeikiHandlerOptions['onTurn']>
}) {
  return createKeikiHandler({
    ...options,
    onTurn(ctx) {
      const { agentId, turnId, keiki } = ctx.turn
      const untracked = createTurnClient({
        turnUrl: keiki.turnUrl,
        turnToken: () => signTurnAuth({ signingSecret: options.signingSecret, agentId, turnId }),
      })
      const action = ctx.client.action
      // Neither a tapback nor a progress bubble answers a mid-turn arrival.
      ctx.client.action = (input, config) => (input.action === 'react' ? untracked.action : action)(input, config)
      return options.onTurn({ ...ctx, sendAcknowledgment: untracked.message })
    },
  })
}

function replyText(text: string) {
  return text.replace(/https?:\/\/[^\s<>]+|[ \t]*—(?:[ \t]*—)*[ \t]*/gi, (match, offset: number) => {
    if (/^https?:/i.test(match)) return match
    const before = text.charAt(offset - 1)
    const after = text.charAt(offset + match.length)
    if (!before || !after || /[\r\n]/.test(before + after)) return ''
    if (match === '—' && /\d[\d\p{Sc}]/u.test(before + after)) return '-'
    return /[.!?,:;]/.test(before) ? ' ' : ' - '
  }).trim()
}

function deliveryTools({ client, abortSignal, sendAcknowledgment = client.message }: InstinctTurnContext, transcript: ModelMessage[]) {
  const targets = new Set<string>()
  const reacted = new Set<string>()
  const acknowledged = new Set<string>()
  const sent = new Set<string>()
  let incoming = 0
  let progressSent = false
  let failed: string | undefined
  const canSend = () => !abortSignal.aborted && !failed
  const soleTarget = () => incoming === 1 ? targets.values().next().value : undefined

  async function send(text: string, target = soleTarget()) {
    if (!canSend() || !text) return { sent: false }
    const result = await client.message(text, {
      idempotencyKey: key('reply', target ?? '', text),
      replyToMessageId: target,
    })
    if (!result.ok) failed = result.code
    else {
      sent.add(text)
      transcript.push({ role: 'assistant', content: text })
    }
    return { sent: result.ok }
  }

  return {
    addTargets(messages: readonly Inbound[]) {
      for (const message of messages) {
        if (!isContactMessage(message) || message.screening?.flagged) continue
        incoming++
        if (!message.messageId) continue
        const prefix = `[Message; message_id=${message.messageId}`
        if (message.content?.startsWith(prefix + ']') || message.content?.startsWith(prefix + ';')) {
          targets.add(message.messageId)
        }
      }
    },
    tools: {
      acknowledge: tool({
        description: 'Send one short progress text to the current inbound message before substantial work. Does not replace the answer.',
        inputSchema: z.object({ text: z.string().trim().min(1).max(80), reply_to_message_id: z.string() }),
        execute: async ({ text, reply_to_message_id: target }) => {
          const message = replyText(text)
          if (!canSend() || !message || !targets.has(target) || acknowledged.has(target)) return { sent: false }
          acknowledged.add(target)
          const result = await sendAcknowledgment(message, { idempotencyKey: key('acknowledgment', target), replyToMessageId: target })
          if (result.ok) progressSent = true
          if (!result.ok && result.code === 'recipient_reply_required') failed = result.code
          return { sent: result.ok }
        },
      }),
      reply: tool({
        description: 'Send one text bubble. Thread it to the current inbound message it answers, if given.',
        inputSchema: z.object({
          text: z.string().trim().min(1).max(1200),
          reply_to_message_id: z.string().optional(),
        }),
        execute: ({ text, reply_to_message_id: target }) => {
          if (target && !targets.has(target)) return { sent: false, reason: 'Not a current inbound message. Omit the target to reply normally.' }
          return send(replyText(text), target)
        },
      }),
      react_to_message: tool({
          description: 'React once to a current inbound message. For a slow task, react before using research tools.',
          inputSchema: z.object({
            message_id: z.string(),
            emoji: z.enum(['👀', '🔍', 'like', '✅', '⏰']),
          }),
          execute: async ({ message_id, emoji }) => {
            if (!canSend() || !targets.has(message_id) || reacted.has(message_id)) return { sent: false }
            reacted.add(message_id)
            const result = await client.action(
              { action: 'react', messageId: message_id, emoji },
              { idempotencyKey: key('reaction', message_id) },
            )
            if (!result.ok && result.code === 'recipient_reply_required') failed = result.code
            return { sent: result.ok }
          },
      }),
    },
    async finish(text: string) {
      text = replyText(text)
      const answered = [...sent].some((bubble) => !/^https?:\/\/\S+$/i.test(bubble))
      if (text && (!answered || incoming > 1) && !sent.has(text)) await send(text)
      if (failed) throw new Error(`message_delivery_failed:${failed}`)
      if (progressSent && sent.size === 0) throw new Error('progress_without_reply')
    },
  }
}

export function createInstinctTurn(
  model: LanguageModel,
  allowedSenders: ReadonlySet<string>,
  instructions: string,
  localTools: (sender: string) => ToolSet = () => ({}),
) {
  const history = new Map<string, { messages: ModelMessage[]; updated: number }>()
  return async (ctx: InstinctTurnContext) => {
    const { turn, abortSignal, client } = ctx
    if (turn.heldBack || turn.silent || turn.quietLoop || turn.channel.channel !== 'sms' || turn.channel.channelId
      || turn.channel.isDirect === false || !allowedSenders.has(turn.conversationId)) return

    const current = ctx.messages.slice(turn.history.length).filter((_, i) => isContactMessage(turn.messages[i]!))
    if (!current.length) return
    for (const [sender, entry] of history) {
      if (Date.now() - entry.updated >= 30 * 60_000) history.delete(sender)
    }
    const transcript = [...(history.get(turn.conversationId)?.messages ?? []), ...current]
    const delivery = deliveryTools(ctx, transcript)
    delivery.addTargets(turn.messages)
    const arrivals = client.arrivals
    // The SDK uses this same client when it pulls and acknowledges mid-turn arrivals.
    client.arrivals = async (input) => {
      const result = await arrivals(input)
      if (result.ok) {
        for (const batch of result.data) delivery.addTargets(batch.messages)
      }
      return result
    }
    try {
      const result = await generateText({
        model,
        instructions: `${instructions}\nCurrent UTC time: ${new Date().toISOString()}.`,
        messages: [...transcript],
        tools: { ...localTools(turn.conversationId), ...delivery.tools },
        providerOptions: { openai: { store: false, parallelToolCalls: false } },
        stopWhen: isStepCount(14),
        async prepareStep(options) {
          const prepared = await ctx.prepareStep(options)
          if (!prepared?.messages) return {}
          transcript.push(...prepared.messages.slice(options.messages.length))
          return { messages: prepared.messages }
        },
        abortSignal,
      })
      await delivery.finish(result.text.trim())
    } finally {
      client.arrivals = arrivals
      history.set(turn.conversationId, { messages: transcript.slice(-24), updated: Date.now() })
    }
  }
}
