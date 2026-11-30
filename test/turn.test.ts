import { expect, test } from 'bun:test'
import { createHmac } from 'node:crypto'
import type { KeikiTurnContext } from '@onkeiki/ai-sdk'
import { signTurnAuth } from '@onkeiki/channels'
import { MockLanguageModelV4 } from 'ai/test'
import { createInstinctHandler, createInstinctTurn } from '../src/turn'

const allowed = '+12025550123'
const instructions = 'Local test instructions.'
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
  const initial = [
    { text: 'Find a train.', content: '[Message; message_id=first]\nFind a train.', messageId: 'first' },
    { text: 'What is 17% of 240?', content: '[Message; message_id=second]\nWhat is 17% of 240?', messageId: 'second' },
  ]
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
      messages: initial,
      history: [],
      context: {},
      instructions: 'Test instructions.',
      keiki: { apiBase: 'https://example.org', mcpUrl: 'https://example.org/mcp', turnUrl: 'https://example.org/turn' },
      deadline: new Date(Date.now() + 60000).toISOString(),
      ...overrides,
    },
    instructions: 'Test instructions.',
    messages: [
      ...(overrides.history ?? []).map(({ role, content }) => ({ role, content })),
      ...(overrides.messages ?? initial).map(({ content, text }) => ({ role: 'user' as const, content: content ?? text })),
    ],
    abortSignal: AbortSignal.timeout(2000),
    prepareStep: () => ({}),
    tools: async () => { throw new Error('Should not call Keiki-hosted tools') },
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
    { ...answer, content: [{ type: 'text', text: '40.8' }] },
  ] })
  await createInstinctTurn(model, new Set([allowed]), instructions)(state.ctx)

  expect(state.actions).toEqual([{ action: 'react', messageId: 'first', emoji: '🔍' }])
  expect(state.delivered.map(({ text, replyToMessageId }) => [text, replyToMessageId])).toEqual([
    ['Take the 5:42.', 'first'], ['https://example.org/train', 'first'], ['40.8', 'second'],
  ])
  expect(new Set(state.delivered.map(({ idempotencyKey }) => idempotencyKey)).size).toBe(3)
  expect(model.doGenerateCalls[0]?.tools).not.toContainEqual(expect.objectContaining({ name: 'wallet_purchase' }))
  expect(model.doGenerateCalls[0]?.providerOptions).toEqual({ openai: { store: false, parallelToolCalls: false } })
})

test('an untrusted target is rejected and a missing reply is repaired on its own thread', async () => {
  const state = fixture()
  const model = new MockLanguageModelV4({ doGenerate: [
    step(call('reply', { text: 'in the wrong place', reply_to_message_id: 'guessed' }, 'invalid')),
    step(call('reply', { text: 'Take the 5:42.', reply_to_message_id: 'first' }, 'train')),
    answer,
    step(call('reply', { text: '40.8', reply_to_message_id: 'second' }, 'math')),
  ] })
  await createInstinctTurn(model, new Set([allowed]), instructions)(state.ctx)
  expect(state.delivered.map(({ text, replyToMessageId }) => [text, replyToMessageId])).toEqual([
    ['Take the 5:42.', 'first'], ['40.8', 'second'],
  ])
})

test('one inbound text does not receive a paraphrased recap after a reply and source link', async () => {
  const state = fixture({ messages: [{ text: 'Find a train.' }] })
  const model = new MockLanguageModelV4({ doGenerate: [
    step(call('reply', { text: 'Take the 5:42.' }, 'train')),
    step(call('reply', { text: 'https://example.org/train' }, 'link')),
    { ...answer, content: [{ type: 'text', text: 'I found a train at 5:42. Want more details?' }] },
  ] })
  await createInstinctTurn(model, new Set([allowed]), instructions)(state.ctx)
  expect(state.delivered.map(({ text }) => text)).toEqual(['Take the 5:42.', 'https://example.org/train'])
})

