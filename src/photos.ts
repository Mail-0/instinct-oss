import type { KeikiTurnContext } from '@onkeiki/ai-sdk'
import type { ImagePart, ModelMessage } from 'ai'

type Inbound = KeikiTurnContext['turn']['messages'][number]
const maxPhotoBytes = 4 * 1024 * 1024
const mediaTypes = new Set(['image/jpeg', 'image/png', 'image/webp'])

export async function fetchPhoto(input: RequestInfo | URL, init: RequestInit | undefined, signal: AbortSignal) {
  const response = await fetch(input, {
    ...init, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
  })
  if (Number(response.headers.get('content-length')) > maxPhotoBytes) {
    void response.body?.cancel().catch(() => {})
    return new Response(null, { status: 413 })
  }
  if (!response.body) return response
  let size = 0
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      size += chunk.byteLength
      if (size > maxPhotoBytes) controller.error(new Error('attachment_too_large'))
      else controller.enqueue(chunk)
    },
  }))
  return new Response(body, { status: response.status, headers: response.headers })
}

export function createPhotoInput(enabled: boolean, client: KeikiTurnContext['client']) {
  let remaining = 2
  const enriched = new Map<ModelMessage, ModelMessage>()
  return {
    async attach(message: ModelMessage, inbound: Inbound) {
      if (!inbound.attachments?.length || message.role !== 'user' || typeof message.content !== 'string') return message
      if (enriched.has(message)) return enriched.get(message)!
      const images: ImagePart[] = []
      if (enabled) {
        for (const { id, mimeType, size } of inbound.attachments) {
          if (!remaining) break
          if (!mediaTypes.has(mimeType) || size <= 0 || size > maxPhotoBytes) continue
          remaining--
          const result = await client.downloadAttachment(id)
          if (!result.ok || result.data.mimeType.split(';')[0] !== mimeType || result.data.bytes.length !== size) continue
          images.push({ type: 'image', mediaType: mimeType, image: result.data.bytes })
        }
      }
      const unavailable = inbound.attachments.length - images.length
      const text = unavailable
        ? `${message.content}\n[Assistant runtime: ${unavailable} attachment(s) unavailable. Do not claim to have read them.]`
        : message.content
      const result: ModelMessage = { role: 'user', content: [{ type: 'text', text }, ...images] }
      enriched.set(message, result)
      return result
    },
    forRepair: (messages: ModelMessage[]) => messages.map((message) => enriched.get(message) ?? message),
  }
}
