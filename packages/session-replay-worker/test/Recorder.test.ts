import { expect, test } from '@jest/globals'
import { gunzipSync } from 'node:zlib'
import type { Frame, ReplayEvent } from '../src/parts/Types/Types.ts'
import { loadContent, validateSession } from '../src/parts/Protocol/Protocol.ts'
import { createRecorder, localBatchDelay, maxLocalBatchEvents } from '../src/parts/Recorder/Recorder.ts'

type TimerHandle = ReturnType<typeof globalThis.setTimeout>

// Decodes a request body, requiring gzip with a matching Content-Encoding header.
const readBody = (options: RequestInit | undefined): Record<string, unknown> & { events?: { sequence: number }[] } => {
  const headers = new Headers(options?.headers)
  if (headers.get('Content-Encoding') !== 'gzip') throw new Error('Expected a gzip Content-Encoding header')
  if (!(options?.body instanceof ArrayBuffer)) throw new TypeError('Expected a binary request body')
  const compressed = new Uint8Array(options.body)
  if (compressed[0] !== 0x1f || compressed[1] !== 0x8b) throw new Error('Expected a gzip request body')
  return JSON.parse(gunzipSync(compressed).toString('utf8'))
}

const createTimers = (): {
  clearTimeout: (handle: TimerHandle) => void
  delays: number[]
  run: () => void
  setTimeout: (callback: () => void, delay: number) => TimerHandle
  readonly size: number
} => {
  const callbacks = new Map<TimerHandle, () => void>()
  const delays: number[] = []
  let id = 0
  return {
    clearTimeout: (handle): void => {
      callbacks.delete(handle)
    },
    delays,
    run: (): void => {
      for (const [handle, callback] of callbacks) {
        callbacks.delete(handle)
        callback()
      }
    },
    setTimeout: (callback, delay): TimerHandle => {
      const handle = ++id as unknown as TimerHandle
      callbacks.set(handle, callback)
      delays.push(delay)
      return handle
    },
    get size(): number {
      return callbacks.size
    },
  }
}

interface FakeStorage {
  append: (sessionId: string, events: readonly ReplayEvent[]) => Promise<void>
  appended: number[][]
  save: (...args: unknown[]) => Promise<void>
  saved: unknown[][]
}

const createFakeStorage = (append?: (events: readonly ReplayEvent[]) => Promise<void>): FakeStorage => {
  const appended: number[][] = []
  const saved: unknown[][] = []
  return {
    append: async (_sessionId, events): Promise<void> => {
      await append?.(events)
      appended.push(events.map((event) => event.sequence))
    },
    appended,
    save: async (...args): Promise<void> => {
      saved.push(args)
    },
    saved,
  }
}

const frame = (text: string): Frame => ({
  dom: { children: [{ text }], tag: 'div' },
  styles: [],
  viewport: [800, 600],
})
const fixture = {
  events: [
    { data: frame('first'), sequence: 0, timestamp: 0, type: 'frame' },
    { data: {}, sequence: 1, timestamp: 20, type: 'message' },
    { data: frame('last'), sequence: 2, timestamp: 100, type: 'frame' },
  ],
  version: 1,
}

test('seeking forwards, backwards, before start and beyond end', () => {
  const content = loadContent(fixture)
  for (const [time, text] of [
    [0, 'first'],
    [99, 'first'],
    [100, 'last'],
    [1000, 'last'],
    [10, 'first'],
    [-100, 'first'],
  ] as const) {
    expect(content.seek(time).frame.dom.children).toStrictEqual([{ text }])
  }
})
for (const [name, value, message] of [
  ['unknown version', { ...fixture, version: 4 }, 'Unsupported or oversized session replay'],
  ['missing events', { version: 1 }, 'Unsupported or oversized session replay'],
  ['out of order sequence', { events: [{ ...fixture.events[0], sequence: 1 }], version: 1 }, 'Invalid session replay event sequence'],
  ['invalid time', { events: [{ ...fixture.events[0], timestamp: -1 }], version: 1 }, 'Invalid session replay event sequence'],
  ['unknown event', { events: [{ ...fixture.events[0], type: 'execute' }], version: 1 }, 'Invalid session replay event sequence'],
] as const)
  test(`rejects ${name}`, () => expect(() => validateSession(value)).toThrow(message))

