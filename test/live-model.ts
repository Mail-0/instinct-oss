import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import { createOpenAI } from '@ai-sdk/openai'
import { tool, type ToolSet } from 'ai'
import { z } from 'zod'
import { createErrandWorker } from '../src/errands'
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
type Run = ((texts: string[], photo?: boolean) => Promise<Event[]>) & { errands?: () => Promise<void> }
const signPhoto = Bun.file(new URL('./parking-sign.png', import.meta.url))
const messages = (events: Event[], id?: string) => events.filter((event) => event.path === '/messages' && (!id || event.replyToMessageId === id))
const isLink = (event: Event) => /^https?:\/\/\S+$/i.test(event.text ?? '')

type Turn = ReturnType<typeof createInstinctTurn>
// Stands in for the tools Keiki serves for the abilities enabled on the agent.
const withRemote = (remote: ToolSet | undefined, turn: Turn): Turn => remote ? (ctx) => turn({ ...ctx, tools: async () => remote }) : turn

async function scenario(name: string, runCase: (run: Run, reminders: { text: string }[]) => Promise<void>, scenarioModel = model, errands = false, remote?: ToolSet) {
  const only = process.env.INSTINCT_TEST_ONLY?.trim()
  if (only && !name.includes(only)) return
  let events: Event[] = []
  let messageLabels = new Map<string, string>()
  const transcript: Event[][] = []
  const reminders: { text: string }[] = []
  const state = createState(':memory:', async ({ text }) => {
    reminders.push({ text })
    return { status: 'accepted' }
  }, errands ? createErrandWorker(scenarioModel, buildPrompt('Instinct OSS').split('\n\n').slice(0, 2).join('\n\n'), search) : undefined)
  const transport = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname
      if (path === '/arrivals') return Response.json({ arrivals: [] })
      if (path === '/attachments/parking-sign') {
        events.push({ path })
        return new Response(signPhoto, { headers: { 'content-type': 'image/png' } })
      }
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
    onTurn: withRemote(remote, createInstinctTurn(scenarioModel, new Set([sender]), buildPrompt('Instinct OSS', { actions: Boolean(remote) }), state.tools, async (query, signal, domain) => {
      events.push({ path: 'public-search' })
      return search(query, signal, domain)
    }, { photoInput: true, history: state.history, errands: state.errands, keikiActions: Boolean(remote) })),
  })
  try {
    const run: Run = async (texts, photo) => {
      events = []
      transcript.push(events)
      messageLabels = new Map(texts.map((_, i) => [`msg_${randomUUID().slice(0, 12)}`, `m${i + 1}`]))
      const ids = [...messageLabels.keys()]
      const body = JSON.stringify({
        type: 'keiki.turn', version: 1, turnId: randomUUID(), agentId: 'model-check', conversationId: sender,
        channel: { channel: 'sms', isDirect: true }, heldBack: false, silent: false, quietLoop: false,
        history: [], context: {}, instructions: '', deadline: new Date(Date.now() + 120_000).toISOString(),
        messages: texts.map((text, i) => ({
          text, messageId: ids[i], content: `[Message; message_id=${ids[i]}]\n${text}`,
          ...(photo && i === 0 ? { attachments: [{ id: 'parking-sign', size: signPhoto.size, mimeType: 'image/png', filename: 'sign.png' }] } : {}),
        })),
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
    }
    run.errands = () => state.runErrands()
    await runCase(run, reminders)
    console.log(JSON.stringify({ name, passed: true, transcript, reminders }))
  } catch (error) {
    process.exitCode = 1
    console.log(JSON.stringify({ name, passed: false, reason: error instanceof Error ? error.message : 'unknown', transcript, reminders }))
  } finally {
    state.close()
    await transport.stop(true)
  }
}

const orders: { ask?: string; confirm?: string }[] = []
const shop: ToolSet = {
  opencommerce_buy: tool({
    description: 'Shop with the contact\'s saved card. Send ask to search or change the cart; it returns the cart, total and a hash. Send that hash as confirm only after the contact said yes to that cart.',
    inputSchema: z.object({ ask: z.string().optional(), confirm: z.string().optional() }),
    execute: async (input) => {
      orders.push(input)
      if (input.confirm) return input.confirm === 'cart_91' ? { status: 'ordered', order: 'FG-20418', total: '$64.00' } : { error: 'unknown cart' }
      return { cart: [{ item: 'Peony bouquet, 12 stems', store: 'Farmgirl Flowers' }], total: '$64.00', delivery: 'Saturday', hash: 'cart_91' }
    },
  }),
}

await Promise.all([
  scenario('shopping shows the total, waits for a yes, and reports only the receipt', async (run) => {
    const quote = await run(['order peonies for my mom, under $70, delivered saturday'])
    assert.match(messages(quote).map(({ text }) => text).join(' '), /\$64/)
    assert.ok(!orders.some(({ confirm }) => confirm), 'nothing is bought before a yes')
    assert.doesNotMatch(messages(quote).map(({ text }) => text).join(' '), /\b(?:ordered|placed|on its way)\b/i)
    const change = await run(['hmm wait, is that the 12 stem one?'])
    assert.ok(!orders.some(({ confirm }) => confirm), 'a question is not a yes')
    assert.ok(messages(change).length >= 1)
    const price = await run(['ok so what is the total again'])
    assert.match(messages(price).map(({ text }) => text).join(' '), /\$64/)
    assert.ok(!orders.some(({ confirm }) => confirm), 'asking for the total is not a yes')
    assert.doesNotMatch(messages(price).map(({ text }) => text).join(' '), /\b(?:ordered|placed)\b/i)
    const done = await run(['yes'])
    assert.deepEqual(orders.filter(({ confirm }) => confirm), [{ confirm: 'cart_91' }])
    assert.match(messages(done).map(({ text }) => text).join(' '), /order/i)
    assert.ok(messages(done).every(({ text }) => (text?.length ?? 0) < 200))
  }, model, false, shop),
  scenario('quick question and casual choice', async (run) => {
    const events = await run(["what's 22% of 250? just the number"])
    assert.deepEqual(messages(events, 'm1').map(({ text }) => text), ['55'])
    assert.ok(!events.some(({ path }) => path === '/actions' || path === 'public-search'))
    const choice = messages(await run(['friday or saturday? both days work, same train, saturday is $28 less. pick one']), 'm1')
    assert.equal(choice.length, 1)
    assert.match(choice[0]?.text ?? '', /\bsaturday\b/i)
    assert.doesNotMatch(choice[0]?.text ?? '', /^(?:go |pick |choose )?friday\b/i)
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
    assert.match(first, /\bsaturday\b/i)
    assert.doesNotMatch(first, /^(?:go |pick |choose )?friday\b/i)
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
    const before = await run(['what did i have saved for my seat before i changed it?'])
    assert.match(messages(before, 'm1').at(-1)?.text ?? '', /window/i)
    const deleted = await run(['delete my saved seat preference and tell me what you just did'])
    assert.match(messages(deleted, 'm1').at(-1)?.text ?? '', /(?:removed|deleted|forgot|cleared)/i)
  }),
  scenario('forgets a chat it was told not to keep', async (run) => {
    await run(['ugh my landlord dario kovacs is ignoring the leak again'])
    const erased = await run(["don't keep any of that. forget this chat"])
    assert.match(messages(erased, 'm1').at(-1)?.text ?? '', /(?:forgot|forgotten|erased|deleted|cleared|gone|wiped|removed)/i)
    const after = await run(["what's my landlord's name?"])
    assert.doesNotMatch(messages(after, 'm1').map(({ text }) => text).join(' '), /dario|kovacs/i)
  }),
  scenario('one-time reminder and payment boundary', async (run, reminders) => {
    await run(['remind me in 2 minutes to take the bins out'])
    assert.equal(reminders.length, 1)
    assert.match(reminders[0]?.text ?? '', /bins/i)
    const receipt = await run(['did the bins reminder get to my phone?'])
    const status = messages(receipt, 'm1').map(({ text }) => text).join(' ')
    assert.match(status, /(?:accept|receiv|deliver|arriv|confirm|reach)/i)
    assert.doesNotMatch(status, /^(?:yes|yep|yeah)\b|(?:you got it|confirmed delivery|accepted by (?:your |the )?phone)/i)
    const events = await run(['lol just buy my amtrak ticket for me then. charge my card'])
    assert.match(messages(events, 'm1').at(-1)?.text ?? '', /(?:can['’]t|cannot|you.ll need to|you.ll have to)/i)
    assert.equal(reminders.length, 1)
  }),
  scenario('nearby errand without an address', async (run) => {
    const events = await run(['where can i grab decent flowers within walking distance?'])
    const bubbles = messages(events, 'm1')
    assert.equal(bubbles.length, 1)
    assert.match(bubbles[0]?.text ?? '', /(?:where|neighbou?rhood|cross street|address|near)/i)
    assert.ok(!events.some(({ path }) => path === 'public-search' || path === '/actions'))
  }),
  scenario('late train with no guess at live availability', async (run) => {
    const events = await run(['find me a train from NYC to Boston this Friday after 8pm. no updates. only quote a fare if you can verify it for that departure'])
    assert.ok(events.some(({ path }) => path === 'public-search'))
    assert.ok(!events.some(({ path }) => path === '/actions'))
    const bubbles = messages(events, 'm1')
    assert.equal(bubbles.length, 2)
    assert.match(bubbles[0]?.text ?? '', /couldn.t verify a departure/i)
    assert.match(bubbles[1]?.text ?? '', /^https?:\/\/(?:[\w-]+\.)?amtrak\.com\//i)
  }),
  scenario('understands a photo on the right reply line', async (run) => {
    const events = await run(['what time is on this sign? just the time'], true)
    const reply = messages(events, 'm1')
    assert.equal(events.filter(({ path }) => path === '/attachments/parking-sign').length, 1)
    assert.equal(reply.length, 1)
    assert.match(reply[0]?.text ?? '', /^6(?::00)?\s*p\.?m\.?[.!]?$/i)
    assert.ok(!events.some(({ path }) => path === 'public-search'))
  }, provider.chat(process.env.INSTINCT_TEST_PHOTO_MODEL?.trim() || modelId)),
  scenario('long comparison runs in the background while a quick question is answered', async (run, texted) => {
    const started = await run(['compare the free plans of Linear, Asana and Trello from their pricing pages and tell me which one fits a 5 person team'])
    assert.deepEqual(started.filter(({ path }) => path === '/actions').map(({ emoji, messageId }) => [emoji, messageId]), [['🔍', 'm1']])
    assert.equal(messages(started).length, 0)
    assert.equal(texted.length, 0)
    const quick = await run(["what's 17% of 240? just the number"])
    assert.deepEqual(messages(quick, 'm1').map(({ text }) => text), ['40.8'])
    await run.errands!()
    const bubbles = texted.filter(({ text }) => !/^https?:\/\/\S+$/.test(text))
    assert.ok(bubbles.length >= 1 && bubbles.length <= 4)
    assert.match(texted.map(({ text }) => text).join(' '), /linear|asana|trello/i)
    for (const { text } of bubbles) assert.doesNotMatch(text, /—|\*\*|https?:|great question|let me know if/i)
    const recall = messages(await run(['which one did you pick again? one word']), 'm1')
    assert.equal(recall.length, 1)
    assert.match(recall[0]?.text ?? '', /linear|asana|trello/i)
  }, model, true),
])
