import type { ClientEvent, ClientEventReset } from '../../src/shared/contracts'
import type { InvalidationEvent } from '../../src/server/events'
import type { HttpClient } from './client'

export interface SseEvent<T = unknown> {
  event: string
  data: T
  id?: string | null
}

export type LegacySseEvent =
  | { event: 'ready'; data: Record<string, never>; id?: string | null }
  | { event: 'invalidate'; data: Pick<InvalidationEvent, 'activityId' | 'resources'>; id?: string | null }
export type ClientSseEvent =
  | { event: 'ready'; data: { position: number }; id?: string | null }
  | { event: 'invalidate'; data: ClientEvent; id?: string | null }
  | { event: 'reset'; data: ClientEventReset; id?: string | null }
  | { event: 'unauthorized'; data: { code: 'UNAUTHENTICATED'; message: string }; id?: string | null }

/** Opens the legacy SSE stream with the client's credentials and collects parsed events. */
export async function openEvents(client: HttpClient) {
  const stream = await openStream<LegacySseEvent>(client, '/api/events')
  return {
    ...stream,
    waitForResource(type: string, id: string, timeoutMs?: number) {
      return stream.waitFor((e) => e.event === 'invalidate' && e.data.resources.some((r) => r.type === type && r.id === id), timeoutMs)
    },
  }
}

/** Opens `/client/v1/events`, optionally resuming via `?after=` or a `Last-Event-ID` header. */
export function openClientEvents(client: HttpClient, opts: { after?: number; lastEventId?: number; waitReady?: boolean } = {}) {
  const query = opts.after === undefined ? '' : `?after=${opts.after}`
  const headers: Record<string, string> = {}
  if (opts.lastEventId !== undefined) headers['last-event-id'] = String(opts.lastEventId)
  return openStream<ClientSseEvent>(client, `/client/v1/events${query}`, headers, opts.waitReady ?? true)
}

export async function openStream<E extends SseEvent = SseEvent>(client: HttpClient, path: string, extraHeaders: Record<string, string> = {}, waitReady = true) {
  const controller = new AbortController()
  const headers: Record<string, string> = { ...extraHeaders }
  if (client.cookie) headers.cookie = client.cookie
  if (client.bearer) headers.authorization = `Bearer ${client.bearer}`
  const res = await fetch(`${client.baseUrl}${path}`, { headers, signal: controller.signal })
  if (res.status !== 200) throw Object.assign(new Error(`SSE failed: ${res.status}`), { status: res.status, body: await res.text() })
  const events: E[] = []
  const waiters: Array<{ pred: (e: E) => boolean; resolve: (e: E) => void }> = []
  let ended = false
  const reader = res.body!.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  void (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let idx: number
        while ((idx = buffer.indexOf('\n\n')) >= 0) {
          const chunk = buffer.slice(0, idx)
          buffer = buffer.slice(idx + 2)
          let event = 'message'
          let data = ''
          let id: string | null = null
          for (const line of chunk.split('\n')) {
            if (line.startsWith('event: ')) event = line.slice(7)
            else if (line.startsWith('data: ')) data += line.slice(6)
            else if (line.startsWith('id: ')) id = line.slice(4)
          }
          if (!data) continue
          const parsed = { event, data: JSON.parse(data) as unknown, id } as E
          events.push(parsed)
          for (const w of [...waiters]) {
            if (w.pred(parsed)) {
              waiters.splice(waiters.indexOf(w), 1)
              w.resolve(parsed)
            }
          }
        }
      }
    } catch {
      /* aborted */
    }
    ended = true
  })()
  if (waitReady) await waitFor((e) => e.event === 'ready' || e.event === 'reset')

  function waitFor<P extends E>(pred: (e: E) => e is P, timeoutMs?: number): Promise<P>
  function waitFor(pred: (e: E) => boolean, timeoutMs?: number): Promise<E>
  function waitFor(pred: (e: E) => boolean, timeoutMs = 5000): Promise<E> {
    const existing = events.find(pred)
    if (existing) return Promise.resolve(existing)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no matching SSE event; got ${JSON.stringify(events)}`)), timeoutMs)
      waiters.push({ pred, resolve: (e) => (clearTimeout(timer), resolve(e)) })
    })
  }

  return {
    events,
    waitFor,
    ended: () => ended,
    close: () => controller.abort(),
  }
}
