import type { ModelMessage, ToolSet } from 'ai'

// The assistant's own delivery layer owns these, so the model never gets Keiki's copies.
const MESSAGING = new Set(['reply', 'react_to_message', 'update_message', 'delete_message'])
// The whole message has to be a yes. "ok so what's the total" is a question, not an approval.
const AGREE = '(?:yes|yep|yeah|yup|ya|y|ok|okay|k|sure|please|pls|thanks|do it|go ahead|go for it|send it|book it|buy it|order it|place it|confirm|confirmed|approve|approved|sounds good|looks good|perfect|lgtm)'
const YES = new RegExp('^' + AGREE + '(?:[\\s,.!]+' + AGREE + ')*[\\s.!]*$', 'i')
export const PRICE = /(?:[$€£]\s?\d|\d\s?(?:usd|dollars)\b)/i
const SPENDS = /(?:^|_)(?:buy|pay|checkout|purchase)$/
// A saved result of a confirmed checkout.
const SPENT = /\{"tool":"(?:[^"]*_)?(?:buy|pay|checkout|purchase)","input":\{[^{}]*"confirm":"[^"]/
// A checkout that says nothing was placed leaves room for a new yes, once the price is asked about again.
const NOT_PLACED = /"output":\{.*"(?:error":|status":"(?:error|unavailable|empty|failed|declined)")/

function text({ content }: ModelMessage) {
  const raw = typeof content === 'string' ? content : content.flatMap((part) => part.type === 'text' ? [part.text] : []).join(' ')
  // Keiki labels each inbound message with its ID on the first line.
  return raw.replace(/^\[Message;[^\]\n]*\]\n/, '')
}

/** Marks a saved tool result, so the next turn still has a cart hash or order status. */
export const TOOL_NOTE = '[tool result, not shown to them] '

/** Money moves only after a price was texted and the contact's newest message is a plain yes. */
export function approvedToSpend(all: readonly ModelMessage[]) {
  const last = all.map(({ role }) => role).lastIndexOf('user')
  if (last < 1 || !YES.test(text(all[last]!).trim())) return false
  let start = last
  while (start > 0 && all[start - 1]!.role === 'assistant') start--
  // The yes only covers what was texted right before it, and only until a purchase has used it.
  const asked = all.slice(start, last).map(text)
  const tried = asked.filter((message) => message.startsWith(TOOL_NOTE) && SPENT.test(message))
  if (tried.some((message) => !NOT_PLACED.test(message))) return false
  return asked.some((message) => !message.startsWith(TOOL_NOTE) && PRICE.test(message) && (!tried.length || message.includes('?')))
}

function spends(name: string, input: unknown) {
  if (name === 'wallet_authorize_purchase') return true
  if (!SPENDS.test(name)) return false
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
