import type { ModelMessage, ToolSet } from 'ai'

// The assistant's own delivery layer owns these, so the model never gets Keiki's copies.
const MESSAGING = new Set(['reply', 'react_to_message', 'update_message', 'delete_message'])
const YES = /^(?:yes|yep|yeah|yup|ok(?:ay)?|sure|do it|go ahead|go for it|send it|book it|buy it|order it|confirm(?:ed)?|approved?|sounds good|looks good|lgtm)\b/i
const NO = /\b(?:no|not|don'?t|wait|hold|stop|cancel|instead|actually|but)\b/i
const PRICE = /(?:[$€£]\s?\d|\d\s?(?:usd|dollars)\b)/i

function text({ content }: ModelMessage) {
  if (typeof content === 'string') return content
  return content.flatMap((part) => part.type === 'text' ? [part.text] : []).join(' ')
}

/** Money moves only after a price was texted and the contact's newest message is a plain yes. */
export function approvedToSpend(transcript: readonly ModelMessage[]) {
  const last = transcript.map(({ role }) => role).lastIndexOf('user')
  if (last < 1 || transcript[last - 1]!.role !== 'assistant') return false
  const answer = text(transcript[last]!).trim()
  if (!YES.test(answer) || NO.test(answer) || answer.length > 80) return false
  return transcript.slice(0, last).some((message) => message.role === 'assistant' && PRICE.test(text(message)))
}

function spends(name: string, input: unknown) {
  if (name === 'wallet_authorize_purchase') return true
  if (!/(?:^|_)(?:buy|pay|checkout|purchase)$/.test(name)) return false
  return typeof input === 'object' && input !== null && Boolean((input as { confirm?: unknown }).confirm)
}

/** Tools from the abilities enabled on the Keiki agent, minus messaging, with a spending gate. */
export function keikiActions(remote: ToolSet, transcript: () => readonly ModelMessage[]): ToolSet {
  return Object.fromEntries(Object.entries(remote).flatMap(([name, action]) => {
    if (MESSAGING.has(name)) return []
    const execute = action.execute
    if (!execute) return [[name, action]]
    return [[name, {
      ...action,
      execute: (async (input: unknown, options: never) => spends(name, input) && !approvedToSpend(transcript())
        ? { error: 'Not approved. Text the item, the total and when it arrives, then wait for their yes in a new message.' }
        : execute(input as never, options)) as typeof execute,
    }]]
  }))
}
