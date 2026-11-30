import { create } from '@onkeiki/agents'

export function createErrandAssistant(env: Record<string, string | undefined> = process.env) {
  const apiKey = env.KEIKI_API_KEY?.trim()
  if (!apiKey) throw new Error('Set KEIKI_API_KEY in .env before running bun run sync.')

  const name = env.KEIKI_AGENT_NAME?.trim() || 'Instinct OSS'
  const dispatchUrl = env.KEIKI_DISPATCH_URL?.trim()
  const url = dispatchUrl && URL.parse(dispatchUrl)
  if (!url || url.protocol !== 'https:' || url.pathname !== '/keiki/turn' || url.username || url.password || url.search || url.hash) {
    throw new Error('KEIKI_DISPATCH_URL must be a public HTTPS URL ending in /keiki/turn.')
  }

  return create({
    apiKey,
    name,
    harness: { type: 'external', connectivity: 'push', dispatchUrl: url.href },
    agent: {
      model: 'keiki:auto',
      maxSteps: 1,
      historyLimit: 0,
      systemPrompt: () => 'The operator runs this agent outside Keiki.',
      tools: [],
      steering: { debounceWindow: '2 seconds', midTurnStrategy: 'append', maxBatch: 5 },
      capabilities: [],
    },
  })
}
