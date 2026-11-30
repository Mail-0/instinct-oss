import { createHash } from 'node:crypto'
import type { KeikiTurnContext } from '@onkeiki/ai-sdk'
import { generateText, isStepCount, tool, type LanguageModel } from 'ai'
import { z } from 'zod'

const lookupTools = ['codemode_types', 'codemode_run']
const errandTools = [
  ...lookupTools,
  'web_search', 'scrape_page', 'browse', 'browser_handoff',
  'create_loop', 'list_loops', 'update_loop', 'delete_loop',
]

function key(kind: string, ...parts: string[]) {
  return `${kind}:${createHash('sha256').update(JSON.stringify(parts)).digest('hex')}`
}

function deliveryTools({ turn, client, abortSignal }: KeikiTurnContext, canReact: boolean) {
  const targets = new Set(turn.messages.flatMap((message) => {
    const id = message.messageId
    if (!id || 'notice' in message || message.silent || message.screening?.flagged) return []
    const prefix = `[Message; message_id=${id}`
    return message.content?.startsWith(prefix + ']') || message.content?.startsWith(prefix + ';') ? [id] : []
  }))
  const reacted = new Set<string>()
  let answered = false
  let failed: string | undefined
  const canSend = () => !abortSignal.aborted && !failed

  async function send(text: string, target?: string, progress = false) {
    if (!canSend()) return { sent: false }
    const result = await client.message(text, {
      idempotencyKey: key('reply', target ?? '', text),
      replyToMessageId: target,
    })
    if (!result.ok) failed = result.code
    else if (!progress) answered = true
    return { sent: result.ok }
  }

  return {
    tools: {
      reply: tool({
        description: 'Send one text bubble. Thread it to the current inbound message it answers, if given.',
        inputSchema: z.object({
          text: z.string().trim().min(1).max(1200),
          reply_to_message_id: z.string().optional(),
          progress: z.boolean().optional().describe('True for an update before work, not a final answer.'),
        }),
        execute: ({ text, reply_to_message_id: target, progress }) => {
          if (target && !targets.has(target)) return { sent: false, reason: 'Not a current inbound message. Omit the target to reply normally.' }
          return send(text, target, progress)
        },
      }),
      ...(canReact && !turn.quietLoop && targets.size ? {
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
      } : {}),
    },
    async finish(text: string) {
      if (!answered && text && !turn.quietLoop) await send(text)
      if (failed) throw new Error(`message_delivery_failed:${failed}`)
    },
  }
}

export function createInstinctTurn(model: LanguageModel, allowedSenders: ReadonlySet<string>) {
  return async (ctx: KeikiTurnContext) => {
    const { turn, instructions, messages, abortSignal, prepareStep } = ctx
    if (turn.heldBack || turn.silent || turn.channel.channel !== 'sms' || turn.channel.channelId
      || turn.channel.isDirect === false || !allowedSenders.has(turn.conversationId)) return

    const available = await ctx.tools()
    const delivery = deliveryTools(ctx, Boolean(available.react_to_message))
    const enabled = turn.quietLoop ? lookupTools : errandTools
    const result = await generateText({
      model,
      instructions,
      messages,
      tools: {
        ...Object.fromEntries(enabled.flatMap((name) => available[name] ? [[name, available[name]]] : [])),
        ...delivery.tools,
      },
      stopWhen: isStepCount(14),
      prepareStep,
      abortSignal,
    })
    await delivery.finish(result.text.trim())
  }
}
