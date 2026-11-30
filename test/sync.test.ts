import { expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'

const project = fileURLToPath(new URL('../', import.meta.url))

async function runSync(env: Record<string, string> = {}) {
  const child = Bun.spawn([process.execPath, '--no-env-file', 'src/sync.ts'], {
    cwd: project,
    env: { HOME: process.env.HOME ?? project, ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  return { exitCode, stdout, stderr }
}

test('sync deploys the hosted assistant with browser, reminders and scoped errand state', async () => {
  const requests: unknown[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      requests.push({
        path: new URL(request.url).pathname,
        method: request.method,
        auth: request.headers.get('authorization'),
        body: await request.json(),
      })
      return Response.json({ devAgentId: 'test-agent' })
    },
  })

  try {
    const result = await runSync({
      KEIKI_API_KEY: 'test-fixture',
      KEIKI_AGENT_NAME: 'Errand Test',
      KEIKI_PLATFORM_URL: server.url.origin,
    })
    expect(result.stderr).toBeEmpty()
    expect(result.exitCode).toBe(0)
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({
      path: '/api/v1/developer/sync',
      method: 'POST',
      auth: 'Bearer test-fixture',
      body: {
        name: 'Errand Test',
        execution_mode: 'platform',
        model: 'keiki:auto',
        system_prompt: expect.stringContaining('You are Errand Test'),
        features: { browser: true, loops: true, scrape: true, guards: true, sandbox: false },
        capabilities: [{ slug: 'instinct', version: '1.0.0' }],
        tools: [],
      },
    })
  } finally {
    await server.stop(true)
  }
})

test('missing key exits with setup instructions', async () => {
  const result = await runSync()
  expect(result.exitCode).toBe(1)
  expect(result.stderr).toContain('KEIKI_API_KEY')
})

test('rejected sync does not report success', async () => {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => Response.json({ error: 'Insufficient scope' }, { status: 403 }),
  })
  try {
    const result = await runSync({
      KEIKI_API_KEY: 'test-fixture',
      KEIKI_PLATFORM_URL: server.url.origin,
    })
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('Insufficient scope')
    expect(result.stdout).not.toContain('Sync complete')
  } finally {
    await server.stop(true)
  }
})