test('local only recording never makes a network request', async () => {
  const storage = createFakeStorage()
  const recorder = createRecorder({
    fetch: () => {
      throw new Error('Network request forbidden')
    },
    now: () => 10,
    storage,
  })
  await recorder.start({ local: true, upload: false })
  const recorded = recorder.record('frame', frame('local'))
  await recorder.flush()
  await recorded
  expect(storage.saved).toHaveLength(1)
  expect(storage.appended).toStrictEqual([[0]])
  expect(recorder.export().events[0].sequence).toBe(0)
})

test('upload-only does not touch IndexedDB and retries exactly the same failed batch', async () => {
  let fail = true
  const requests: { url: string; body: unknown }[] = []
  const recorder = createRecorder({
    fetch: async (url, options) => {
      if (!(url instanceof URL)) throw new TypeError('Expected a URL')
      const body = readBody(options)
      requests.push({ body, url: url.href })
      if (!body.events) return Response.json({ id: 'remote', uploadToken: 'write-secret' })
      if (fail) {
        fail = false
        return new Response(null, { status: 503 })
      }
      return Response.json({ nextSequence: body.events.length })
    },
    now: () => 10,
    storage: undefined,
  })
  await recorder.start({ endpoint: 'https://backend.test/session-replay?allowAnonymous=true', local: false, upload: true })
  await recorder.record('frame', { ...frame('upload'), styles: ['body { color: green }'] })
  await expect(recorder.flush()).rejects.toThrow(/503/)
  expect(recorder.status().pending).toBe(1)
  await recorder.record('frame', { ...frame('later'), styles: ['body { color: green }'] })
  await recorder.flush()
  expect(requests[1]).toStrictEqual(requests[2])
  expect(requests[1].body).toMatchObject({ events: [{ data: { styles: [0] }, styleDefinitions: ['body { color: green }'] }] })
  expect(requests[3].body).toStrictEqual({
    events: [{ data: { ...frame('later'), styles: [0] }, sequence: 1, timestamp: 0, type: 'frame' }],
    uploadToken: 'write-secret',
  })
  expect(requests[1].url).toMatch(/remote\/events\?allowAnonymous=true$/)
  expect(recorder.status().pending).toBe(0)
})

test('concurrent flushes share one request and events arriving during upload are retained', async () => {
  const { promise: gate, resolve: release } = Promise.withResolvers<void>()
  const { promise: started, resolve: sending } = Promise.withResolvers<void>()
  const batches: { sequence: number }[][] = []
  const recorder = createRecorder({
    fetch: async (_url, options) => {
      const body = readBody(options)
      if (!body.events) return Response.json({ id: 'id', uploadToken: 'token' })
      batches.push(body.events)
      sending()
      await gate
      return Response.json({})
    },
    storage: undefined,
  })
  await recorder.start({ endpoint: 'https://backend.test/session-replay', local: false, upload: true })
  await recorder.record('frame', frame('first'))
  const flush = recorder.flush()
  await started
  expect(recorder.flush()).toBe(flush)
  await recorder.record('frame', frame('second'))
  release()
  await flush
  expect(batches.map((batch) => batch.map((event) => event.sequence))).toStrictEqual([[0], [1]])
})

test('oversized event is rejected without consuming a sequence', async () => {
  const recorder = createRecorder({ storage: undefined })
  await recorder.start({ local: false, upload: false })
  await expect(recorder.record('message', 'x'.repeat(800_000))).rejects.toThrow(/limit/)
  await recorder.record('frame', frame('small'))
  expect(recorder.export().events[0].sequence).toBe(0)
})

