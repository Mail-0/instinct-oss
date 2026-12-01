import { Database } from 'bun:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { tool, type ModelMessage } from 'ai'
import type { Errand, RunErrand } from './errands'
import { z } from 'zod'

type Reminder = { id: string; sender: string; due: number; text: string; note: string | null }
type SendOutcome = {
  status: 'accepted' | 'queued' | 'delivery_unknown' | 'retry' | 'failed'
  code?: string
  operationId?: string
  messageId?: string
  conversationId?: string
  retryAfterMs?: number
}
type SendReminder = (message: Pick<Reminder, 'id' | 'sender' | 'text'>) => Promise<SendOutcome>

/** Writes the one-line check-in for a finished errand nobody answered. Empty skips it. */
export type FollowUp = { timeZone: string; write(errand: { request: string; result: string }): Promise<string> }

export function createState(path: string, sendReminder?: SendReminder, runErrand?: RunErrand, followUp?: FollowUp) {
  const db = new Database(path, { create: true, strict: true })
  db.exec(`
    CREATE TABLE IF NOT EXISTS notes (
      sender TEXT, key TEXT, value TEXT NOT NULL, PRIMARY KEY (sender, key)
    );
    CREATE TABLE IF NOT EXISTS reminders (
      id TEXT PRIMARY KEY, sender TEXT NOT NULL, due INTEGER NOT NULL, text TEXT NOT NULL,
      note TEXT, next_attempt INTEGER NOT NULL, failed INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS reminders_due ON reminders(failed, next_attempt);
    CREATE TABLE IF NOT EXISTS reminder_receipts (
      id TEXT PRIMARY KEY, sender TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL,
      outcome TEXT NOT NULL, code TEXT, operation_id TEXT, message_id TEXT, conversation_id TEXT
    );
    CREATE INDEX IF NOT EXISTS reminder_receipts_sender ON reminder_receipts(sender, at);
    CREATE TABLE IF NOT EXISTS errands (
      id TEXT PRIMARY KEY, sender TEXT NOT NULL, request TEXT NOT NULL, status TEXT NOT NULL,
      result TEXT, created INTEGER NOT NULL, updated INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS errands_status ON errands(status, created);
    CREATE INDEX IF NOT EXISTS errands_sender ON errands(sender, created);
    CREATE TABLE IF NOT EXISTS follow_ups (errand TEXT PRIMARY KEY, sent INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS history (sender TEXT PRIMARY KEY, messages TEXT NOT NULL, updated INTEGER NOT NULL);
  `)
  // Databases made before notes kept their last value.
  if (!db.query("SELECT 1 FROM pragma_table_info('notes') WHERE name = 'previous'").get()) {
    db.exec('ALTER TABLE notes ADD COLUMN previous TEXT; ALTER TABLE notes ADD COLUMN changed INTEGER')
  }
  const forgotten = new Set<string>()
  const noteKey = z.string().trim().regex(/^[a-z0-9][a-z0-9_-]{0,59}$/)
  const page = z.object({ offset: z.number().int().nonnegative().optional() })
  const findNote = db.query<{ value: string }, [string, string]>('SELECT value FROM notes WHERE sender = ? AND key = ?')
  const removeNote = db.transaction((sender: string, key: string) => {
    db.run('DELETE FROM reminders WHERE sender = ? AND note = ?', [sender, key])
    return db.run('DELETE FROM notes WHERE sender = ? AND key = ?', [sender, key]).changes > 0
  })
  const settle = db.transaction((reminder: Reminder, outcome: SendOutcome, now: number) => {
    if (outcome.status === 'retry' && now - reminder.due < 60 * 60 * 1000) {
      db.run('UPDATE reminders SET next_attempt = ? WHERE id = ?', [now + (outcome.retryAfterMs ?? 60_000), reminder.id])
      return
    }
    const status = outcome.status === 'retry' ? 'delivery_unknown' : outcome.status
    db.run(`INSERT OR REPLACE INTO reminder_receipts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
      reminder.id, reminder.sender, reminder.text, now, status, outcome.code ?? null,
      outcome.operationId ?? null, outcome.messageId ?? null, outcome.conversationId ?? null,
    ])
    if (status === 'failed') db.run('UPDATE reminders SET failed = 1 WHERE id = ?', [reminder.id])
    else db.run('DELETE FROM reminders WHERE id = ?', [reminder.id])
    db.run('DELETE FROM reminder_receipts WHERE sender = ? AND at < ?', [reminder.sender, now - 30 * 24 * 60 * 60 * 1000])
  })
  let running = false
  let working: { id: string; sender: string; abort: AbortController } | undefined
  const errandsEnabled = Boolean(sendReminder && runErrand)
  // An errand interrupted by a restart runs again from the start.
  db.run("UPDATE errands SET status = 'queued' WHERE status = 'running'")
  const loadHistory = (sender: string): ModelMessage[] => {
    const row = db.query<{ messages: string }, [string, number]>('SELECT messages FROM history WHERE sender = ? AND updated >= ?')
      .get(sender, Date.now() - 7 * 24 * 60 * 60 * 1000)
    try {
      return row ? JSON.parse(row.messages) as ModelMessage[] : []
    } catch {
      return []
    }
  }
  const saveHistory = (sender: string, messages: ModelMessage[]) => {
    const text = messages.flatMap((message): ModelMessage[] => {
      if (message.role !== 'user' && message.role !== 'assistant') return []
      const content = typeof message.content === 'string' ? message.content
        : message.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n')
      return content ? [{ role: message.role, content }] : []
    }).slice(-24)
    db.run('INSERT INTO history VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET messages = excluded.messages, updated = excluded.updated',
      [sender, JSON.stringify(text), Date.now()])
  }
  // Texts sent outside a turn since the contact's last turn began. A turn in flight saves the thread it loaded, so these are added back.
  const offTurn = new Map<string, ModelMessage[]>()
  const appendHistory = (sender: string, content: string) => {
    if (forgotten.has(sender)) return
    const message: ModelMessage = { role: 'assistant', content }
    const before = db.query<{ updated: number }, [string]>('SELECT updated FROM history WHERE sender = ?').get(sender)?.updated
    saveHistory(sender, [...loadHistory(sender), message])
    offTurn.set(sender, [...offTurn.get(sender) ?? [], message].slice(-24))
    // Our own text is not their answer, so errands they had not answered stay unanswered.
    if (before !== undefined) {
      db.run("UPDATE errands SET updated = (SELECT updated FROM history WHERE sender = ?) WHERE sender = ? AND status = 'done' AND updated = ?", [sender, sender, before])
    }
  }
  const startErrand = (sender: string, request: string) => {
    const active = db.query<{ n: number }, [string]>("SELECT count(*) AS n FROM errands WHERE sender = ? AND status IN ('queued', 'running')").get(sender)!.n
    if (active >= 3) return { started: false as const, reason: 'Three errands are already running. Finish or cancel one first.' }
    const id = randomUUID()
    const now = Date.now()
    db.run("INSERT INTO errands VALUES (?, ?, ?, 'queued', NULL, ?, ?)", [id, sender, request, now, now])
    return { started: true as const, id }
  }

  return {
    tools(sender: string) {
      return {
        list_notes: tool({
          description: 'Read up to 50 saved preferences or errands, ordered by key. previous is the value before the last correction and changed is when. Increase offset by 50 to read another page.',
          inputSchema: page,
          execute: ({ offset = 0 }) => db.query<{ key: string; value: string; previous: string | null; changed: number | null }, [string, number]>('SELECT key, value, previous, changed FROM notes WHERE sender = ? ORDER BY key LIMIT 50 OFFSET ?')
            .all(sender, offset).map(({ previous, changed, ...note }) => previous && changed ? { ...note, previous, changed: new Date(changed).toISOString() } : note),
        }),
        save_note: tool({
          description: 'Save or correct one explicitly requested non-sensitive preference or open errand.',
          inputSchema: z.object({ key: noteKey, value: z.string().trim().min(1).max(500) }),
          execute: ({ key, value }) => {
            const previous = findNote.get(sender, key)?.value
            if (previous === value) return { saved: true }
            db.run('INSERT INTO notes VALUES (?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET value = excluded.value, previous = excluded.previous, changed = excluded.changed',
              [sender, key, value, previous ?? null, Date.now()])
            return previous === undefined ? { saved: true } : { saved: true, previous }
          },
        }),
        remove_note: tool({
          description: 'Remove one preference or close one open errand.',
          inputSchema: z.object({ key: noteKey }),
          execute: ({ key }) => ({ removed: removeNote(sender, key) }),
        }),
        forget: tool({
          description: 'Delete what is stored about this contact. chat erases the saved conversation, including this turn, and any note saved in the last 30 minutes. everything also erases all notes, reminders and errands. Use only when they ask to forget, delete, or not keep something.',
          inputSchema: z.object({ scope: z.enum(['chat', 'everything']) }),
          execute: ({ scope }) => {
            forgotten.add(sender)
            offTurn.delete(sender)
            db.run('DELETE FROM history WHERE sender = ?', [sender])
            const recent = db.query<{ key: string }, [string, number]>('SELECT key FROM notes WHERE sender = ? AND changed >= ?').all(sender, Date.now() - 30 * 60_000)
            for (const { key } of recent) removeNote(sender, key)
            if (scope === 'everything') {
              if (working?.sender === sender) working.abort.abort()
              db.run('DELETE FROM follow_ups WHERE errand IN (SELECT id FROM errands WHERE sender = ?)', [sender])
              for (const table of ['errands', 'reminders', 'reminder_receipts', 'notes']) db.run('DELETE FROM ' + table + ' WHERE sender = ?', [sender])
            }
            return { forgotten: scope, notes_removed: recent.map(({ key }) => key) }
          },
        }),
        ...(sendReminder ? {
          schedule_reminder: tool({
            description: 'Schedule an explicitly requested one-time text to this same contact.',
            inputSchema: z.object({
              at: z.iso.datetime({ offset: true }),
              text: z.string().trim().min(1).max(500),
              only_if_note_exists: noteKey.optional(),
            }),
            execute: ({ at, text, only_if_note_exists: note }) => {
              const due = Date.parse(at)
              if (!Number.isFinite(due) || due <= Date.now()) return { scheduled: false, reason: 'Use a future time.' }
              if (note && !findNote.get(sender, note)) return { scheduled: false, reason: 'No such open errand.' }
              const id = createHash('sha256').update(JSON.stringify([sender, due, text, note])).digest('hex')
              db.run('INSERT OR IGNORE INTO reminders (id, sender, due, text, note, next_attempt) VALUES (?, ?, ?, ?, ?, ?)',
                [id, sender, due, text, note ?? null, due])
              return { scheduled: true, id, at }
            },
          }),
          list_reminders: tool({
            description: 'List up to 20 pending or failed reminders, soonest first. Use the last result’s due and id as after for the next page.',
            inputSchema: z.object({ after: z.object({ due: z.number().int(), id: z.string() }).optional() }),
            execute: ({ after }) => db.query(`
              SELECT id, due, text, failed FROM reminders WHERE sender = ? AND (due, id) > (?, ?) ORDER BY due, id LIMIT 20
            `).all(sender, after?.due ?? 0, after?.id ?? ''),
          }),
          list_reminder_receipts: tool({
            description: 'Read up to 20 recent reminder send outcomes. Accepted or queued is not proof of receipt. Never resend a reminder with an unknown outcome.',
            inputSchema: z.object({}),
            execute: () => db.query(`
              SELECT text, at, outcome, code FROM reminder_receipts WHERE sender = ? AND at >= ? ORDER BY at DESC LIMIT 20
            `).all(sender, Date.now() - 30 * 24 * 60 * 60 * 1000),
          }),
          cancel_reminders: tool({
            description: 'Cancel the requested reminders by ID. Use list_reminders first to find their IDs.',
            inputSchema: z.object({ ids: z.array(z.string()).min(1).max(20) }),
            execute: ({ ids }) => ({ cancelled: db.run(
              `DELETE FROM reminders WHERE sender = ? AND id IN (${ids.map(() => '?').join(', ')})`, [sender, ...ids],
            ).changes }),
          }),
        } : {}),
        ...(errandsEnabled ? {
          list_errands: tool({
            description: 'List this contact\'s ten most recent background errands with status (queued, running, done, failed, cancelled) and the result that was texted.',
            inputSchema: z.object({}),
            execute: () => db.query('SELECT id, request, status, result, created, updated FROM errands WHERE sender = ? ORDER BY created DESC LIMIT 10').all(sender),
          }),
          cancel_errand: tool({
            description: 'Cancel one queued or running background errand by ID. Use list_errands first.',
            inputSchema: z.object({ id: z.string() }),
            execute: ({ id }) => {
              const cancelled = db.run("UPDATE errands SET status = 'cancelled', updated = ? WHERE sender = ? AND id = ? AND status IN ('queued', 'running')",
                [Date.now(), sender, id]).changes > 0
              if (cancelled && working?.id === id) working.abort.abort()
              return { cancelled }
            },
          }),
        } : {}),
      }
    },
    history: {
      load(sender: string) {
        offTurn.delete(sender)
        return loadHistory(sender)
      },
      save(sender: string, messages: ModelMessage[]) {
        const missed = offTurn.get(sender) ?? []
        offTurn.delete(sender)
        // The turn that asked to forget must not write the thread straight back.
        if (!forgotten.delete(sender)) saveHistory(sender, [...messages, ...missed])
      },
    },
    errands: errandsEnabled ? { start: startErrand } : undefined,
    async runErrands(now = Date.now()) {
      if (!sendReminder || !runErrand || working) return
      const errand = db.query<Errand & { result: string | null }, []>("SELECT id, sender, request, result FROM errands WHERE status = 'queued' ORDER BY created LIMIT 1").get()
      if (!errand) return
      const abort = new AbortController()
      working = { id: errand.id, sender: errand.sender, abort }
      db.run("UPDATE errands SET status = 'running', updated = ? WHERE id = ?", [now, errand.id])
      const status = () => db.query<{ status: string }, [string]>('SELECT status FROM errands WHERE id = ?').get(errand.id)?.status
      try {
        // Texts written before a restart go out as they were, so a reused send key never carries different words.
        let written: { texts: string[]; failed: boolean } | undefined
        try {
          written = errand.result ? JSON.parse(errand.result) : undefined
        } catch {}
        if (!written) {
          const bubbles = await runErrand(errand, AbortSignal.any([abort.signal, AbortSignal.timeout(10 * 60_000)])).catch(() => [] as string[])
          if (status() !== 'running') return
          const failed = bubbles.length === 0
          written = { texts: failed ? ["couldn't finish this one: " + errand.request.slice(0, 120)] : bubbles, failed }
          db.run('UPDATE errands SET result = ? WHERE id = ?', [JSON.stringify(written), errand.id])
        }
        const { texts } = written
        const outcomes: SendOutcome['status'][] = []
        let sent = 0
        for (const [i, text] of texts.entries()) {
          if (status() !== 'running') break
          const outcome = await sendReminder({ id: 'errand-' + errand.id + '-' + i, sender: errand.sender, text })
            .catch((): SendOutcome => ({ status: 'delivery_unknown', code: 'transport_error' }))
          outcomes.push(outcome.status)
          if (outcome.status === 'failed' || outcome.status === 'retry') break
          sent++
        }
        // A cancel that landed while sending stays a cancel, and a result the line refused is not done.
        db.run("UPDATE errands SET status = ?, result = ?, updated = ? WHERE id = ? AND status = 'running'",
          [written.failed || !sent ? 'failed' : 'done', JSON.stringify({ texts, send: outcomes }), Date.now(), errand.id])
        if (sent && status()) appendHistory(errand.sender, texts.slice(0, sent).join('\n'))
        // Anything saved to the thread after this moment means they answered, so no check-in.
        db.run('UPDATE errands SET updated = coalesce((SELECT updated FROM history WHERE sender = ?), updated) WHERE id = ?', [errand.sender, errand.id])
        db.run('DELETE FROM errands WHERE sender = ? AND created < ?', [errand.sender, Date.now() - 30 * 24 * 60 * 60 * 1000])
      } finally {
        working = undefined
      }
    },
    /** One check-in per finished errand the contact never answered, 20 to 48 hours later, 9am to 7pm their time. */
    async runFollowUps(now = Date.now()) {
      if (!sendReminder || !followUp) return
      const hour = Number(new Intl.DateTimeFormat('en-US', { hour: 'numeric', hourCycle: 'h23', timeZone: followUp.timeZone }).format(now))
      if (hour < 9 || hour >= 19) return
      const errand = db.query<{ id: string; sender: string; request: string; result: string }, [number, number]>(`
        SELECT e.id, e.sender, e.request, e.result FROM errands e
        JOIN history h ON h.sender = e.sender AND h.updated <= e.updated
        WHERE e.status = 'done' AND e.updated BETWEEN ? AND ?
          AND NOT EXISTS (SELECT 1 FROM follow_ups f WHERE f.errand = e.id)
        ORDER BY e.updated LIMIT 1
      `).get(now - 48 * 60 * 60_000, now - 20 * 60 * 60_000)
      if (!errand) return
      // Recorded first, so a crash or a failed send never texts the same check-in twice.
      db.run('INSERT INTO follow_ups VALUES (?, ?)', [errand.id, now])
      const text = (await followUp.write(errand).catch(() => '')).trim().slice(0, 300)
      if (!text) return
      const outcome = await sendReminder({ id: 'follow-up-' + errand.id, sender: errand.sender, text })
        .catch((): SendOutcome => ({ status: 'retry', code: 'transport_error' }))
      if (outcome.status === 'accepted' || outcome.status === 'queued') {
        appendHistory(errand.sender, text)
      }
    },
    async deliverDue(now = Date.now()) {
      if (!sendReminder || running) return
      const reminder = db.query<Reminder, [number]>(`
        SELECT id, sender, due, text, note FROM reminders
        WHERE failed = 0 AND next_attempt <= ? ORDER BY next_attempt LIMIT 1
      `).get(now)
      if (!reminder) return
      running = true
      try {
        if (reminder.note && !findNote.get(reminder.sender, reminder.note)) {
          db.run('DELETE FROM reminders WHERE id = ?', [reminder.id])
          return
        }
        const outcome = await sendReminder(reminder).catch((): SendOutcome => ({ status: 'retry', code: 'transport_error' }))
        settle(reminder, outcome, now)
      } finally {
        running = false
      }
    },
    close: () => db.close(),
  }
}

export function createReminderSender(apiKey: string, connectionId: string, allowedSenders: ReadonlySet<string>, request = fetch): SendReminder {
  return async ({ id, sender, text }) => {
    if (!allowedSenders.has(sender)) return { status: 'failed', code: 'sender_not_allowed' }
    const response = await request('https://onkeiki.com/api/v1/developer/messaging/messages', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': `instinct-reminder-${id}`,
      },
      body: JSON.stringify({ target: { connectionId, recipient: sender }, text }),
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    })
    const body = await response.json().catch(() => null) as Record<string, unknown> | null
    const field = (key: string) => typeof body?.[key] === 'string' ? body[key].slice(0, 512) : undefined
    const receipt = { code: field('code'), operationId: field('operationId'), messageId: field('messageId'), conversationId: field('conversationId') }
    if (response.status === 201 && body?.status === 'accepted') return { ...receipt, status: 'accepted' }
    if (response.status === 202) return { ...receipt, status: body?.status === 'queued' ? 'queued' : 'delivery_unknown' }
    if (body?.status !== 'rejected' && (receipt.code === 'operation_in_progress' || response.status === 429 || response.status >= 500 || response.ok)) {
      const retryAfter = Number(response.headers.get('Retry-After'))
      return { ...receipt, status: 'retry', retryAfterMs: retryAfter > 0 ? Math.max(1_000, retryAfter * 1000) : undefined }
    }
    return { ...receipt, status: 'failed', code: receipt.code ?? `http_${response.status}` }
  }
}
