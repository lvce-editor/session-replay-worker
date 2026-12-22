import { expect, test } from '@jest/globals'
import type { Frame, Session } from '../src/parts/Types/Types.ts'
import { loadContent, validateSession } from '../src/parts/Protocol/Protocol.ts'
import { createRecorder } from '../src/parts/Recorder/Recorder.ts'
import { maxReferencedValueBytes, minPooledValueBytes } from '../src/parts/ReplayValues/ReplayValues.ts'
import { createMessageSerializer } from '../src/parts/SerializeProxyMessage/SerializeProxyMessage.ts'

const frame: Frame = {
  commandReplay: true,
  dom: { children: [{ attrs: { id: 'Workbench' }, children: [], tag: 'div' }], tag: 'body' },
  styles: [],
  viewport: [800, 600],
}

const toRenderer = (message: Record<string, unknown>): Record<string, unknown> => ({
  connection: 1,
  direction: 'to-renderer',
  message: { jsonrpc: '2.0', ...message },
  renderer: true,
})

/**
A flat virtual DOM larger than the pooling threshold.
*/
const menuItem = (label: string, index: number): Record<string, unknown> => ({ childCount: 0, className: `MenuItem ${label}-${index}`, type: 4 })
const dom = (label: string): Record<string, unknown>[] => [
  { childCount: 8, className: `Viewlet ${label}`, type: 4 },
  ...Array.from({ length: 8 }, (_, index) => menuItem(label, index)),
]
// Recordings are exported and imported as JSON.
const throughJson = <T>(value: T): T => {
  const json = JSON.stringify(value)
  return JSON.parse(json)
}
const listeners = Array.from({ length: 8 }, (_, index) => ({ name: index, params: [`handleEvent${index}`, 'event.clientX', 'event.clientY'] }))

const queue = (id: number, commands: unknown[][]): Record<string, unknown> =>
  toRenderer({ id, method: 'Viewlet.queueCommands', params: [7, commands] })

const record = async (messages: unknown[]): Promise<Session> => {
  let now = 0
  const recorder = createRecorder({ now: () => now })
  await recorder.start({ local: false, upload: false })
  await recorder.record('frame', frame)
  for (const message of messages) {
    now += 10
    await recorder.record('message', message)
  }
  return recorder.export()
}

const messageParams = (session: Session, index: number): unknown => (session.events[index].data as { message: { params: unknown } }).message.params

test('pools large repeated command arguments behind the first definition', async () => {
  const titleBar = dom('TitleBar')
  const small = [{ childCount: 0, type: 4 }]
  const messages = [
    queue(1, [
      ['Viewlet.setDom2', 7, titleBar],
      ['Viewlet.setDom2', 8, small],
    ]),
    toRenderer({
      method: 'Viewlet.sendMultiple',
      params: [
        [
          ['Viewlet.registerEventListeners', 7, listeners, 1],
          ['Viewlet.executeCommands', [['Viewlet.registerOutsideEventListeners', 7, 2, listeners]]],
        ],
      ],
    }),
    queue(2, [['Viewlet.setDom2', 7, titleBar]]),
    toRenderer({ method: 'Viewlet.setDom2', params: [7, structuredClone(titleBar)] }),
  ]
  const original = structuredClone(messages)
  const session = await record(messages)
  expect(session.version).toBe(3)
  expect(session.events.map((event) => event.valueDefinitions)).toStrictEqual([undefined, [titleBar], [listeners], undefined, undefined])
  expect(messageParams(session, 1)).toStrictEqual([
    7,
    [
      ['Viewlet.setDom2', 7, 0],
      ['Viewlet.setDom2', 8, small],
    ],
  ])
  expect(messageParams(session, 2)).toStrictEqual([
    [
      ['Viewlet.registerEventListeners', 7, 1, 1],
      ['Viewlet.executeCommands', [['Viewlet.registerOutsideEventListeners', 7, 2, 1]]],
    ],
  ])
  expect(messageParams(session, 3)).toStrictEqual([7, [['Viewlet.setDom2', 7, 0]]])
  expect(messageParams(session, 4)).toStrictEqual([7, 0])
  // Recording never mutates the caller's messages.
  expect(messages).toStrictEqual(original)
  expect(JSON.stringify(session).length).toBeLessThan(JSON.stringify(original).length)
})

