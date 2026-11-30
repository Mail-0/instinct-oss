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
    const rows = await tools.list_errands!.execute!({}, options) as { status: string }[]
    expect(rows.map(({ status }) => status).sort()).toEqual(['cancelled', 'failed'])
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
