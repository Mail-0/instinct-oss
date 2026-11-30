import { create } from '@onkeiki/agents'
import { buildPrompt } from './prompt'

export function createErrandAssistant(env: Record<string, string | undefined> = process.env) {
  const apiKey = env.KEIKI_API_KEY?.trim()
  if (!apiKey) throw new Error('Set KEIKI_API_KEY in .env before running bun run sync.')

  const name = env.KEIKI_AGENT_NAME?.trim() || 'Instinct OSS'
  return create({
    apiKey,
    name,
    agent: {
      model: 'keiki:auto',
      maxSteps: 14,
      historyLimit: 40,
      systemPrompt: () => buildPrompt(name),
      tools: [],
      browser: { enabled: true, handoff: true },
      loops: { enabled: true },
      scrape: true,
      guards: true,
      steering: { debounceWindow: '2 seconds', midTurnStrategy: 'interrupt', maxBatch: 5 },
      capabilities: [{ slug: 'instinct', version: '1.0.0' }],
    },
  })
}
