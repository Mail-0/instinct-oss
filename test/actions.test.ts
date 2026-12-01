import { expect, test } from 'bun:test'
import { tool, type ModelMessage, type ToolSet } from 'ai'
import { z } from 'zod'
import { approvedToSpend, keikiActions, TOOL_NOTE } from '../src/actions'

const quote: ModelMessage[] = [
  { role: 'user', content: 'order peonies for mom under $70' },
  { role: 'assistant', content: 'Peonies from Farmgirl, $64 delivered Sat. Send it?' },
]

test('spending needs a quoted price and a plain yes in the newest message', () => {
  expect(approvedToSpend([...quote, { role: 'user', content: 'yes' }])).toBe(true)
  expect(approvedToSpend([...quote, { role: 'user', content: 'Go ahead!' }])).toBe(true)
  expect(approvedToSpend([...quote, { role: 'assistant', content: TOOL_NOTE + '{}' }, { role: 'user', content: '[Message; message_id=m9]\nyes' }])).toBe(true)
  expect(approvedToSpend([quote[0]!, { role: 'assistant', content: TOOL_NOTE + '{"total":"$64"}' }, { role: 'assistant', content: 'Found one. Want it?' }, { role: 'user', content: 'yes' }])).toBe(false)
  expect(approvedToSpend(quote.slice(0, 1))).toBe(false)
  expect(approvedToSpend([...quote, { role: 'user', content: 'ok so what is the total again' }])).toBe(false)
  expect(approvedToSpend([...quote, { role: 'user', content: 'yes please, go ahead' }])).toBe(true)
  expect(approvedToSpend([...quote, { role: 'user', content: 'sure?' }])).toBe(false)
  expect(approvedToSpend(quote)).toBe(false)
  expect(approvedToSpend([...quote, { role: 'user', content: 'yes but make it tulips' }])).toBe(false)
  expect(approvedToSpend([...quote, { role: 'user', content: 'ok wait' }])).toBe(false)
  expect(approvedToSpend([{ role: 'user', content: 'buy it' }, { role: 'assistant', content: 'Which one?' }, { role: 'user', content: 'yes' }])).toBe(false)
  expect(approvedToSpend([...quote, { role: 'user', content: 'yes' }, { role: 'user', content: 'what time is it' }])).toBe(false)
  // A yes to something else, long after the quote.
  expect(approvedToSpend([...quote, { role: 'user', content: 'not now' }, { role: 'assistant', content: 'Want a reminder tomorrow?' }, { role: 'user', content: 'yes' }])).toBe(false)
  // The search result before the quote does not use the yes up; the checkout after it does.
  const searched: ModelMessage = { role: 'assistant', content: TOOL_NOTE + '{"tool":"opencommerce_buy","input":{"ask":"peonies"},"output":{"confirm":"h1"}}' }
  expect(approvedToSpend([quote[0]!, searched, quote[1]!, { role: 'user', content: 'yes' }])).toBe(true)
  const bought: ModelMessage[] = [...quote, { role: 'user', content: 'yes' }, { role: 'assistant', content: 'Ordered, $64, arrives Sat.' },
    { role: 'assistant', content: TOOL_NOTE + '{"tool":"opencommerce_buy","input":{"confirm":"h1"},"output":{"ok":true}}' }]
  expect(approvedToSpend([...bought, { role: 'user', content: 'thanks' }])).toBe(false)
  // A checkout that did not go through, followed by a new quote, can be approved again.
  const requoted: ModelMessage[] = [...quote, { role: 'user', content: 'yes' }, { role: 'assistant', content: 'The price went up to $68 delivered Sat. Still want it?' },
    { role: 'assistant', content: TOOL_NOTE + '{"tool":"opencommerce_buy","input":{"confirm":"h1"},"output":{"status":"error","reason":"cart changed"}}' }]
  expect(approvedToSpend([...requoted, { role: 'user', content: 'yes' }])).toBe(true)
  // The same failure reported without asking again is not a quote, whatever order the result's fields come in.
  const reported: ModelMessage[] = [...quote, { role: 'user', content: 'yes' }, { role: 'assistant', content: 'The $64 order did not go through, the shop is out of peonies.' },
    { role: 'assistant', content: TOOL_NOTE + '{"tool":"opencommerce_buy","input":{"confirm":"h1"},"output":{"reason":"sold out","status":"unavailable"}}' }]
  expect(approvedToSpend([...reported, { role: 'user', content: 'thanks' }])).toBe(false)
  expect(approvedToSpend([...reported.slice(0, 3), { role: 'assistant', content: 'Tulips are $58 delivered Sat. Want those?' }, reported[3]!, { role: 'user', content: 'yes' }])).toBe(true)
})

test('keiki actions drop messaging tools and hold checkout until approval', async () => {
  const calls: unknown[] = []
  const run = (name: string) => tool({
    inputSchema: z.object({ ask: z.string().optional(), confirm: z.string().optional() }),
    execute: async (input) => { calls.push([name, input]); return { ok: true } },
  })
  const remote: ToolSet = { reply: run('reply'), react_to_message: run('react'), opencommerce_buy: run('buy'), wallet_authorize_purchase: run('authorize'), browse: run('browse') }
  let transcript = quote
  const actions = keikiActions(remote, () => transcript)
  expect(Object.keys(actions).sort()).toEqual(['browse', 'opencommerce_buy', 'wallet_authorize_purchase'])
  const call = (name: string, input: object) => actions[name]!.execute!(input as never, { toolCallId: 't', messages: [] } as never)

  expect(await call('opencommerce_buy', { ask: 'peonies' })).toEqual({ ok: true })
  expect(await call('browse', { ask: 'x' })).toEqual({ ok: true })
  expect(await call('opencommerce_buy', { confirm: 'hash' })).toHaveProperty('error')
  expect(await call('wallet_authorize_purchase', {})).toHaveProperty('error')
  expect(calls).toHaveLength(2)

  transcript = [...quote, { role: 'user', content: 'yes' }]
  expect(await call('opencommerce_buy', { confirm: 'hash' })).toEqual({ ok: true })
  expect(await call('wallet_authorize_purchase', {})).toEqual({ ok: true })
  expect(calls).toHaveLength(4)
})
