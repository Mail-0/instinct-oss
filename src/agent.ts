import { create } from '@onkeiki/agents'
import { buildPrompt } from './prompt'

export function createErrandAssistant(env: Record<string, string | undefined> = process.env) {
  const apiKey = env.KEIKI_API_KEY?.trim()
  if (!apiKey) throw new Error('Set KEIKI_API_KEY in .env before running bun run sync.')

  const name = env.KEIKI_AGENT_NAME?.trim() || 'Instinct OSS'
  const dispatchUrl = env.KEIKI_DISPATCH_URL?.trim()
  if (dispatchUrl) {
    const url = URL.parse(dispatchUrl)
    if (url?.protocol !== 'https:' || url.pathname !== '/keiki/turn' || url.username || url.password || url.search || url.hash) {
      throw new Error('KEIKI_DISPATCH_URL must be a public HTTPS URL ending in /keiki/turn.')
    }
  }

  return create({
    apiKey,
    name,
    ...(dispatchUrl ? { harness: { type: 'external', connectivity: 'push', dispatchUrl } } as const : {}),
    agent: {
      model: 'keiki:auto',
      maxSteps: 14,
      historyLimit: 40,
      systemPrompt: () => buildPrompt(name, Boolean(dispatchUrl)),
      tools: [],
      browser: { enabled: true, handoff: true },
      loops: { enabled: true },
      scrape: true,
      guards: true,
      promptGuard: true,
      // Sync enables steering; Keiki reads the hosted policy from the API key.
      steering: { debounceWindow: '2 seconds', midTurnStrategy: 'append', maxBatch: 5 },
      capabilities: [{ slug: 'instinct', version: '1.0.0' }],
    },
  })
}
