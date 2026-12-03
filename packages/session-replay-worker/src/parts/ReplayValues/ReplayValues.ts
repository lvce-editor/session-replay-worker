import { mapMessageArguments } from '../ReplayArguments/ReplayArguments.ts'

/**
Large renderer command arguments that views re-send unchanged (virtual DOM and event listener lists).
In version 3 recordings a number in one of these positions is a reference to a pooled value.
*/
const valuePositions = {
  'Viewlet.registerEventListeners': 1,
  'Viewlet.registerOutsideEventListeners': 2,
  'Viewlet.setComponentDom': 1,
  'Viewlet.setDom': 1,
  'Viewlet.setDom2': 1,
}

/**
Smaller arguments stay inline; a reference and its table entry would not save enough.
*/
export const minPooledValueBytes = 256
/**
Upper bound for the bytes that all references of one session resolve to, in addition to its stored size.
*/
export const maxReferencedValueBytes = 192 * 1024 * 1024

const textEncoder = new TextEncoder()
const utf8Length = (text: string): number => textEncoder.encode(text).byteLength

export interface PooledMessage {
  /**
  Commits the new definitions, once the event that carries them has been accepted.
  */
  commit: () => void
  data: unknown
  /**
  Values first seen in this message, in ID order.
  */
  definitions: unknown[]
  /**
  Bytes the message's references resolve to, including references to its own definitions.
  */
  referencedBytes: number
}

interface PoolEntry {
  id: number
  size: number
}

/**
Pools large repeated command arguments of one recording, keyed by their exact JSON text.

Keys are the JSON strings themselves rather than hashes, so equal keys always mean equal values. Every key
is at least `minPooledValueBytes` and is stored once as a definition in the recording, so the keys hold at
most as many bytes as the recording's own size limit.
*/
export const createValuePool = (): ((data: unknown) => PooledMessage) => {
  const ids = new Map<string, PoolEntry>()
  return (data) => {
    const added = new Map<string, PoolEntry & { value: unknown }>()
    let referencedBytes = 0
    const pool = (value: unknown): unknown => {
      const json = JSON.stringify(value) as string | undefined
      if (json === undefined) return value
      const size = utf8Length(json)
      // Numbers are always pooled, so a number in a pooled position is never ambiguous.
      if (typeof value !== 'number' && size < minPooledValueBytes) return value
      let entry: PoolEntry | undefined = ids.get(json) ?? added.get(json)
      if (!entry) {
        const id = ids.size + added.size
        // The stored definition is exactly the JSON text used as the key.
        entry = { id, size }
        added.set(json, { id, size, value: JSON.parse(json) })
      }
      referencedBytes += entry.size
      return entry.id
    }
    const mapped = mapMessageArguments(data, valuePositions, pool)
    return {
      commit: (): void => {
        for (const [json, { id, size }] of added) ids.set(json, { id, size })
      },
      data: mapped,
      definitions: Array.from(added.values(), ({ value }) => value),
      referencedBytes,
    }
  }
}

/**
Resolves pooled values of one recording in event order. References may only point to earlier definitions.
*/
export const createValueResolver = (): { define: (definitions: unknown) => void; resolve: (data: unknown) => unknown } => {
  const values: { size: number; value: unknown }[] = []
  let referencedBytes = 0
  return {
    define(definitions): void {
      if (!Array.isArray(definitions)) throw new TypeError('Invalid replay value definitions')
      for (const value of definitions) {
        const json = JSON.stringify(value) as string | undefined
        if (json === undefined) throw new TypeError('Invalid replay value definitions')
        values.push({ size: utf8Length(json), value })
      }
    },
    resolve: (data) =>
      mapMessageArguments(data, valuePositions, (value) => {
        if (typeof value !== 'number') return value
        if (!Number.isSafeInteger(value) || value < 0 || value >= values.length) throw new Error('Unknown replay value reference')
        const entry = values[value]
        // References share the parsed definition, so this bounds playback work rather than memory.
        referencedBytes += entry.size
        if (referencedBytes > maxReferencedValueBytes) throw new Error('Session replay expands beyond the size limit')
        return entry.value
      }),
  }
}
