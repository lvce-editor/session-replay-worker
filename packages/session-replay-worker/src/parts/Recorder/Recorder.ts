import type { ReplayStorage } from '../Storage/Storage.ts'
import type { RecordingOptions, ReplayEvent, RecordParams, Session, SessionMetadata, WorkerCommands, RecordingStatus } from '../Types/Types.ts'
import { bytes, maxEventBytes, maxSessionBytes, version } from '../Protocol/Protocol.ts'

type TimerHandle = ReturnType<typeof globalThis.setTimeout>

interface RecorderDependencies {
  clearTimeout?: (handle: TimerHandle) => void
  fetch?: typeof globalThis.fetch
  /** Gzip upload bodies. Defaults to whether `CompressionStream` is available. */
  gzip?: boolean
  navigator?: Pick<Navigator, 'platform' | 'userAgent'>
  now?: () => number
  setTimeout?: (callback: () => void, delay: number) => TimerHandle
  storage?: Pick<ReplayStorage, 'append' | 'save'>
}

/** Buffered local events are committed to IndexedDB in one transaction per batch. */
export const localBatchDelay = 100
export const maxLocalBatchEvents = 100
const maxLocalBatchBytes = 1_000_000
/** Upload batches are measured on uncompressed JSON because the backend limit applies after decompression. */
const maxUploadBatchEvents = 250
const maxUploadBatchBytes = 800_000

interface SizedEvent {
  event: ReplayEvent
  size: number
}

interface LocalBatch {
  bytes: number
  committed: Promise<void>
  events: ReplayEvent[]
  reject: (error: unknown) => void
  resolve: () => void
}

const createLocalBatch = (): LocalBatch => {
  const { promise, reject, resolve } = Promise.withResolvers<void>()
  return { bytes: 0, committed: promise, events: [], reject, resolve }
}

const roundTimestamp = (milliseconds: number): number => Math.round(milliseconds * 10) / 10

const gzip = async (text: string): Promise<ArrayBuffer> =>
  new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer()

