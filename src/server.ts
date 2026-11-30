import { createOpenAI } from '@ai-sdk/openai'
import { createKeikiHandler } from '@onkeiki/ai-sdk'
import { createInstinctTurn } from './turn'

const signingSecret = process.env.KEIKI_SIGNING_SECRET?.trim()
const openAIKey = process.env.OPENAI_API_KEY?.trim()
const senders = (process.env.KEIKI_ALLOWED_SENDERS ?? '').split(',').map((sender) => sender.trim()).filter(Boolean)
if (!signingSecret) throw new Error('Set KEIKI_SIGNING_SECRET to this agent’s Keiki signing secret.')
if (!openAIKey) throw new Error('Set OPENAI_API_KEY to run the self-hosted model.')
if (!senders.length || senders.some((sender) => !/^\+[1-9]\d{1,14}$/.test(sender))) {
  throw new Error('Set KEIKI_ALLOWED_SENDERS to a comma-separated list of approved phone numbers in E.164 format.')
}

const openai = createOpenAI({ apiKey: openAIKey })
const handler = createKeikiHandler({
  signingSecret,
  onTurn: createInstinctTurn(openai(process.env.OPENAI_MODEL?.trim() || 'gpt-4.1-mini'), new Set(senders)),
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
