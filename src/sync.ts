import { createErrandAssistant } from './agent'

try {
  await createErrandAssistant().sync()
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
