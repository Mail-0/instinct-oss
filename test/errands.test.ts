import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { toBubbles } from '../src/errands'
import { createState } from '../src/state'

const sender = '+12025550123'
const options = { toolCallId: 'test', messages: [], context: {} }

test('a background errand texts its result once and is recorded with the send outcome', async () => {
  const sent: { id: string; text: string }[] = []
  const state = createState(':memory:', async ({ id, text }) => {
    sent.push({ id, text })
    return { status: 'accepted' }
  }, async ({ request }) => ['pick for ' + request, 'https://example.com/a'])
  try {
    const started = state.errands!.start(sender, 'compare three florists')
    expect(started.started).toBe(true)
    await state.runErrands()
    await state.runErrands()
    expect(sent.map(({ text }) => text)).toEqual(['pick for compare three florists', 'https://example.com/a'])
    expect(new Set(sent.map(({ id }) => id)).size).toBe(2)
    const [errand] = await state.tools(sender).list_errands!.execute!({}, options) as { status: string; result: string }[]
    expect(errand!.status).toBe('done')
    expect(JSON.parse(errand!.result).send).toEqual(['accepted', 'accepted'])
    expect(state.history.load(sender).at(-1)).toEqual({ role: 'assistant', content: 'pick for compare three florists\nhttps://example.com/a' })
  } finally {
    state.close()
  }
})

test('a cancelled errand sends nothing and a failed one says so', async () => {
  const sent: string[] = []
  let release = () => {}
  const state = createState(':memory:', async ({ text }) => {
    sent.push(text)
    return { status: 'accepted' }
  }, ({ request }, signal) => request === 'slow job that gets cancelled'
    ? new Promise((resolve, reject) => {
      release = () => resolve(['late result'])
      signal.addEventListener('abort', () => reject(new Error('aborted')))
    })
    : Promise.reject(new Error('model down')))
  try {
    const tools = state.tools(sender)
    const { id } = state.errands!.start(sender, 'slow job that gets cancelled')
    const run = state.runErrands()
    expect(await tools.cancel_errand!.execute!({ id: id! }, options)).toEqual({ cancelled: true })
    release()
    await run
    expect(sent).toEqual([])
    state.errands!.start(sender, 'job the model cannot finish')
    await state.runErrands()
    expect(sent).toEqual(["couldn't finish this one: job the model cannot finish"])
    const rows = await tools.list_errands!.execute!({}, options) as { status: string; result: string | null }[]
    expect(rows.map(({ status }) => status).sort()).toEqual(['cancelled', 'failed'])
    // Kept with the result, so a restart cannot turn the failure into a finished errand.
    expect(JSON.parse(rows.find(({ status }) => status === 'failed')!.result!).failed).toBe(true)
  } finally {
    state.close()
  }
})

test('errands are capped per contact and resume after a restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'instinct-test-'))
  const path = join(dir, 'state.sqlite')
  const sent: string[] = []
  const send = async ({ text }: { text: string }) => {
    sent.push(text)
    return { status: 'accepted' as const }
  }
  const first = createState(path, send, () => new Promise(() => {}))
  for (let i = 0; i < 3; i++) expect(first.errands!.start(sender, 'errand number ' + i).started).toBe(true)
  expect(first.errands!.start(sender, 'one too many').started).toBe(false)
  void first.runErrands()
  first.close()
  const reopened = createState(path, send, async ({ request }) => [request])
  try {
    for (let i = 0; i < 3; i++) await reopened.runErrands()
    expect(sent).toEqual(['errand number 0', 'errand number 1', 'errand number 2'])
  } finally {
    reopened.close()
    rmSync(dir, { recursive: true })
  }
})

test('conversation history survives a restart as text only', () => {
  const dir = mkdtempSync(join(tmpdir(), 'instinct-test-'))
  const path = join(dir, 'state.sqlite')
  const first = createState(path)
  first.history.save(sender, [
    { role: 'user', content: [{ type: 'text', text: 'what does this sign say' }, { type: 'image', image: new Uint8Array([1, 2, 3]) }] },
    { role: 'assistant', content: 'no parking after 6 PM' },
  ])
  first.close()
  const reopened = createState(path)
  try {
    expect(reopened.history.load(sender)).toEqual([
      { role: 'user', content: 'what does this sign say' },
      { role: 'assistant', content: 'no parking after 6 PM' },
    ])
    expect(reopened.history.load('+12025550124')).toEqual([])
  } finally {
    reopened.close()
    rmSync(dir, { recursive: true })
  }
})

test('errand results become short bubbles with only searched links', () => {
  expect(toBubbles(
    '**Farmgirl** peonies \u2014 $64 delivered Saturday. https://evil.example/x\n\nUrbanStems is $79.\n\nhttps://farmgirlflowers.com/peonies',
    ['https://farmgirlflowers.com/peonies'],
  )).toEqual(['Farmgirl peonies, $64 delivered Saturday.', 'UrbanStems is $79.', 'https://farmgirlflowers.com/peonies'])
})

