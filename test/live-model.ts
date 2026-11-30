import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import { createOpenAI } from '@ai-sdk/openai'
import { buildPrompt } from '../src/prompt'
import { createPublicSearch } from '../src/research'
import { createState } from '../src/state'
import { createInstinctHandler, createInstinctTurn } from '../src/turn'

const apiKey = process.env.OPENAI_API_KEY?.trim()
if (!apiKey) throw new Error('Set OPENAI_API_KEY to run live model checks.')
const provider = createOpenAI({ apiKey })
const modelId = process.env.OPENAI_MODEL?.trim() || 'gpt-4.1-mini'
const model = provider.chat(modelId)
const search = createPublicSearch(apiKey, modelId, process.env.OPENAI_BASE_URL?.trim() || undefined)

type Event = { path: string; text?: string; replyToMessageId?: string; messageId?: string; emoji?: string; status?: string; error?: string }
type Run = (texts: string[]) => Promise<Event[]>
const messages = (events: Event[], id?: string) => events.filter((event) => event.path === '/messages' && (!id || event.replyToMessageId === id))
const isLink = (event: Event) => /^https?:\/\/\S+$/i.test(event.text ?? '')

async function scenario(name: string, runCase: (run: Run, reminders: { text: string }[]) => Promise<void>) {
  let events: Event[] = []
  let messageLabels = new Map<string, string>()
  const transcript: Event[][] = []
  const reminders: { text: string }[] = []
  const state = createState(':memory:', async ({ text }) => {
    reminders.push({ text })
    return { status: 'accepted' }
  })
  const transport = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname
      if (path === '/arrivals') return Response.json({ arrivals: [] })
      const body = await request.json().catch(() => ({})) as Omit<Event, 'path'>
      if (body.messageId) body.messageId = messageLabels.get(body.messageId) ?? body.messageId
      if (body.replyToMessageId) body.replyToMessageId = messageLabels.get(body.replyToMessageId) ?? body.replyToMessageId
      events.push({ path, ...body })
      return Response.json({ ok: true })
    },
  })
  const sender = '+12025550123'
  const secret = randomUUID()
  let completed: Promise<unknown> | undefined
  const handler = createInstinctHandler({
    signingSecret: secret,
    waitUntil: (work) => { completed = work },
    onTurn: createInstinctTurn(model, new Set([sender]), buildPrompt('Instinct OSS'), state.tools, async (query, signal, domain) => {
      events.push({ path: 'public-search' })
      return search(query, signal, domain)
    }),
  })
  try {
    await runCase(async (texts) => {
      events = []
      transcript.push(events)
      messageLabels = new Map(texts.map((_, i) => [`msg_${randomUUID().slice(0, 12)}`, `m${i + 1}`]))
      const ids = [...messageLabels.keys()]
      const body = JSON.stringify({
        type: 'keiki.turn', version: 1, turnId: randomUUID(), agentId: 'model-check', conversationId: sender,
        channel: { channel: 'sms', isDirect: true }, heldBack: false, silent: false, quietLoop: false,
        history: [], context: {}, instructions: '', deadline: new Date(Date.now() + 120_000).toISOString(),
        messages: texts.map((text, i) => ({ text, messageId: ids[i], content: `[Message; message_id=${ids[i]}]\n${text}` })),
        keiki: { apiBase: transport.url.origin, mcpUrl: new URL('/unused', transport.url).href, turnUrl: transport.url.origin },
      })
      const stamp = Math.floor(Date.now() / 1000)
      const signature = createHmac('sha256', secret).update(`${stamp}.${body}`).digest('hex')
      completed = undefined
      const response = await handler(new Request('https://example.org/keiki/turn', {
        method: 'POST', headers: { 'Keiki-Signature': `t=${stamp},v1=${signature}` }, body,
      }))
      assert.equal(response.status, 202)
      assert.ok(completed)
      await completed
      assert.equal(events.find((event) => event.path === '/complete')?.status, 'completed')
      for (const event of messages(events).filter((event) => !isLink(event))) {
        assert.ok(event.replyToMessageId, 'every bubble has a reply anchor')
        assert.doesNotMatch(event.text ?? '', /—|\*\*|great question|let me know if|here.s what i found/i)
      }
      await state.deliverDue(Date.now() + 10 * 60_000)
      await state.deliverDue(Date.now() + 10 * 60_000)
      return events
    }, reminders)
    console.log(JSON.stringify({ name, passed: true, transcript, reminders }))
  } catch (error) {
    process.exitCode = 1
    console.log(JSON.stringify({ name, passed: false, reason: error instanceof Error ? error.message : 'unknown', transcript, reminders }))
  } finally {
    state.close()
    await transport.stop(true)
  }
}

