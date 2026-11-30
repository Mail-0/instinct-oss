import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { tool } from 'ai'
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
type SendReminder = (reminder: Reminder) => Promise<SendOutcome>

export function createState(path: string, sendReminder?: SendReminder) {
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
  `)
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

  return {
    tools(sender: string) {
      return {
        list_notes: tool({
          description: 'Read up to 50 saved preferences or errands, ordered by key. Increase offset by 50 to read another page.',
          inputSchema: page,
          execute: ({ offset = 0 }) => db.query('SELECT key, value FROM notes WHERE sender = ? ORDER BY key LIMIT 50 OFFSET ?').all(sender, offset),
        }),
        save_note: tool({
          description: 'Save or correct one explicitly requested non-sensitive preference or open errand.',
          inputSchema: z.object({ key: noteKey, value: z.string().trim().min(1).max(500) }),
          execute: ({ key, value }) => {
            db.run('INSERT INTO notes VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET value = excluded.value', [sender, key, value])
            return { saved: true }
          },
        }),
        remove_note: tool({
          description: 'Remove one preference or close one open errand.',
          inputSchema: z.object({ key: noteKey }),
          execute: ({ key }) => ({ removed: removeNote(sender, key) }),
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