test('dated trips use the operator source without turning a timetable into a fare quote', async () => {
  const text = 'Find a train to Boston Friday night. No updates.'
  const state = fixture({ messages: [{ text, content: `[Message; message_id=train]\n${text}`, messageId: 'train' }] })
  const model = new MockLanguageModelV4({ doGenerate: [
    step(call('search_public_web', { query: 'Boston Friday train', reply_to_message_id: 'train' }, 'unscoped')),
    step(call('reply', { text: 'The 9:05 is $65.', reply_to_message_id: 'train' }, 'unverified-fare')),
    step(call('reply', { text: 'Tickets for the 9:05 are available.', reply_to_message_id: 'train' }, 'unverified-inventory')),
    step(call('reply', { text: 'Tickets are available.', reply_to_message_id: 'train' }, 'unverified-seats')),
    step(call('search_public_web', { query: 'Boston Friday train', reply_to_message_id: 'train', official_domain: 'amtrak.com' }, 'official')),
    step(call('reply', { text: 'The train leaves at 9:05.', reply_to_message_id: 'train' }, 'extra')),
    answer,
  ] })
  const domains: (string | undefined)[] = []
  const run = createInstinctTurn(model, new Set([allowed]), instructions, undefined, async (_query, _signal, domain) => {
    domains.push(domain)
    return { summary: '9:05 scheduled', urls: ['https://amtrak.com/timetable'] }
  })
  await run(state.ctx)
  expect(domains).toEqual(['amtrak.com'])
  expect(state.delivered.map(({ text }) => text)).toEqual([
    "couldn't verify a departure for that trip. check the operator's schedule:", 'https://amtrak.com/timetable',
  ])
  expect(state.actions).toBeEmpty()
})

test('a source-only bubble does not suppress the final answer', async () => {
  const state = fixture({ messages: [{ text: 'Find a train.' }] })
  const model = new MockLanguageModelV4({ doGenerate: [
    step(call('reply', { text: 'https://example.org/train' }, 'link')),
    answer,
  ] })
  await createInstinctTurn(model, new Set([allowed]), instructions)(state.ctx)
  expect(state.delivered.map(({ text }) => text)).toEqual(['https://example.org/train', 'Direct answer.'])
})

test('progress, reply, and final text drop prose em dashes without changing source URLs', async () => {
  const state = fixture()
  const url = 'https://example.org/timetable—friday'
  const model = new MockLanguageModelV4({ doGenerate: [
    step(call('acknowledge', { text: 'ok — checking trains', reply_to_message_id: 'first' }, 'ack')),
    step(call('acknowledge', { text: 'still checking', reply_to_message_id: 'first' }, 'again')),
    step(call('reply', { text: 'Take the 5:42 — it runs 5—7 days a week.', reply_to_message_id: 'first' }, 'train')),
    step(call('reply', { text: url, reply_to_message_id: 'first' }, 'source')),
    step(call('reply', { text: 'Monday—Friday costs $50—$80.', reply_to_message_id: 'second' }, 'range')),
    { ...answer, content: [{ type: 'text', text: 'Do not send a recap.' }] },
  ] })
  await createInstinctTurn(model, new Set([allowed]), instructions)(state.ctx)
  expect(state.delivered.map(({ text }) => text)).toEqual([
    'ok - checking trains', 'Take the 5:42 - it runs 5-7 days a week.', url, 'Monday - Friday costs $50-$80.',
  ])
})

test('a progress bubble does not suppress the final answer to a single text', async () => {
  const state = fixture({ messages: [{ text: 'Find a train.', content: '[Message; message_id=train]\nFind a train.', messageId: 'train' }] })
  const model = new MockLanguageModelV4({ doGenerate: [
    step(call('acknowledge', { text: 'checking the timetable', reply_to_message_id: 'train' }, 'ack')),
    answer,
  ] })
  await createInstinctTurn(model, new Set([allowed]), instructions)(state.ctx)
  expect(state.delivered.map(({ text, replyToMessageId }) => [text, replyToMessageId])).toEqual([
    ['checking the timetable', 'train'], ['Direct answer.', 'train'],
  ])
})

test('identical answers on different messages are not deduplicated or followed by a recap', async () => {
  const state = fixture()
  const model = new MockLanguageModelV4({ doGenerate: [
    step(call('reply', { text: 'yes', reply_to_message_id: 'first' }, 'first')),
    step(call('reply', { text: 'yes', reply_to_message_id: 'second' }, 'second')),
    step(call('reply', { text: 'yes', reply_to_message_id: 'second' }, 'duplicate')),
    answer,
  ] })
  await createInstinctTurn(model, new Set([allowed]), instructions)(state.ctx)
  expect(state.delivered.map(({ text, replyToMessageId }) => [text, replyToMessageId])).toEqual([['yes', 'first'], ['yes', 'second']])
})