test('checks in once on an unanswered errand, in daytime only, and never after they replied', async () => {
  const sent: string[] = []
  const state = createState(':memory:', async ({ text }) => {
    sent.push(text)
    return { status: 'accepted' }
  }, async () => ['Trello fits five people'], { timeZone: 'UTC', write: async ({ request }) => 'did you set up ' + request + '?' })
  try {
    state.history.save(sender, [{ role: 'user', content: 'compare' }])
    state.errands!.start(sender, 'trello')
    await state.runErrands()
    sent.length = 0
    const done = Date.now()
    const at = (hoursLater: number, hour: number) => new Date(done + hoursLater * 3_600_000).setUTCHours(hour, 0, 0, 0)

    await state.runFollowUps(done + 3_600_000)
    await state.runFollowUps(at(30, 3))
    await state.runFollowUps(at(30, 22))
    expect(sent).toEqual([])
    await state.runFollowUps(at(30, 12))
    await state.runFollowUps(at(31, 13))
    expect(sent).toEqual(['did you set up trello?'])
    expect(state.history.load(sender).at(-1)).toEqual({ role: 'assistant', content: 'did you set up trello?' })

    state.errands!.start(sender, 'asana')
    await state.runErrands()
    await Bun.sleep(5)
    state.history.save(sender, [...state.history.load(sender), { role: 'user', content: 'thanks, going with trello' }])
    sent.length = 0
    await state.runFollowUps(at(30, 12))
    expect(sent).toEqual([])
  } finally {
    state.close()
  }
})

test('a corrected note keeps its last value, and forget erases the chat and then everything', async () => {
  const state = createState(':memory:', async () => ({ status: 'accepted' }), async () => ['done'])
  try {
    const tools = state.tools(sender)
    await tools.save_note.execute!({ key: 'seat', value: 'window' }, options)
    expect(await tools.save_note.execute!({ key: 'seat', value: 'aisle' }, options)).toEqual({ saved: true, previous: 'window' })
    expect(await tools.list_notes.execute!({}, options)).toMatchObject([{ key: 'seat', value: 'aisle', previous: 'window' }])

    state.history.save(sender, [{ role: 'user', content: 'my landlord is being awful' }])
    state.history.save('+12025550199', [{ role: 'user', content: 'someone else' }])
    await tools.forget.execute!({ scope: 'chat' }, options)
    state.history.save(sender, [{ role: 'user', content: 'my landlord is being awful' }, { role: 'user', content: 'forget that' }])
    expect(state.history.load(sender)).toEqual([])
    expect(await tools.list_notes.execute!({}, options)).toEqual([])
    state.history.save(sender, [{ role: 'user', content: 'hi again' }])
    expect(state.history.load(sender)).toHaveLength(1)

    state.errands!.start(sender, 'compare three florists')
    await tools.forget.execute!({ scope: 'everything' }, options)
    expect(await tools.list_notes.execute!({}, options)).toEqual([])
    expect(await tools.list_errands!.execute!({}, options)).toEqual([])
    expect(state.history.load('+12025550199')).toHaveLength(1)
  } finally {
    state.close()
  }
})

test('a cancel during the send stops the rest, and a result the line refuses is not recorded as sent', async () => {
  let cancel = async () => {}
  const sent: string[] = []
  const state = createState(':memory:', async ({ text }) => {
    sent.push(text)
    await cancel()
    return { status: text === 'refused' ? 'failed' : 'accepted' }
  }, async ({ request }) => request === 'refused' ? ['refused', 'never tried'] : ['first', 'second'],
  { timeZone: 'UTC', write: async () => 'still want it?' })
  try {
    const tools = state.tools(sender)
    const { id } = state.errands!.start(sender, 'two bubbles')
    cancel = async () => void await tools.cancel_errand!.execute!({ id: id! }, options)
    await state.runErrands()
    expect(sent).toEqual(['first'])
    cancel = async () => {}
    state.errands!.start(sender, 'refused')
    await state.runErrands()
    const rows = await tools.list_errands!.execute!({}, options) as { request: string; status: string }[]
    expect(Object.fromEntries(rows.map(({ request, status }) => [request, status]))).toEqual({ 'two bubbles': 'cancelled', refused: 'failed' })
    expect((rows as unknown as { result: string }[]).map(({ result }) => JSON.parse(result).send).sort()).toEqual([['accepted'], ['failed']])
    expect(state.history.load(sender)).toEqual([{ role: 'assistant', content: 'first' }])
    sent.length = 0
    await state.runFollowUps(new Date(Date.now() + 30 * 3_600_000).setUTCHours(12, 0, 0, 0))
    expect(sent).toEqual([])
  } finally {
    state.close()
  }
})

