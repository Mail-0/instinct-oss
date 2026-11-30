import { createOpenAI } from '@ai-sdk/openai'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { createErrandWorker } from './errands'
import { buildPrompt } from './prompt'
import { createPublicSearch } from './research'
import { createReminderSender, createState } from './state'
import { createInstinctHandler, createInstinctTurn } from './turn'

const signingSecret = process.env.KEIKI_SIGNING_SECRET?.trim()
const openAIKey = process.env.OPENAI_API_KEY?.trim()
const senders = (process.env.KEIKI_ALLOWED_SENDERS ?? '').split(',').map((sender) => sender.trim()).filter(Boolean)
if (!signingSecret) throw new Error('Set KEIKI_SIGNING_SECRET to this agent’s Keiki signing secret.')
if (!openAIKey) throw new Error('Set OPENAI_API_KEY to run the self-hosted model.')
if (!senders.length || senders.some((sender) => !/^\+[1-9]\d{1,14}$/.test(sender))) {
  throw new Error('Set KEIKI_ALLOWED_SENDERS to a comma-separated list of approved phone numbers in E.164 format.')
}

const baseURL = process.env.OPENAI_BASE_URL?.trim() || undefined
const openai = createOpenAI({ apiKey: openAIKey, baseURL })
const allowed = new Set(senders)
const messagingKey = process.env.KEIKI_MESSAGING_KEY?.trim()
const line = process.env.KEIKI_LINE_CONNECTION_ID?.trim()
if (Boolean(messagingKey) !== Boolean(line) || (line && !line.startsWith('line_'))) {
  throw new Error('For reminders, set both KEIKI_MESSAGING_KEY and KEIKI_LINE_CONNECTION_ID to your iMessage connection.')
}
const statePath = process.env.INSTINCT_STATE_PATH?.trim() || 'data/instinct.sqlite'
process.umask(0o077)
mkdirSync(dirname(statePath), { recursive: true })
const modelId = process.env.OPENAI_MODEL?.trim() || 'gpt-4.1-mini'
const keikiActions = process.env.INSTINCT_ENABLE_KEIKI_ACTIONS === '1'
const voice = buildPrompt(process.env.KEIKI_AGENT_NAME?.trim() || 'Instinct OSS', { actions: keikiActions })
const search = createPublicSearch(openAIKey, modelId, baseURL)
const state = createState(
  statePath,
  messagingKey && line ? createReminderSender(messagingKey, line, allowed) : undefined,
  createErrandWorker(openai.chat(modelId), voice.split('\n\n').slice(0, 2).join('\n\n'), search),
)
const handler = createInstinctHandler({
  signingSecret,
  onTurn: createInstinctTurn(
    openai.chat(modelId),
    allowed,
    voice,
    state.tools,
    search,
    { photoInput: process.env.INSTINCT_ENABLE_PHOTOS === '1',
    keikiActions, history: state.history, errands: state.errands },
  ),
})

const server = Bun.serve({
  port: process.env.PORT ?? 8789,
  maxRequestBodySize: 2 * 1024 * 1024,
  routes: {
    '/healthz': new Response('ok'),
    '/keiki/turn': { POST: handler },
  },
  fetch: () => new Response('Not found', { status: 404 }),
})

console.log(`Instinct OSS is listening on port ${server.port}`)
if (messagingKey) setInterval(() => {
  void state.deliverDue().catch(() => console.error('Could not process pending reminders.'))
  void state.runErrands().catch(() => console.error('Could not run a background errand.'))
}, 5_000)
