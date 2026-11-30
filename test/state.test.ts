import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createReminderSender, createState } from '../src/state'

const sender = '+12025550123'
const other = '+12025550124'
const options = { toolCallId: 'test', messages: [], context: {} }

test('notes persist on the operator’s disk and stay scoped to a contact', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'instinct-test-'))
  const path = join(dir, 'state.sqlite')
  const first = createState(path)
  try {
    const tools = first.tools(sender)
    await tools.save_note.execute!({ key: 'seat', value: 'window' }, options)
    await tools.save_note.execute!({ key: 'seat', value: 'aisle' }, options)
  } finally {
    first.close()
  }
  const reopened = createState(path)
  try {
    expect(await reopened.tools(other).list_notes.execute!({}, options)).toEqual([])
    expect(await reopened.tools(sender).list_notes.execute!({}, options)).toEqual([{ key: 'seat', value: 'aisle' }])
    await reopened.tools(sender).remove_note.execute!({ key: 'seat' }, options)
    expect(await reopened.tools(sender).list_notes.execute!({}, options)).toEqual([])
  } finally {
    reopened.close()
    rmSync(dir, { recursive: true })
  }
})

test('local reminders are sent once and closed errands are skipped', async () => {
  const sent: string[] = []
  const state = createState(':memory:', async ({ text }) => {
    sent.push(text)
    return 'accepted'
  })
  try {
    const tools = state.tools(sender)
    const due = Date.now() + 60_000
    const at = new Date(due).toISOString()
    await tools.save_note.execute!({ key: 'train', value: 'open' }, options)
    const reminder = { at, text: 'Call the dentist.' }
    await tools.schedule_reminder!.execute!(reminder, options)
    await tools.schedule_reminder!.execute!(reminder, options)
    await tools.schedule_reminder!.execute!({ at, text: 'Check train.', only_if_note_exists: 'train' }, options)
    await tools.remove_note.execute!({ key: 'train' }, options)
    await tools.save_note.execute!({ key: 'train', value: 'a new trip' }, options)
    await state.deliverDue(due - 1)
    expect(sent).toEqual([])
    for (let i = 0; i < 3; i++) await state.deliverDue(due)
    expect(sent).toEqual(['Call the dentist.'])
    expect(await tools.list_reminders!.execute!({}, options)).toEqual([])
  } finally {
    state.close()
  }
})

test('saved notes and reminders have more pages and the next due reminder can be cancelled', async () => {
  const state = createState(':memory:', async () => 'accepted')
  try {
    const tools = state.tools(sender)
    for (let i = 0; i <= 50; i++) {
      await tools.save_note.execute!({ key: `note-${i.toString().padStart(2, '0')}`, value: 'open' }, options)
    }
    expect(await tools.list_notes.execute!({}, options)).toHaveLength(50)
    expect(await tools.list_notes.execute!({ offset: 50 }, options)).toEqual([{ key: 'note-50', value: 'open' }])

    const start = Date.now() + 60_000
    const boundaryDue = start + 19_000
    const boundaryIds: string[] = []
    for (let i = 0; i <= 20; i++) {
      const due = Math.min(start + i * 1000, boundaryDue)
      const { id } = await tools.schedule_reminder!.execute!({ at: new Date(due).toISOString(), text: `Errand ${i}` }, options) as { id: string }
      if (due === boundaryDue) boundaryIds.push(id)
    }
    const [firstId, nextId] = boundaryIds.sort()
    const first = await tools.list_reminders!.execute!({}, options) as { id: string; due: number }[]
    expect(first).toHaveLength(20)
    expect(first[0]?.due).toBe(start)
    const last = first[19]!
    expect(last).toMatchObject({ id: firstId, due: boundaryDue })
    const next = { after: { due: last.due, id: last.id } }
    const lastPage = [expect.objectContaining({ id: nextId, due: boundaryDue })]
    expect(await tools.list_reminders!.execute!(next, options)).toEqual(lastPage)
    const otherTools = state.tools(other)
    const { id: foreignId } = await otherTools.schedule_reminder!.execute!({ at: new Date(start).toISOString(), text: 'Other reminder' }, options) as { id: string }
    expect(await tools.cancel_reminders!.execute!({ ids: [...first.map(({ id }) => id), foreignId].slice(1) }, options)).toEqual({ cancelled: 19 })
    expect(await tools.cancel_reminders!.execute!({ ids: [first[0]!.id] }, options)).toEqual({ cancelled: 1 })
    expect(await tools.list_reminders!.execute!(next, options)).toEqual(lastPage)
    expect(await otherTools.list_reminders!.execute!({}, options)).toEqual([expect.objectContaining({ id: foreignId })])
  } finally {
    state.close()
  }
})

test('reminder delivery reuses one send key and ignores numbers removed from the allowlist', async () => {
  const calls: Array<{ key: string | null; body: unknown }> = []
  const mockFetch: typeof fetch = Object.assign(async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    expect(String(url)).toBe('https://onkeiki.com/api/v1/developer/messaging/messages')
    calls.push({ key: new Headers(init?.headers).get('Idempotency-Key'), body: JSON.parse(String(init?.body)) })
    return calls.length === 1
      ? Response.json({ status: 'delivery_unknown' }, { status: 202 })
      : Response.json({ status: 'accepted' }, { status: 201 })
  }, { preconnect: fetch.preconnect })
  const send = createReminderSender('fixture-key', 'line_example', new Set([sender]), mockFetch)
  const reminder = { id: 'stable-id', due: Date.now(), text: 'Call the dentist.', note: null }
  expect(await send({ ...reminder, sender: other })).toBe('failed')
  expect(await send({ ...reminder, sender })).toBe('retry')
  expect(await send({ ...reminder, sender })).toBe('accepted')
  const expected = {
    key: 'instinct-reminder-stable-id',
    body: { target: { connectionId: 'line_example', recipient: sender }, text: reminder.text },
  }
  expect(calls).toEqual([expected, expected])
})
