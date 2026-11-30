import { expect, test } from 'bun:test'
import { createKeikiHandler, type KeikiTurnContext } from '@onkeiki/ai-sdk'
import { tool } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import { z } from 'zod'
import { createInstinctTurn } from '../src/turn'

const allowed = '+12025550123'
const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
}
const answer = {
  content: [{ type: 'text' as const, text: 'Direct answer.' }],
  finishReason: { unified: 'stop' as const, raw: 'stop' },
  usage,
  warnings: [],
}

function call(toolName: string, input: object, id: string) {
  return { type: 'tool-call' as const, toolName, input: JSON.stringify(input), toolCallId: id }
}

function step(...content: ReturnType<typeof call>[]) {
  return { content, finishReason: { unified: 'tool-calls' as const, raw: 'tool-calls' }, usage, warnings: [] }
}

function fixture(overrides: Partial<KeikiTurnContext['turn']> = {}) {
  const delivered: Array<{ text: string; replyToMessageId?: string; idempotencyKey: string }> = []
  const actions: unknown[] = []
  const ctx = {
    turn: {
      type: 'keiki.turn',
      version: 1,
      turnId: 'turn-test',
      agentId: 'agent-test',
      conversationId: allowed,
      channel: { channel: 'sms', isDirect: true },
      heldBack: false,
      silent: false,
      quietLoop: false,
      messages: [
        { text: 'Find a train.', content: '[Message; message_id=first]\nFind a train.', messageId: 'first' },
        { text: 'What is 17% of 240?', content: '[Message; message_id=second]\nWhat is 17% of 240?', messageId: 'second' },
      ],
      history: [],
      context: {},
      instructions: 'Test instructions.',
      keiki: { apiBase: 'https://example.org', mcpUrl: 'https://example.org/mcp', turnUrl: 'https://example.org/turn' },
      deadline: new Date(Date.now() + 60000).toISOString(),
      ...overrides,
    },
    instructions: 'Test instructions.',
    messages: [{ role: 'user', content: 'Test question.' }],
    abortSignal: AbortSignal.timeout(2000),
    prepareStep: () => ({}),
    tools: async () => {
      const stub = tool({ inputSchema: z.object({}), execute: () => ({}) })
      return { react_to_message: stub, browse: stub, create_loop: stub, wallet_purchase: stub }
    },
    client: {
      message: async (text, options) => {
        delivered.push({ text, ...options })
        return { ok: true }
      },
      action: async (action) => {
        actions.push(action)
        return { ok: true }
      },
    } as Pick<KeikiTurnContext['client'], 'message' | 'action'> as KeikiTurnContext['client'],
  } satisfies KeikiTurnContext
  return { ctx, delivered, actions }
}

test('uses one native tapback and anchors separate answer and source bubbles', async () => {
  const state = fixture()
  const model = new MockLanguageModelV4({ doGenerate: [
    step(call('react_to_message', { message_id: 'first', emoji: '🔍' }, 'react')),
    step(call('react_to_message', { message_id: 'first', emoji: '👀' }, 'again')),
    step(call('reply', { text: 'Take the 5:42.', reply_to_message_id: 'first' }, 'train')),
    step(call('reply', { text: 'https://example.org/train', reply_to_message_id: 'first' }, 'link')),
    step(call('reply', { text: '40.8', reply_to_message_id: 'second' }, 'math')),
    answer,
  ] })
  await createInstinctTurn(model, new Set([allowed]))(state.ctx)

  expect(state.actions).toEqual([{ action: 'react', messageId: 'first', emoji: '🔍' }])
  expect(state.delivered.map(({ text, replyToMessageId }) => [text, replyToMessageId])).toEqual([
    ['Take the 5:42.', 'first'], ['https://example.org/train', 'first'], ['40.8', 'second'],
  ])
  expect(new Set(state.delivered.map(({ idempotencyKey }) => idempotencyKey)).size).toBe(3)
  expect(model.doGenerateCalls[0]?.tools).not.toContainEqual(expect.objectContaining({ name: 'wallet_purchase' }))
})

test('an untrusted target never receives a native reply, and a progress bubble does not swallow the answer', async () => {
  const state = fixture()
  const model = new MockLanguageModelV4({ doGenerate: [
    step(call('reply', { text: 'in the wrong place', reply_to_message_id: 'guessed' }, 'invalid')),
    step(call('reply', { text: 'Checking now.', reply_to_message_id: 'first', progress: true }, 'progress')),
    answer,
  ] })
  await createInstinctTurn(model, new Set([allowed]))(state.ctx)
  expect(state.delivered.map(({ text, replyToMessageId }) => [text, replyToMessageId])).toEqual([
    ['Checking now.', 'first'], ['Direct answer.', undefined],
  ])
})

test('a quiet reminder cannot browse, react or send unrequested final text', async () => {
  const model = new MockLanguageModelV4({ doGenerate: answer })
  const state = fixture({ quietLoop: true })
  await createInstinctTurn(model, new Set([allowed]))(state.ctx)
  expect(model.doGenerateCalls[0]?.tools?.map(({ name }) => name)).toEqual(['reply'])
  expect(state.delivered).toBeEmpty()
  expect(state.actions).toBeEmpty()
})

test.each([
  { conversationId: '+12025550124' },
  { channel: { channel: 'sms', channelId: 'group-test' } },
  { heldBack: true },
])('a blocked conversation does not list tools or call the model: %j', async (overrides) => {
  const state = fixture(overrides)
  const model = new MockLanguageModelV4()
  await createInstinctTurn(model, new Set([allowed]))({
    ...state.ctx,
    tools: async () => { throw new Error('blocked conversations must not call tools') },
  })
  expect(model.doGenerateCalls).toHaveLength(0)
  expect(state.delivered).toBeEmpty()
})

test('the Keiki SDK rejects an unsigned dispatch before it can start a turn', async () => {
  const model = new MockLanguageModelV4()
  const handler = createKeikiHandler({ signingSecret: 'fixture-secret', onTurn: createInstinctTurn(model, new Set([allowed])) })
  const response = await handler(new Request('https://example.org/keiki/turn', {
    method: 'POST',
    body: JSON.stringify(fixture().ctx.turn),
  }))
  expect(response.status).toBe(401)
  expect(model.doGenerateCalls).toHaveLength(0)
})