export const createRecorder = ({
  clearTimeout: cancel = globalThis.clearTimeout,
  fetch: request = globalThis.fetch,
  gzip: compress = typeof CompressionStream === 'function',
  navigator = globalThis.navigator,
  now = (): number => performance.now(),
  setTimeout: schedule = globalThis.setTimeout,
  storage,
}: RecorderDependencies): Pick<WorkerCommands, 'start' | 'record' | 'flush' | 'status'> & {
  export: () => Session
  flushLocal: () => Promise<void>
} => {
  let metadata: SessionMetadata
  let options: RecordingOptions
  const events: ReplayEvent[] = []
  const pending: SizedEvent[] = []
  let size = 0
  let origin = 0
  let remote: { id: string; uploadToken: string } | undefined
  let uploadPromise: Promise<void> | undefined
  let lastError = ''
  let saved = 0
  let uploaded = 0
  let localBatch: LocalBatch | undefined
  let localTimer: TimerHandle | undefined
  // Settles after every queued local batch and never rejects; a failed batch rejects its record() calls.
  let localWrites = Promise.resolve()

  const writeLocalBatch = (): void => {
    if (localTimer !== undefined) {
      cancel(localTimer)
      localTimer = undefined
    }
    const batch = localBatch
    if (!batch) return
    localBatch = undefined
    // Batches are written one after another, so events commit in sequence order.
    localWrites = localWrites.then(async () => {
      try {
        await storage!.append(metadata.id, batch.events)
        saved += batch.events.length
        batch.resolve()
      } catch (error) {
        batch.reject(error)
      }
    })
  }
  const queueLocal = (event: ReplayEvent, eventSize: number): Promise<void> => {
    localBatch ||= createLocalBatch()
    const batch = localBatch
    batch.events.push(event)
    batch.bytes += eventSize
    if (batch.events.length >= maxLocalBatchEvents || batch.bytes >= maxLocalBatchBytes) writeLocalBatch()
    else localTimer ??= schedule(writeLocalBatch, localBatchDelay)
    return batch.committed
  }
  /** Writes buffered local events now and waits until every queued local write has settled. */
  const flushLocal = async (): Promise<void> => {
    writeLocalBatch()
    await localWrites
  }
  const start = async (config: RecordingOptions): Promise<string> => {
    if (metadata) throw new Error('A session is already recording')
    options = config
    origin = now()
    metadata = {
      createdAt: new Date().toISOString(),
      id: crypto.randomUUID(),
      platform: navigator?.platform || '',
      userAgent: navigator?.userAgent || '',
      version,
    }
    // The metadata row is written once; event batches only write to the events store.
    if (options.local) await storage!.save(metadata, [])
    return metadata.id
  }
  const record = async (...[type, data]: RecordParams): Promise<void> => {
    if (!metadata) return
    const timestamp = Math.max(events.at(-1)?.timestamp || 0, roundTimestamp(now() - origin))
    const event = { data, sequence: events.length, timestamp, type } as ReplayEvent
    const eventSize = bytes(event)
    if (eventSize > maxEventBytes || size + eventSize > maxSessionBytes)
      throw new Error('Session replay storage limit reached; download this session and start a new one')
    size += eventSize
    events.push(event)
    if (options.upload) pending.push({ event, size: eventSize })
    if (options.local) await queueLocal(event, eventSize)
  }
  const encode = async (value: unknown): Promise<{ body: BodyInit; gzipped: boolean }> => {
    const json = JSON.stringify(value)
    return compress ? { body: await gzip(json), gzipped: true } : { body: json, gzipped: false }
  }
  const doUpload = async (): Promise<void> => {
    if (!options?.upload || pending.length === 0) return
    const endpoint = new URL(options.endpoint!)
    if (!['https:', 'http:'].includes(endpoint.protocol)) throw new Error('Invalid session replay backend URL')
    const send = async (url: URL, value: unknown): Promise<unknown> => {
      const { body, gzipped } = await encode(value)
      const response = await request(url, {
        body,
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          ...(gzipped && { 'Content-Encoding': 'gzip' }),
          ...(options.token && { Authorization: `Bearer ${options.token}` }),
        },
        method: 'POST',
        signal: AbortSignal.timeout(10_000),
      })
      if (!response.ok) throw new Error(`Session replay upload failed (${response.status})`)
      return response.json()
    }
    if (!remote)
      remote = (await send(endpoint, { createdAt: metadata.createdAt, platform: metadata.platform, userAgent: metadata.userAgent, version })) as {
        id: string
        uploadToken: string
      }
    while (pending.length > 0) {
      const batch: ReplayEvent[] = []
      let batchBytes = 0
      for (const { event, size: length } of pending) {
        // Stop at the request size boundary while retaining the remaining events.
        // eslint-disable-next-line unicorn/no-break-in-nested-loop
        if (batch.length > 0 && (batchBytes + length > maxUploadBatchBytes || batch.length >= maxUploadBatchEvents)) break
        batch.push(event)
        batchBytes += length
      }
      const url = new URL(endpoint)
      url.pathname = `${url.pathname.replace(/\/$/, '')}/${encodeURIComponent(remote.id)}/events`
      await send(url, { events: batch, uploadToken: remote.uploadToken })
      pending.splice(0, batch.length)
      uploaded += batch.length
    }
  }
  const flush = (): Promise<void> => {
    uploadPromise ||= doUpload()
      .then(
        () => {
          lastError = ''
        },
        (error) => {
          lastError = error.message
          throw error
        },
      )
      .finally(() => {
        uploadPromise = undefined
      })
    if (!options?.local) return uploadPromise
    // Storage errors are reported by record(); flushing only waits for local writes to settle.
    return Promise.all([flushLocal(), uploadPromise]).then(() => {})
  }
  return {
    export: (): Session => ({ ...metadata, events }),
    flush,
    flushLocal,
    record,
    start,
    status: (): RecordingStatus => ({
      bytes: size,
      error: lastError,
      events: events.length,
      id: metadata?.id,
      pending: pending.length,
      saved,
      uploaded,
    }),
  }
}
