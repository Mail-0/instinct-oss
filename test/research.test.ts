import { expect, test } from 'bun:test'
import { createPublicSearch } from '../src/research'

test.each(['web_search_call', 'openrouter:web_search', 'reasoning'])('official sources from %s', async (type) => {
  let requested: unknown
  const provider = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      requested = await request.json()
      return Response.json({ output: [
        { type, status: 'completed' },
        { type: 'message', content: [{ type: 'output_text', text: 'Train schedule.', annotations: [
          { type: 'url_citation', url: 'https://rail.example.evil.test/fake' },
          { type: 'url_citation', url: 'https://timetables.rail.example/daily?utm_source=openai' },
          { type: 'url_citation', url: 'https://timetables.rail.example/daily' },
        ] }] },
      ] })
    },
  })
  try {
    const search = createPublicSearch('test-key', 'test-model', provider.url.origin)
    const result = await search('official train times', AbortSignal.timeout(1_000), 'rail.example')
    expect(requested).toMatchObject({
      input: 'Search site:rail.example for: official train times', store: false,
      tools: [{ type: 'web_search', filters: { allowed_domains: ['rail.example'] } }],
    })
    expect(result).toEqual(type === 'reasoning' ? { summary: '', urls: [] } : {
      summary: 'Train schedule.', urls: ['https://timetables.rail.example/daily'],
    })
  } finally {
    await provider.stop(true)
  }
})