test('round trips through JSON export to the original messages', async () => {
  const messages = [
    queue(1, [['Viewlet.setDom2', 7, dom('a')]]),
    queue(2, [['Viewlet.setDom2', 7, dom('b')]]),
    queue(3, [['Viewlet.setDom2', 7, dom('a')]]),
    // A number in a pooled position is always pooled, so it cannot be mistaken for a reference.
    queue(4, [['Viewlet.setDom2', 7, 0]]),
    toRenderer({ method: 'Viewlet.registerOutsideEventListeners', params: [7, 2, listeners] }),
    toRenderer({ method: 'Viewlet.registerOutsideEventListeners', params: [7, 2, listeners] }),
  ]
  const exported = throughJson(await record(messages))
  expect(exported.events[4].valueDefinitions).toStrictEqual([0])
  expect(
    validateSession(exported)
      .events.slice(1)
      .map((event) => event.data),
  ).toStrictEqual(messages)
})

test('playback of a pooled recording matches the same recording stored inline', async () => {
  const messages = [
    queue(1, [
      ['Viewlet.create', 'Menu', 7],
      ['Viewlet.setDom2', 7, dom('a')],
      ['Viewlet.show', 7],
    ]),
    { connection: 1, direction: 'from-renderer', message: { id: 1, jsonrpc: '2.0', result: 1 }, renderer: true },
    toRenderer({ method: 'Viewlet.commitPending', params: [7, 1] }),
    toRenderer({ method: 'Viewlet.setDom2', params: [7, dom('b')] }),
    toRenderer({ method: 'Viewlet.setDom2', params: [7, dom('a')] }),
  ]
  const pooled = loadContent(throughJson(await record(messages)))
  const inline = loadContent({
    events: [
      { data: frame, sequence: 0, timestamp: 0, type: 'frame' },
      ...messages.map((data, index) => ({ data, sequence: index + 1, timestamp: (index + 1) * 10, type: 'message' })),
    ],
    version: 1,
  })
  for (const time of [0, 10, 30, 40, 50, 20, 50]) {
    expect(pooled.seek(time)).toStrictEqual(inline.seek(time))
  }
  expect(JSON.stringify(pooled.seek(50).frame.dom)).toContain('MenuItem a-0')
})

test('keeps values below the threshold inline', async () => {
  const value = [{ text: 'x'.repeat(minPooledValueBytes - 30), type: 12 }]
  const session = await record([queue(1, [['Viewlet.setDom2', 7, value]]), queue(2, [['Viewlet.setDom2', 7, value]])])
  expect(session.events.some((event) => event.valueDefinitions)).toBe(false)
  expect(messageParams(session, 2)).toStrictEqual([7, [['Viewlet.setDom2', 7, value]]])
})

test('pools only after redaction, so secrets never reach definitions', async () => {
  const serialize = createMessageSerializer()
  const login = (password: string): unknown =>
    serialize(
      queue(1, [['Viewlet.setDom2', 7, [{ childCount: 9, type: 4 }, ...dom('Login').slice(1), { inputType: 'password', type: 6, value: password }]]]),
    )
  const session = await record([login('first-secret'), login('second-secret')])
  const json = JSON.stringify(session)
  expect(json).not.toMatch(/first-secret|second-secret/)
  // Both messages are identical after redaction, so the second one is a reference.
  expect(session.events[1].valueDefinitions).toHaveLength(1)
  expect(JSON.stringify(session.events[1].valueDefinitions)).toContain('[redacted]')
  expect(messageParams(session, 2)).toStrictEqual([7, [['Viewlet.setDom2', 7, 0]]])
})

test('a rejected event does not publish its value definitions', async () => {
  const recorder = createRecorder({ now: () => 0 })
  await recorder.start({ local: false, upload: false })
  const large = dom('a')
  const oversized = queue(1, [
    ['Viewlet.setDom2', 7, large],
    ['Viewlet.setDom', 8, 'x'.repeat(800_000)],
  ])
  await expect(recorder.record('message', oversized)).rejects.toThrow(/limit/)
  await recorder.record('message', queue(2, [['Viewlet.setDom2', 7, large]]))
  const [event] = recorder.export().events
  expect(event.valueDefinitions).toStrictEqual([large])
  expect(validateSession(recorder.export()).events[0].data).toStrictEqual(queue(2, [['Viewlet.setDom2', 7, large]]))
})

