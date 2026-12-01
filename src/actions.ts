import type { ModelMessage, ToolSet } from 'ai'

// The assistant's own delivery layer owns these, so the model never gets Keiki's copies.
const MESSAGING = new Set(['reply', 'react_to_message', 'update_message', 'delete_message'])
// The whole message has to be a yes. "ok so what's the total" is a question, not an approval.
const AGREE = '(?:yes|yep|yeah|yup|ya|y|ok|okay|k|sure|please|pls|thanks|do it|go ahead|go for it|send it|book it|buy it|order it|place it|confirm|confirmed|approve|approved|sounds good|looks good|perfect|lgtm)'
const YES = new RegExp('^' + AGREE + '(?:[\\s,.!]+' + AGREE + ')*[\\s.!]*$', 'i')
const PRICE = /(?:[$€£]\s?\d|\d\s?(?:usd|dollars)\b)/i

function text({ content }: ModelMessage) {
  const raw = typeof content === 'string' ? content : content.flatMap((part) => part.type === 'text' ? [part.text] : []).join(' ')
  // Keiki labels each inbound message with its ID on the first line.
  return raw.replace(/^\[Message;[^\]\n]*\]\n/, '')
}

/** Marks a saved tool result, so the next turn still has a cart hash or order status. */
export const TOOL_NOTE = '[tool result, not shown to them] '

/** Money moves only after a price was texted and the contact's newest message is a plain yes. */
export function approvedToSpend(all: readonly ModelMessage[]) {
  const transcript = all.filter((message) => !text(message).startsWith(TOOL_NOTE))
  const last = transcript.map(({ role }) => role).lastIndexOf('user')
  if (last < 1 || transcript[last - 1]!.role !== 'assistant') return false
  const answer = text(transcript[last]!).trim()
  if (!YES.test(answer)) return false
  return transcript.slice(0, last).some((message) => message.role === 'assistant' && PRICE.test(text(message)))
}

function spends(name: string, input: unknown) {
  if (name === 'wallet_authorize_purchase') return true
  if (!/(?:^|_)(?:buy|pay|checkout|purchase)$/.test(name)) return false
  return typeof input === 'object' && input !== null && Boolean((input as { confirm?: unknown }).confirm)
}

/** Tools from the abilities enabled on the Keiki agent, minus messaging, with a spending gate. */
export function keikiActions(remote: ToolSet, transcript: () => readonly ModelMessage[], note: (text: string) => void = () => {}): ToolSet {
  return Object.fromEntries(Object.entries(remote).flatMap(([name, action]) => {
    if (MESSAGING.has(name)) return []
    const execute = action.execute
    if (!execute) return [[name, action]]
    return [[name, {
      ...action,
      execute: (async (input: unknown, options: never) => {
        if (spends(name, input) && !approvedToSpend(transcript())) {
          return { error: 'Not approved. Text the item, the total and when it arrives, then wait for their yes in a new message.' }
        }
        const output: unknown = await execute(input as never, options)
        note(TOOL_NOTE + JSON.stringify({ tool: name, input, output }).slice(0, 1500))
        return output
      }) as typeof execute,
    }]]
  }))
}