test.each([false, true])('real research ordering and source anchor with no-progress=%p', async (quiet) => {
  const state = fixture({ messages: [{
    text: quiet ? 'No updates, check the train.' : 'Check the train.',
    content: '[Message; message_id=train]\nCheck the train.', messageId: 'train',
  }] })
  const model = new MockLanguageModelV4({ doGenerate: [
    step(call('search_public_web', { query: 'train timetable', reply_to_message_id: 'train', progress_text: 'checking the timetable' }, 'search')),
    step(call('reply', { text: 'last one is at 11:42.', reply_to_message_id: 'train' }, 'reply')),
    { ...answer, content: [] },
  ] })
  const url = 'https://example.org/train'
  await createInstinctTurn(model, new Set([allowed]), instructions, () => ({}), async () => {
    expect(state.actions).toHaveLength(quiet ? 0 : 1)
    expect(state.delivered).toHaveLength(quiet ? 0 : 1)
    return { summary: 'Last train: 11:42.', urls: [url] }
  })(state.ctx)
  expect(state.delivered.map(({ text, replyToMessageId }) => [text, replyToMessageId])).toEqual([
    ...(quiet ? [] : [['checking the timetable', 'train']]), ['last one is at 11:42.', 'train'], [url, 'train'],
  ])
})

test.each([true, false])('official link requests keep the rapid answer separate (verified=%p)', async (verified) => {
  const request = 'send me the official railway timetable link'
  const math = 'what’s 22% of 250? just the number'
  const state = fixture({ messages: [
    { text: request, content: `[Message; message_id=train]\n${request}`, messageId: 'train' },
    { text: math, content: `[Message; message_id=math]\n${math}`, messageId: 'math' },
  ] })
  const url = 'https://rail.example/timetable'
  const model = new MockLanguageModelV4({ doGenerate: [
    step(call('search_public_web', { query: 'train timetable', reply_to_message_id: 'train', official_domain: 'rail.example', link_only: true }, 'search')),
    { ...answer, content: [] },
    { ...answer, content: [] },
  ] })
  await createInstinctTurn(model, new Set([allowed]), instructions, () => ({}), async (_query, _signal, domain) => {
    expect(domain).toBe('rail.example')
    expect(state.delivered[0]).toMatchObject({ text: '55', replyToMessageId: 'math' })
    return verified ? { summary: 'Schedules.', urls: [url] } : { summary: '', urls: [] }
  })(state.ctx)
  expect(state.delivered.slice(1).every(({ replyToMessageId }) => replyToMessageId === 'train')).toBe(true)
  expect(state.delivered.map(({ text }) => text)).toEqual(verified
    ? ['55', 'checking that now', 'found the official page.', url]
    : ['55', 'checking that now', "couldn't verify that just now."])
})

test('a Keiki-managed loop is ignored entirely', async () => {
  const model = new MockLanguageModelV4({ doGenerate: answer })
  const state = fixture({ quietLoop: true })
  await createInstinctTurn(model, new Set([allowed]), instructions)(state.ctx)
  expect(model.doGenerateCalls).toBeEmpty()
  expect(state.delivered).toBeEmpty()
  expect(state.actions).toBeEmpty()
})

test('subsequent turns reuse local context only for the same approved sender', async () => {
  const other = '+12025550124'
  const model = new MockLanguageModelV4({ doGenerate: answer })
  const runTurn = createInstinctTurn(model, new Set([allowed, other]), instructions)
  const message = (text: string) => ({ text })
  await runTurn(fixture({ messages: [message('I prefer an aisle seat.')] }).ctx)
  await runTurn(fixture({ messages: [message('Which seat?')] }).ctx)
  await runTurn(fixture({ conversationId: other, messages: [message('Which seat?')] }).ctx)
  expect(JSON.stringify(model.doGenerateCalls[1]?.prompt)).toContain('I prefer an aisle seat.')
  expect(JSON.stringify(model.doGenerateCalls[2]?.prompt)).not.toContain('I prefer an aisle seat.')
})