test('the recorder stops before references expand beyond the resolved limit', async () => {
  const large = [{ text: 'x'.repeat(500_000), type: 12 }]
  const recorder = createRecorder({ now: () => 0 })
  await recorder.start({ local: false, upload: false })
  const commands = Array.from({ length: 100 }, () => ['Viewlet.setDom2', 7, large])
  let recorded = 0
  await expect(
    (async (): Promise<void> => {
      for (;;) {
        await recorder.record('message', queue(recorded, commands))
        recorded++
      }
    })(),
  ).rejects.toThrow(/limit/)
  expect(recorded).toBe(Math.floor(maxReferencedValueBytes / (100 * JSON.stringify(large).length)))
  // Whatever the recorder accepted can be loaded again.
  const exported = throughJson(recorder.export())
  expect(validateSession(exported).events).toHaveLength(recorded)
})

const session = (version: number, events: Record<string, unknown>[]): Record<string, unknown> => ({
  createdAt: '2026-01-01T00:00:00.000Z',
  events: [
    { data: frame, sequence: 0, timestamp: 0, type: 'frame' },
    ...events.map((event, index) => ({ sequence: index + 1, timestamp: index + 1, type: 'message', ...event })),
  ],
  id: 'id',
  version,
})

test.each([1, 2])('version %i sessions do not resolve value references', (version) => {
  const data = toRenderer({ method: 'Viewlet.setDom2', params: [7, 0] })
  expect(validateSession(session(version, [{ data }])).events[1].data).toStrictEqual(data)
  expect(() => validateSession(session(version, [{ data, valueDefinitions: [dom('a')] }]))).toThrow('Invalid replay value definitions')
})

for (const [name, events, error] of [
  ['an unknown reference', [{ data: toRenderer({ method: 'Viewlet.setDom2', params: [7, 0] }) }], 'Unknown replay value reference'],
  [
    'a forward reference',
    [{ data: toRenderer({ method: 'Viewlet.setDom2', params: [7, 0] }) }, { data: {}, valueDefinitions: [dom('a')] }],
    'Unknown replay value reference',
  ],
  ['a negative reference', [{ data: toRenderer({ method: 'Viewlet.setDom2', params: [7, -1] }), valueDefinitions: [dom('a')] }], 'Unknown'],
  ['a fractional reference', [{ data: toRenderer({ method: 'Viewlet.setDom2', params: [7, 0.5] }), valueDefinitions: [dom('a')] }], 'Unknown'],
  [
    'a nested unknown reference',
    [{ data: queue(1, [['Viewlet.executeCommands', [['Viewlet.registerEventListeners', 7, 3]]]]), valueDefinitions: [listeners] }],
    'Unknown',
  ],
  ['non-array definitions', [{ data: {}, valueDefinitions: { 0: dom('a') } }], 'Invalid replay value definitions'],
] as const) {
  test(`rejects ${name}`, () => {
    expect(() => validateSession(session(3, events as unknown as Record<string, unknown>[]))).toThrow(error)
  })
}

test('accepts a reference to a definition in the same event', () => {
  const value = dom('a')
  const data = toRenderer({ method: 'Viewlet.setDom2', params: [7, 0] })
  expect(validateSession(session(3, [{ data, valueDefinitions: [value] }])).events[1].data).toStrictEqual(
    toRenderer({ method: 'Viewlet.setDom2', params: [7, value] }),
  )
})

test('rejects a small file whose references expand beyond the resolved limit', () => {
  const large = [{ text: 'x'.repeat(700_000), type: 12 }]
  // 300 events with 1000 references each would expand to about 200 GB.
  const commands = Array.from({ length: 1000 }, () => ['Viewlet.setDom2', 7, 0])
  const events = [{ data: {}, valueDefinitions: [large] }, ...Array.from({ length: 300 }, (_, index) => ({ data: queue(index, commands) }))]
  const value = session(3, events)
  expect(JSON.stringify(value).length).toBeLessThan(10_000_000)
  expect(() => validateSession(value)).toThrow('Session replay expands beyond the size limit')
})