test('an errand that finishes during a turn is kept by that turn, unless the turn forgot the chat', async () => {
  const state = createState(':memory:', async () => ({ status: 'accepted' }), async ({ request }) => ['result of ' + request])
  try {
    const turn = [{ role: 'user' as const, content: 'quick question' }]
    state.history.save(sender, turn)
    const loaded = state.history.load(sender)
    state.errands!.start(sender, 'florists')
    await state.runErrands()
    state.history.save(sender, [...loaded, { role: 'assistant', content: 'quick answer' }])
    expect(state.history.load(sender).map(({ content }) => content)).toEqual(['quick question', 'quick answer', 'result of florists'])

    const again = state.history.load(sender)
    state.errands!.start(sender, 'bakeries')
    await state.tools(sender).forget.execute!({ scope: 'chat' }, options)
    await state.runErrands()
    state.history.save(sender, [...again, { role: 'user', content: 'forget this chat' }])
    expect(state.history.load(sender)).toEqual([])
  } finally {
    state.close()
  }
})

test('a second errand result does not count as an answer to the first', async () => {
  const sent: string[] = []
  const state = createState(':memory:', async ({ text }) => {
    sent.push(text)
    return { status: 'accepted' }
  }, async ({ request }) => [request + ' done'], { timeZone: 'UTC', write: async ({ request }) => 'still want ' + request + '?' })
  try {
    state.errands!.start(sender, 'trello')
    await state.runErrands()
    await Bun.sleep(5)
    state.errands!.start(sender, 'asana')
    await state.runErrands()
    sent.length = 0
    const noon = new Date(Date.now() + 30 * 3_600_000).setUTCHours(12, 0, 0, 0)
    await state.runFollowUps(noon)
    await state.runFollowUps(noon)
    expect(sent.sort()).toEqual(['still want asana?', 'still want trello?'])
    // Neither check-in pushed the other past its window.
    await state.runFollowUps(new Date(noon + 24 * 3_600_000).setUTCHours(12, 0, 0, 0))
    expect(sent).toHaveLength(2)
  } finally {
    state.close()
  }
})

test('a restart during delivery sends the text it already wrote', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'instinct-test-'))
  const path = join(dir, 'state.sqlite')
  const first = createState(path, () => new Promise(() => {}), async () => ['written before the restart'])
  first.errands!.start(sender, 'florists')
  void first.runErrands()
  await Bun.sleep(5)
  const sent: { id: string; text: string }[] = []
  const reopened = createState(path, async ({ id, text }) => {
    sent.push({ id, text })
    return { status: 'accepted' }
  }, async () => ['written again'])
  try {
    await reopened.runErrands()
    expect(sent.map(({ text }) => text)).toEqual(['written before the restart'])
  } finally {
    first.close()
    reopened.close()
    rmSync(dir, { recursive: true })
  }
})

test('a restart while saying an errand failed keeps it failed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'instinct-test-'))
  const path = join(dir, 'state.sqlite')
  const first = createState(path, () => new Promise(() => {}), async () => [])
  first.errands!.start(sender, 'florists')
  void first.runErrands()
  await Bun.sleep(5)
  const reopened = createState(path, async () => ({ status: 'accepted' }), async () => ['written again'])
  try {
    await reopened.runErrands()
    const rows = await reopened.tools(sender).list_errands!.execute!({}, options) as { status: string }[]
    expect(rows.map(({ status }) => status)).toEqual(['failed'])
  } finally {
    first.close()
    reopened.close()
    rmSync(dir, { recursive: true })
  }
})

test('forgetting everything also erases past reminder texts, and a result in another script is kept', async () => {
  let forgetNow = async () => {}
  const state = createState(':memory:', async () => {
    await forgetNow()
    return { status: 'accepted' }
  })
  try {
    const tools = state.tools(sender)
    await tools.schedule_reminder!.execute!({ at: new Date(Date.now() + 60_000).toISOString(), text: 'call the clinic' }, options)
    await state.deliverDue(Date.now() + 120_000)
    expect(await tools.list_reminder_receipts!.execute!({}, options)).toHaveLength(1)
    await tools.forget.execute!({ scope: 'everything' }, options)
    expect(await tools.list_reminder_receipts!.execute!({}, options)).toEqual([])
    await tools.schedule_reminder!.execute!({ at: new Date(Date.now() + 60_000).toISOString(), text: 'call the dentist' }, options)
    forgetNow = async () => void await tools.forget.execute!({ scope: 'everything' }, options)
    await state.deliverDue(Date.now() + 120_000)
    expect(await tools.list_reminder_receipts!.execute!({}, options)).toEqual([])
    expect(toBubbles('はい、土曜日に届きます。')).toEqual(['はい、土曜日に届きます。'])
  } finally {
    state.close()
  }
})