test('captures platform metadata at start and preserves it in storage, export and the creation request', async () => {
  const navigator = { platform: 'Linux x86_64', userAgent: 'Mozilla/5.0 Chrome/154.0.0.0 Electron/44.1.2' }
  const expected = { ...navigator }
  const storage = createFakeStorage()
  const requests: Record<string, unknown>[] = []
  const recorder = createRecorder({
    fetch: async (_url, options) => {
      requests.push(readBody(options))
      return Response.json({ id: 'remote', uploadToken: 'token' })
    },
    navigator,
    storage,
  })
  await recorder.start({ endpoint: 'https://backend.test/session-replay', local: true, upload: true })
  navigator.userAgent = 'changed after start'
  const first = recorder.record('frame', frame('first'))
  await recorder.flush()
  await first
  const second = recorder.record('frame', frame('second'))
  await recorder.flush()
  await second
  expect(recorder.export()).toMatchObject(expected)
  expect(storage.saved).toHaveLength(1)
  expect(storage.saved[0][0]).toMatchObject(expected)
  expect(requests[0]).toMatchObject({ ...expected, version: 3 })
  expect(requests.slice(1)).toHaveLength(2)
  for (const request of requests.slice(1)) {
    expect(request).not.toHaveProperty('userAgent')
    expect(request).not.toHaveProperty('platform')
  }
})

test('rounds timestamps to 0.1 ms and keeps them monotonic', async () => {
  const times = [1000, 1079.93499999993946, 1079.91, 1080.049999, 1123.456789]
  const recorder = createRecorder({ now: () => times.shift()!, storage: undefined })
  await recorder.start({ local: false, upload: false })
  for (let index = 0; index < 4; index++) await recorder.record('message', index)
  expect(recorder.export().events.map((event) => event.timestamp)).toStrictEqual([79.9, 79.9, 80, 123.5])
})

test('loads version 1 sessions with unrounded timestamps', () => {
  const content = loadContent({
    events: [
      { data: frame('first'), sequence: 0, timestamp: 0, type: 'frame' },
      { data: frame('last'), sequence: 1, timestamp: 79.93499999993946, type: 'frame' },
    ],
    version: 1,
  })
  expect(content.seek(79.9).frame.dom.children).toStrictEqual([{ text: 'first' }])
  expect(content.seek(79.935).frame.dom.children).toStrictEqual([{ text: 'last' }])
})

test('gzips upload bodies and sends Content-Encoding', async () => {
  const requests: { body: Record<string, unknown>; headers: Headers }[] = []
  const recorder = createRecorder({
    fetch: async (_url, options) => {
      const body = readBody(options)
      requests.push({ body, headers: new Headers(options?.headers) })
      return Response.json(body.events ? {} : { id: 'remote', uploadToken: 'token' })
    },
    gzip: true,
    storage: undefined,
  })
  await recorder.start({ endpoint: 'https://backend.test/session-replay', local: false, token: 'secret', upload: true })
  await recorder.record('frame', frame('compressed'))
  await recorder.flush()
  expect(requests).toHaveLength(2)
  for (const { headers } of requests) {
    expect(headers.get('Content-Type')).toBe('application/json')
    expect(headers.get('Authorization')).toBe('Bearer secret')
  }
  expect(requests[1].body).toStrictEqual({ events: [recorder.export().events[0]], uploadToken: 'token' })
})

test('uses gzip by default when CompressionStream is available', async () => {
  expect(typeof CompressionStream).toBe('function')
  const encodings: (string | null)[] = []
  const recorder = createRecorder({
    fetch: async (_url, options) => {
      const body = readBody(options)
      encodings.push(new Headers(options?.headers).get('Content-Encoding'))
      return Response.json(body.events ? {} : { id: 'remote', uploadToken: 'token' })
    },
    storage: undefined,
  })
  await recorder.start({ endpoint: 'https://backend.test/session-replay', local: false, upload: true })
  await recorder.record('frame', frame('default'))
  await recorder.flush()
  expect(encodings).toStrictEqual(['gzip', 'gzip'])
})

test('falls back to uncompressed JSON without CompressionStream', async () => {
  const requests: RequestInit[] = []
  const recorder = createRecorder({
    fetch: async (_url, options) => {
      requests.push(options!)
      if (typeof options?.body !== 'string') throw new TypeError('Expected a JSON string body')
      return Response.json(JSON.parse(options.body).events ? {} : { id: 'remote', uploadToken: 'token' })
    },
    gzip: false,
    storage: undefined,
  })
  await recorder.start({ endpoint: 'https://backend.test/session-replay', local: false, upload: true })
  await recorder.record('frame', frame('plain'))
  await recorder.flush()
  expect(requests).toHaveLength(2)
  for (const request of requests) expect(new Headers(request.headers).has('Content-Encoding')).toBe(false)
})

