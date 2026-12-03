import { expect, test } from '@jest/globals'
import type { Frame } from '../src/parts/Types/Types.ts'
import { loadContent, validateSession } from '../src/parts/Protocol/Protocol.ts'
import { createRecorder } from '../src/parts/Recorder/Recorder.ts'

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
    expect(content.seek(time).frame.dom.children).toEqual([{ text }])
  }
})
for (const [name, value] of [
  ['unknown version', { ...fixture, version: 3 }],
  ['missing events', { version: 1 }],
  ['out of order sequence', { events: [{ ...fixture.events[0], sequence: 1 }], version: 1 }],
  ['invalid time', { events: [{ ...fixture.events[0], timestamp: -1 }], version: 1 }],
  ['unknown event', { events: [{ ...fixture.events[0], type: 'execute' }], version: 1 }],
] as const)
  test(`rejects ${name}`, () => expect(() => validateSession(value)).toThrow())

test('local only recording never makes a network request', async () => {
  const saved: unknown[][] = []
  const recorder = createRecorder({
    fetch: () => {
      throw new Error('Network request forbidden')
    },
    now: () => 10,
    storage: {
      save: async (...args: unknown[]): Promise<void> => {
        saved.push(args)
      },
    },
  })
  await recorder.start({ local: true, upload: false })
  await recorder.record('frame', frame('local'))
  await recorder.flush()
  expect(saved).toHaveLength(2)
  expect(recorder.export().events[0].sequence).toBe(0)
})

test('upload-only does not touch IndexedDB and retries exactly the same failed batch', async () => {
  let fail = true
  const requests: { url: string; body: unknown }[] = []
  const recorder = createRecorder({
    fetch: async (url, options) => {
      if (typeof options?.body !== 'string') throw new TypeError('Expected a JSON request body')
      if (!(url instanceof URL)) throw new TypeError('Expected a URL')
      const body = JSON.parse(options.body)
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
  expect(requests[1]).toEqual(requests[2])
  expect(requests[1].body).toMatchObject({ events: [{ data: { styles: [0] }, styleDefinitions: ['body { color: green }'] }] })
  expect(requests[3].body).toEqual({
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
      if (typeof options?.body !== 'string') throw new TypeError('Expected a JSON request body')
      const body = JSON.parse(options.body)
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
  expect(batches.map((batch) => batch.map((event) => event.sequence))).toEqual([[0], [1]])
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
  const saved: unknown[] = []
  const requests: Record<string, unknown>[] = []
  const recorder = createRecorder({
    fetch: async (_url, options) => {
      if (typeof options?.body !== 'string') throw new TypeError('Expected a JSON request body')
      requests.push(JSON.parse(options.body))
      return Response.json({ id: 'remote', uploadToken: 'token' })
    },
    navigator,
    storage: {
      save: async (metadata): Promise<void> => {
        saved.push(metadata)
      },
    },
  })
  await recorder.start({ endpoint: 'https://backend.test/session-replay', local: true, upload: true })
  navigator.userAgent = 'changed after start'
  await recorder.record('frame', frame('first'))
  await recorder.flush()
  await recorder.record('frame', frame('second'))
  await recorder.flush()
  expect(recorder.export()).toMatchObject(expected)
  expect(saved[0]).toMatchObject(expected)
  expect(requests[0]).toMatchObject({ ...expected, version: 2 })
  expect(requests.slice(1)).toHaveLength(2)
  for (const request of requests.slice(1)) {
    expect(request).not.toHaveProperty('userAgent')
    expect(request).not.toHaveProperty('platform')
  }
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
  expect(session.seek(50).frame.pointer).toEqual([12, 34])
  expect(session.preview(100).frame.pointer).toEqual([56, 78])
  expect(session.seek(75).frame.pointer).toEqual([12, 34])
  expect(session.seek(0).frame.pointer).toBeUndefined()
  expect(session.activity).toEqual([0])
})

test.each([undefined, true, false])('applies the pointer recording option %s', async (recordPointerMovement) => {
  const recorder = createRecorder({})
  await recorder.start({ local: false, recordPointerMovement, upload: false })
  await recorder.record('pointermove', [12, 34])
  expect(recorder.export().events.map(({ data }) => data)).toEqual(recordPointerMovement === false ? [] : [[12, 34]])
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
  expect(exported.events.flatMap(({ styleDefinitions }) => styleDefinitions || [])).toEqual([red, blue, patch])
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
  expect(initial.styles).toEqual([red, red])
  expect(messages[0].message.params).toEqual([1, red])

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
    expect(pooled.seek(time).frame.styles).toEqual(styles)
    expect(legacy.seek(time)).toEqual(pooled.seek(time))
  }
  expect(pooled.preview(800)).toEqual(legacy.preview(800))
  expect(pooled.preview(100)).toEqual(legacy.preview(100))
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
  expect(recorder.export().events).toEqual([
    { data: { ...frame('small'), styles: [0] }, sequence: 0, styleDefinitions: ['body {}'], timestamp: 0, type: 'frame' },
  ])
})

test('failed local writes leave a playable prefix even when subsequent events reference the missing definition', async () => {
  const saved: unknown[] = []
  const recorder = createRecorder({
    now: () => 0,
    storage: {
      save: async (_session, events): Promise<void> => {
        if (events[0]?.sequence === 1) throw new Error('Disk full')
        saved.push(...events)
      },
    },
  })
  await recorder.start({ local: true, upload: false })
  await recorder.record('frame', frame('first'))
  const failed = recorder.record('frame', { ...frame('second'), styles: ['body {}'] })
  const after = recorder.record('frame', { ...frame('third'), styles: ['body {}'] })
  await expect(failed).rejects.toThrow('Disk full')
  await expect(after).rejects.toThrow('Disk full')
  expect(saved).toEqual([{ data: frame('first'), sequence: 0, timestamp: 0, type: 'frame' }])
  expect(loadContent(recorder.export()).seek(0).frame.styles).toEqual(['body {}'])
})