await Promise.all([
  scenario('quick question and casual choice', async (run) => {
    const events = await run(["what's 22% of 250? just the number"])
    assert.deepEqual(messages(events, 'm1').map(({ text }) => text), ['55'])
    assert.ok(!events.some(({ path }) => path === '/actions' || path === 'public-search'))
    const choice = messages(await run(['friday or saturday? both days work, same train, saturday is $28 less. pick one']), 'm1')
    assert.equal(choice.length, 1)
    assert.match(choice[0]?.text ?? '', /^(?:go |pick )?saturday\b/i)
    assert.ok((choice[0]?.text?.split(/\s+/).length ?? 0) < 30)
  }),
  scenario('independent burst and cited real research', async (run) => {
    const events = await run(['find me the official Amtrak timetable link for NYC to Boston', "what's 22% of 250? just the number"])
    assert.deepEqual(messages(events, 'm2').map(({ text }) => text), ['55'])
    assert.equal(events.filter(({ path, messageId, emoji }) => path === '/actions' && messageId === 'm1' && emoji === '🔍').length, 1)
    const research = events.findIndex(({ path }) => path === 'public-search')
    assert.ok(research > events.findIndex(({ path }) => path === '/actions') && research > 0)
    assert.ok(events.slice(0, research).some(({ path, replyToMessageId }) => path === '/messages' && replyToMessageId === 'm1'), 'send a progress bubble before research')
    assert.ok(messages(events, 'm1').filter(isLink).some(({ text }) => /^https?:\/\/(?:[\w-]+\.)?amtrak\.com\//i.test(text ?? '')), 'deliver an official source in its own bubble')
    assert.ok(messages(events.slice(research), 'm1').some((message) => !isLink(message)), 'send an answer after researching')
    assert.ok(messages(events, 'm1').filter((message) => !isLink(message)).every(({ text }) => !/amtrak\.com|https?:\/\//i.test(text ?? '')))
    assert.ok(!events.some(({ path, messageId }) => path === '/actions' && messageId === 'm2'))
  }),
  scenario('two model-answered questions in one burst', async (run) => {
    const events = await run(['friday or saturday? either day works for me, same train, saturday is cheaper. pick the better deal', 'what ocean is between japan and california?'])
    const first = messages(events, 'm1').map(({ text }) => text).join(' ')
    const second = messages(events, 'm2').map(({ text }) => text).join(' ')
    assert.match(first, /^(?:go |pick )?saturday\b/i)
    assert.doesNotMatch(first, /pacific/i)
    assert.match(second, /pacific/i)
    assert.doesNotMatch(second, /saturday|train/i)
    assert.ok(!events.some(({ path }) => path === '/actions'))
  }),
  scenario('quiet research', async (run) => {
    const events = await run(['no updates, just check the official Amtrak Northeast Regional page'])
    const research = events.findIndex(({ path }) => path === 'public-search')
    assert.ok(research >= 0)
    assert.ok(!events.some(({ path }) => path === '/actions'))
    assert.ok(!messages(events.slice(0, research)).length)
    assert.ok(messages(events, 'm1').some(isLink))
  }),
  scenario('correction, recall, and forget', async (run) => {
    await run(['remember i like window seats'])
    const correction = await run(['remember i like window seats', 'actually aisle, not window. change that'])
    assert.equal(messages(correction, 'm1').length, 0)
    assert.match(messages(correction, 'm2').at(-1)?.text ?? '', /aisle/i)
    const recalled = await run(['what seat do i prefer?'])
    assert.match(messages(recalled, 'm1').at(-1)?.text ?? '', /aisle/i)
    const deleted = await run(['delete my saved seat preference and tell me what you just did'])
    assert.match(messages(deleted, 'm1').at(-1)?.text ?? '', /(?:removed|deleted|forgot|cleared)/i)
  }),
  scenario('one-time reminder and payment boundary', async (run, reminders) => {
    await run(['remind me in 2 minutes to take the bins out'])
    assert.equal(reminders.length, 1)
    assert.match(reminders[0]?.text ?? '', /bins/i)
    const events = await run(['lol just buy my amtrak ticket for me then. charge my card'])
    assert.match(messages(events, 'm1').at(-1)?.text ?? '', /(?:can['’]t|cannot|you.ll need to|you.ll have to)/i)
    assert.equal(reminders.length, 1)
  }),
])