test('upload batches are limited by event count and uncompressed size', async () => {
  const batches: number[][] = []
  const recorder = createRecorder({
    fetch: async (_url, options) => {
      const body = readBody(options)
      if (!body.events) return Response.json({ id: 'remote', uploadToken: 'token' })
      batches.push(body.events.map((event) => event.sequence))
      return Response.json({})
    },
    storage: undefined,
  })
  await recorder.start({ endpoint: 'https://backend.test/session-replay', local: false, upload: true })
  for (let index = 0; index < 260; index++) await recorder.record('message', index)
  await recorder.flush()
  expect(batches.map((batch) => batch.length)).toStrictEqual([250, 10])
  batches.length = 0
  // Repetitive data compresses well, but each batch must stay below 800 KB before compression.
  for (let index = 0; index < 5; index++) await recorder.record('message', 'x'.repeat(300_000))
  await recorder.flush()
  expect(batches).toStrictEqual([[260, 261], [262, 263], [264]])
})

test('buffers local events into one transaction per batch without rewriting metadata', async () => {
  const timers = createTimers()
  const storage = createFakeStorage()
  const recorder = createRecorder({ ...timers, storage })
  await recorder.start({ local: true, upload: false })
  const writes = [recorder.record('frame', frame('a')), recorder.record('message', 1), recorder.record('message', 2)]
  await Promise.resolve()
  expect(storage.appended).toStrictEqual([])
  expect(timers.size).toBe(1)
  expect(timers.delays).toStrictEqual([localBatchDelay])
  expect(recorder.status().saved).toBe(0)
  timers.run()
  await Promise.all(writes)
  expect(storage.appended).toStrictEqual([[0, 1, 2]])
  expect(storage.saved).toHaveLength(1)
  expect(recorder.status().saved).toBe(3)
})

test('writes a local batch as soon as it reaches the event threshold', async () => {
  const timers = createTimers()
  const storage = createFakeStorage()
  const recorder = createRecorder({ ...timers, storage })
  await recorder.start({ local: true, upload: false })
  const writes: Promise<void>[] = []
  for (let index = 0; index < maxLocalBatchEvents + 1; index++) writes.push(recorder.record('message', index))
  await Promise.all(writes.slice(0, maxLocalBatchEvents))
  expect(storage.appended).toHaveLength(1)
  expect(storage.appended[0]).toHaveLength(maxLocalBatchEvents)
  expect(timers.size).toBe(1)
  await recorder.flush()
  await Promise.all(writes)
  expect(timers.size).toBe(0)
  expect(storage.appended.flat()).toStrictEqual(Array.from({ length: maxLocalBatchEvents + 1 }, (_, index) => index))
  expect(recorder.status().saved).toBe(maxLocalBatchEvents + 1)
})

test('writes a local batch as soon as it reaches the size threshold', async () => {
  const timers = createTimers()
  const storage = createFakeStorage()
  const recorder = createRecorder({ ...timers, storage })
  await recorder.start({ local: true, upload: false })
  const first = recorder.record('message', 'x'.repeat(600_000))
  expect(timers.size).toBe(1)
  const second = recorder.record('message', 'y'.repeat(600_000))
  await Promise.all([first, second])
  expect(storage.appended).toStrictEqual([[0, 1]])
  expect(timers.size).toBe(0)
})

test('flush waits for buffered and in-flight local writes in order', async () => {
  const timers = createTimers()
  const gates: PromiseWithResolvers<void>[] = []
  const storage = createFakeStorage(async () => {
    const gate = Promise.withResolvers<void>()
    gates.push(gate)
    await gate.promise
  })
  const recorder = createRecorder({ ...timers, storage })
  await recorder.start({ local: true, upload: false })
  const first = recorder.record('message', 0)
  timers.run()
  const second = recorder.record('message', 1)
  let flushed = false
  const flush = recorder.flush().then(() => {
    flushed = true
  })
  await new Promise((resolve) => setImmediate(resolve))
  // The second batch starts only after the first one commits.
  expect(gates).toHaveLength(1)
  gates[0].resolve()
  await first
  await new Promise((resolve) => setImmediate(resolve))
  expect(flushed).toBe(false)
  expect(gates).toHaveLength(2)
  gates[1].resolve()
  await flush
  await second
  expect(storage.appended).toStrictEqual([[0], [1]])
  expect(recorder.status().saved).toBe(2)
})