test.each([false, true])('downloads only supported signed photos and does not keep the bytes (enabled=%s)', async (photoInput) => {
  const png = { id: 'valid', filename: 'sample.png', mimeType: 'image/png', size: 3, url: 'https://not-used.example/img' }
  const state = fixture({ messages: [
    {
      text: 'What time does this sign say?', attachments: [
        { ...png, id: 'oversized', size: 5 * 1024 * 1024 },
        { ...png, id: 'other-type', mimeType: 'application/pdf' },
        png,
      ],
    },
    { text: 'screened', screening: { flagged: true }, attachments: [{ ...png, id: 'screened' }] },
  ] })
  const downloads: string[] = []
  state.ctx.client.downloadAttachment = async (id) => {
    downloads.push(id)
    return { ok: true, data: { mimeType: 'image/png', bytes: new Uint8Array([1, 2, 3]) } }
  }
  const model = new MockLanguageModelV4({ doGenerate: answer })
  const run = createInstinctTurn(model, new Set([allowed]), instructions, undefined, undefined, { photoInput })
  await run(state.ctx)
  await run(fixture({ messages: [{ text: 'thanks!' }] }).ctx)

  expect(downloads).toEqual(photoInput ? ['valid'] : [])
  expect(JSON.stringify(model.doGenerateCalls[0]?.prompt)).toContain('attachment(s) unavailable')
  expect(JSON.stringify(model.doGenerateCalls[0]?.prompt).includes('"mediaType":"image/png"')).toBe(photoInput)
  expect(JSON.stringify(model.doGenerateCalls[1]?.prompt)).not.toContain('"mediaType":"image/png"')
})

test.each([
  { conversationId: '+12025550124' },
  { channel: { channel: 'sms', channelId: 'group-test' } },
  { heldBack: true },
])('a blocked conversation does not list tools or call the model: %j', async (overrides) => {
  const state = fixture(overrides)
  const model = new MockLanguageModelV4()
  await createInstinctTurn(model, new Set([allowed]), instructions)({
    ...state.ctx,
    tools: async () => { throw new Error('blocked conversations must not call tools') },
  })
  expect(model.doGenerateCalls).toHaveLength(0)
  expect(state.delivered).toBeEmpty()
})

test('the Keiki SDK rejects an unsigned dispatch before it can start a turn', async () => {
  const model = new MockLanguageModelV4()
  const handler = createInstinctHandler({ signingSecret: 'fixture-secret', onTurn: createInstinctTurn(model, new Set([allowed]), instructions) })
  const response = await handler(new Request('https://example.org/keiki/turn', {
    method: 'POST',
    body: JSON.stringify(fixture().ctx.turn),
  }))
  expect(response.status).toBe(401)
  expect(model.doGenerateCalls).toHaveLength(0)
})