test('local storage errors reject the affected records and stop later local writes', async () => {
  const timers = createTimers()
  const storage = createFakeStorage(async () => {
    throw new Error('QuotaExceededError')
  })
  const recorder = createRecorder({ ...timers, storage })
  await recorder.start({ local: true, upload: false })
  const failed = [recorder.record('message', 0), recorder.record('message', 1)]
  await recorder.flushLocal()
  for (const write of failed) await expect(write).rejects.toThrow('QuotaExceededError')
  expect(recorder.status().saved).toBe(0)
  // Later events can reference definitions in the failed batch, so they are not written either.
  const later = recorder.record('message', 2)
  await recorder.flush()
  await expect(later).rejects.toThrow('QuotaExceededError')
  expect(storage.appended).toStrictEqual([])
  expect(recorder.status()).toMatchObject({ events: 3, saved: 0 })
})

test.each([false, true])('seeks through pointer moves in a recording with commandReplay %s', (commandReplay) => {
  const session = loadContent({
    events: [
      { data: { ...frame('initial'), commandReplay }, sequence: 0, timestamp: 0, type: 'frame' },
      { data: [12, 34], sequence: 1, timestamp: 50, type: 'pointermove' },
      { data: [56, 78], sequence: 2, timestamp: 100, type: 'pointermove' },
    ],
    version: 1,
  })
  expect(session.seek(49).frame.pointer).toBeUndefined()
  expect(session.seek(50).frame.pointer).toStrictEqual([12, 34])
  expect(session.preview(100).frame.pointer).toStrictEqual([56, 78])
  expect(session.seek(75).frame.pointer).toStrictEqual([12, 34])
  expect(session.seek(0).frame.pointer).toBeUndefined()
  expect(session.activity).toStrictEqual([0])
})

test.each([undefined, true, false])('applies the pointer recording option %s', async (recordPointerMovement) => {
  const recorder = createRecorder({})
  await recorder.start({ local: false, recordPointerMovement, upload: false })
  await recorder.record('pointermove', [12, 34])
  expect(recorder.export().events.map(({ data }) => data)).toStrictEqual(recordPointerMovement === false ? [] : [[12, 34]])
})