test.each(['delivered', 'rejected', 'missing', 'partial', 'split', 'unsupported', 'suppressed'] as const)('signed push completes only answered arrivals (%s)', async (replyStatus) => {
  const secret = 'fixture-secret'
  const requests: { path: string; body: unknown }[] = []
  const unrelated = { text: 'Unrelated question.', content: '[Message; message_id=fourth]\nUnrelated question.', messageId: 'fourth' }
  const arrival = { sequence: 1, messages: [
    {
      text: 'Actually cap it at $130.', content: '[Message; message_id=third]\nActually cap it at $130.', messageId: 'third',
      ...(replyStatus === 'delivered' ? { attachments: [{ id: 'arrival-photo', filename: 'sample.png', mimeType: 'image/png', size: 3 }] } : {}),
    },
    { text: 'screened', content: '[Message; message_id=flagged]\nscreened', messageId: 'flagged', screening: { flagged: true } },
    ...(replyStatus === 'partial' ? [unrelated] : []),
  ] }
  let pulls = 0
  const transport = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === '/actions' || url.pathname === '/messages' || url.pathname.startsWith('/attachments/')) {
        const now = Math.floor(Date.now() / 1000)
        const authenticated = [now, now - 1].some((nowSec) => request.headers.get('Authorization') === `Bearer ${signTurnAuth({
          signingSecret: secret, agentId: 'agent-test', turnId: 'turn-test', nowSec,
        })}`)
        if (!authenticated) return Response.json({ error: 'unauthorized' }, { status: 401 })
      }
      if (url.pathname === '/attachments/arrival-photo') {
        requests.push({ path: url.pathname, body: null })
        return new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'image/png' } })
      }
      if (url.pathname === '/arrivals') {
        const listed = ++pulls === 2 && url.searchParams.get('after') === '0'
          ? [arrival, ...(replyStatus === 'split' ? [{ sequence: 2, messages: [unrelated] }] : [])] : []
        return Response.json({ arrivals: listed })
      }
      const body = await request.json().catch(() => null)
      requests.push({ path: url.pathname, body })
      if (url.pathname === '/messages' && body?.text === 'Using $130.') {
        if (replyStatus === 'rejected') return Response.json({ error: 'recipient_reply_required' }, { status: 409 })
        if (replyStatus === 'unsupported' && body?.replyToMessageId) return Response.json({ error: 'unsupported' }, { status: 400 })
        if (replyStatus === 'suppressed') return Response.json({ ok: true, delivered: false, suppressed: true })
      }
      return Response.json({ ok: true })
    },
  })
  try {
    const { ctx } = fixture({
      keiki: { apiBase: transport.url.origin, mcpUrl: new URL('/unused-mcp', transport.url).href, turnUrl: transport.url.origin },
      history: [{ role: 'assistant', content: 'Not local history.' }],
    })
    const model = new MockLanguageModelV4({ doGenerate: [
      step(call('react_to_message', { message_id: 'first', emoji: '🔍' }, 'start')),
      step(
        call('react_to_message', { message_id: 'third', emoji: '👀' }, 'correction'),
        call('acknowledge', { text: 'ok — checking', reply_to_message_id: 'third' }, 'ack-correction'),
        call('reply', { text: 'Should not be sent.', reply_to_message_id: 'flagged' }, 'flagged'),
      ),
      ...(replyStatus === 'missing' ? [{ ...answer, content: [] }] : [
        step(call('reply', { text: 'Using $130.', reply_to_message_id: 'third', superseded_message_ids: ['first', 'second'] }, 'reply')),
        { ...answer, content: [{ type: 'text' as const, text: 'Using $130.' }] },
        ...(replyStatus === 'partial' || replyStatus === 'split' ? [step(call('resolve_superseded', { message_id: 'fourth', answered_by_message_id: 'third' }, 'bad-resolution'))] : []),
      ]),
    ] })
    let completed: Promise<unknown> | undefined
    const handler = createInstinctHandler({
      signingSecret: secret,
      waitUntil: (run) => { completed = run },
      onTurn: createInstinctTurn(model, new Set([allowed]), instructions, undefined, undefined, { photoInput: true }),
    })
    const body = JSON.stringify(ctx.turn)
    const stamp = Math.floor(Date.now() / 1000)
    const signature = createHmac('sha256', secret).update(`${stamp}.${body}`).digest('hex')
    const response = await handler(new Request('https://example.org/keiki/turn', {
      method: 'POST',
      headers: { 'Keiki-Signature': `t=${stamp},v1=${signature}` },
      body,
    }))
    expect(response.status).toBe(202)
    expect(completed).toBeDefined()
    await completed
    expect(JSON.stringify(model.doGenerateCalls[1]?.prompt)).toContain('Actually cap it at $130.')
    if (replyStatus === 'delivered') {
      expect(JSON.stringify(model.doGenerateCalls[1]?.prompt)).toContain('"mediaType":"image/png"')
      expect(requests.filter(({ path }) => path === '/attachments/arrival-photo')).toHaveLength(1)
    }
    expect(JSON.stringify(model.doGenerateCalls[0]?.prompt)).not.toContain('Not local history.')
    expect(requests.filter(({ path }) => path === '/actions').map(({ body }) => body)).toEqual([
      expect.objectContaining({ action: 'react', messageId: 'first', emoji: '🔍' }),
      expect.objectContaining({ action: 'react', messageId: 'third', emoji: '👀' }),
    ])
    expect(requests.filter(({ path }) => path === '/messages').map(({ body }) => body)).toEqual([
      expect.objectContaining({ text: 'ok - checking', replyToMessageId: 'third' }),
      ...(replyStatus === 'missing' ? [] : [expect.objectContaining({ text: 'Using $130.', replyToMessageId: 'third' })]),
      ...(replyStatus === 'unsupported' ? [expect.not.objectContaining({ replyToMessageId: expect.anything() })] : []),
    ])
    if (replyStatus === 'unsupported') {
      const sends = requests.filter(({ path }) => path === '/messages').slice(1)
      expect(sends.map(({ body }) => (body as { idempotencyKey?: string }).idempotencyKey)).toEqual([
        expect.any(String), (sends[0]!.body as { idempotencyKey?: string }).idempotencyKey,
      ])
    }
    const errors = { missing: 'progress_without_reply', partial: 'unanswered_inbound_messages', split: 'unanswered_inbound_messages', rejected: 'message_delivery_failed:recipient_reply_required' } as const
    expect(requests).toContainEqual({ path: '/complete', body: replyStatus === 'delivered' || replyStatus === 'unsupported' || replyStatus === 'suppressed'
      ? { status: 'completed', consumedArrivals: [1] }
      : { status: 'failed', error: errors[replyStatus], consumedArrivals: replyStatus === 'split' ? [1] : [] } })
    expect(requests.map(({ path }) => path)).not.toContain('/unused-mcp')
  } finally {
    await transport.stop(true)
  }
})