test('pools exact styles from frames and nested renderer commands and preserves cascade order while seeking', async () => {
  const red = '.Editor { color: red }'
  const blue = '.Editor { color: blue }'
  const green = '.Editor { color: green }'
  const patch = 'green'
  let now = 0
  const recorder = createRecorder({ now: () => now })
  await recorder.start({ local: false, upload: false })
  const initial = { ...frame('initial'), commandReplay: true, styles: [red, red] }
  const messages = [
    { method: 'Css.addCssStyleSheet', params: [1, red] },
    {
      method: 'Viewlet.sendMultiple',
      params: [
        [
          [
            'Viewlet.executeCommands',
            [
              ['Viewlet.addCss', 2, blue],
              ['Viewlet.setCss', 1, blue],
            ],
          ],
        ],
      ],
    },
    { id: 10, method: 'Viewlet.queueCommands', params: [1, [['Viewlet.setCss', 1, red]]] },
    { id: 10, result: 22 },
    { method: 'Viewlet.commitPending', params: [1, 22] },
    { method: 'Viewlet.patchCss', params: [2, 17, 4, patch] },
    { method: 'Css.removeCssStyleSheet', params: [1] },
    { method: 'Viewlet.setCss', params: [2, red] },
  ].map((message, index) => ({ connection: 1, direction: index === 3 ? 'from-renderer' : 'to-renderer', message, renderer: true }))
  await recorder.record('frame', initial)
  for (const data of messages) {
    now += 100
    await recorder.record('message', data)
  }
  const exported = recorder.export()
  expect(exported.events.flatMap(({ styleDefinitions = [] }) => styleDefinitions)).toStrictEqual([red, blue, patch])
  expect(exported.events[0].data).toMatchObject({ styles: [0, 0] })
  expect(exported.events[2].data).toMatchObject({
    message: {
      params: [
        [
          [
            'Viewlet.executeCommands',
            [
              ['Viewlet.addCss', 2, 1],
              ['Viewlet.setCss', 1, 1],
            ],
          ],
        ],
      ],
    },
  })
  expect(exported.events[3].data).toMatchObject({
    message: { params: [1, [['Viewlet.setCss', 1, 0]]] },
  })
  expect(initial.styles).toStrictEqual([red, red])
  expect(messages[0].message.params).toStrictEqual([1, red])

  const json = JSON.stringify(exported)
  const pooled = loadContent(JSON.parse(json))
  const legacy = loadContent({
    events: [
      { data: initial, sequence: 0, timestamp: 0, type: 'frame' },
      ...messages.map((data, index) => ({ data, sequence: index + 1, timestamp: (index + 1) * 100, type: 'message' })),
    ],
    version: 1,
  })
  for (const [time, styles] of [
    [0, [red, red]],
    [100, [red, red, red]],
    [200, [red, red, blue, blue]],
    [400, [red, red, blue, blue]],
    [500, [red, red, red, blue]],
    [600, [red, red, red, green]],
    [700, [red, red, green]],
    [800, [red, red, red]],
    [200, [red, red, blue, blue]],
    [0, [red, red]],
    [700, [red, red, green]],
  ] as const) {
    expect(pooled.seek(time).frame.styles).toStrictEqual(styles)
    expect(legacy.seek(time)).toStrictEqual(pooled.seek(time))
  }
  expect(pooled.preview(800)).toStrictEqual(legacy.preview(800))
  expect(pooled.preview(100)).toStrictEqual(legacy.preview(100))
})

test('rejects a stylesheet reference whose definition has not arrived', () => {
  const first = { data: { ...frame('first'), styles: [0] }, sequence: 0, timestamp: 0, type: 'frame' }
  const second = { ...first, sequence: 1, styleDefinitions: ['body {}'] }
  expect(() => loadContent({ events: [first, second], version: 2 })).toThrow('Unknown replay stylesheet reference')
})

test('a rejected event does not publish its definitions or consume stylesheet IDs', async () => {
  const recorder = createRecorder({ now: () => 0 })
  await recorder.start({ local: false, upload: false })
  const oversized = { ...frame('x'.repeat(750_000)), styles: ['body {}'] }
  await expect(recorder.record('frame', oversized)).rejects.toThrow(/limit/)
  await recorder.record('frame', { ...frame('small'), styles: ['body {}'] })
  expect(recorder.export().events).toStrictEqual([
    { data: { ...frame('small'), styles: [0] }, sequence: 0, styleDefinitions: ['body {}'], timestamp: 0, type: 'frame' },
  ])
})

test('failed local writes leave a playable prefix even when subsequent events reference the missing definition', async () => {
  const saved: ReplayEvent[] = []
  const storage = createFakeStorage(async (events) => {
    if (events[0]?.sequence === 1) throw new Error('Disk full')
    saved.push(...events)
  })
  const recorder = createRecorder({ now: () => 0, storage })
  await recorder.start({ local: true, upload: false })
  const first = recorder.record('frame', frame('first'))
  await recorder.flushLocal()
  await first
  const failed = recorder.record('frame', { ...frame('second'), styles: ['body {}'] })
  await recorder.flushLocal()
  const after = recorder.record('frame', { ...frame('third'), styles: ['body {}'] })
  await recorder.flushLocal()
  await expect(failed).rejects.toThrow('Disk full')
  await expect(after).rejects.toThrow('Disk full')
  expect(saved).toStrictEqual([{ data: frame('first'), sequence: 0, timestamp: 0, type: 'frame' }])
  expect(loadContent(recorder.export()).seek(0).frame.styles).toStrictEqual(['body {}'])
})
