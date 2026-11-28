import type { ReplayStorage } from '../Storage/Storage.ts'
import type { RecordingOptions, StoredReplayEvent, RecordParams, Session, SessionMetadata, WorkerCommands, RecordingStatus } from '../Types/Types.ts'
import { bytes, maxEventBytes, maxSessionBytes, version } from '../Protocol/Protocol.ts'
import { mapMessageStyles } from '../ReplayStylesheets/ReplayStylesheets.ts'

interface RecorderDependencies {
  fetch?: typeof globalThis.fetch
  navigator?: Pick<Navigator, 'platform' | 'userAgent'>
  now?: () => number
  storage?: Pick<ReplayStorage, 'save'>
}

export const createRecorder = ({
  fetch: request = globalThis.fetch,
  navigator = globalThis.navigator,
  now = (): number => performance.now(),
  storage,
}: RecorderDependencies): Pick<WorkerCommands, 'start' | 'record' | 'flush' | 'status'> & { export: () => Session } => {
  let metadata: SessionMetadata
  let options: RecordingOptions
  const events: StoredReplayEvent[] = []
  const pending: StoredReplayEvent[] = []
  const stylesheetIds = new Map<string, number>()
  let uploadBatch: StoredReplayEvent[] | undefined
  let size = 0
  let origin = 0
  let remote: { id: string; uploadToken: string } | undefined
  let uploadPromise: Promise<void> | undefined
  let lastError = ''
  let localWrites = Promise.resolve()
  let saved = 0
  let uploaded = 0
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
    if (options.local) await storage!.save(metadata, [])
    return metadata.id
  }
  const record = async (...[type, data]: RecordParams): Promise<void> => {
    if (!metadata || (type === 'pointermove' && options.recordPointerMovement === false)) return
    const newStyles = new Map<string, number>()
    const intern = (value: unknown): number => {
      if (typeof value !== 'string') throw new Error('Invalid replay stylesheet text')
      const id = stylesheetIds.get(value) ?? newStyles.get(value)
      if (id !== undefined) return id
      const next = stylesheetIds.size + newStyles.size
      newStyles.set(value, next)
      return next
    }
    const sequence = events.length
    const timestamp = Math.max(events.at(-1)?.timestamp || 0, now() - origin)
    let event: StoredReplayEvent
    switch (type) {
      case 'frame':
        event = { data: { ...data, styles: data.styles.map(intern) }, sequence, timestamp, type }
        break
      case 'message':
        event = { data: mapMessageStyles(data, intern), sequence, timestamp, type }
        break
      case 'pointermove':
        event = { data, sequence, timestamp, type }
        break
    }
    if (newStyles.size > 0) {
      // The browser fixture compiles against an ES2023 standard library.
      // eslint-disable-next-line unicorn/prefer-iterator-to-array
      event.styleDefinitions = [...newStyles.keys()]
    }
    const eventSize = bytes(event)
    if (eventSize > maxEventBytes || size + eventSize > maxSessionBytes)
      throw new Error('Session replay storage limit reached; download this session and start a new one')
    for (const [text, id] of newStyles) stylesheetIds.set(text, id)
    size += eventSize
    events.push(event)
    if (options.upload) pending.push(event)
    if (options.local) {
      // A failed local write must not leave later events with missing definitions.
      localWrites = localWrites.then(() => storage!.save(metadata, [event]))
      await localWrites
      saved++
    }
  }
  const doUpload = async (): Promise<void> => {
    if (!options?.upload || pending.length === 0) return
    const endpoint = new URL(options.endpoint!)
    if (!['https:', 'http:'].includes(endpoint.protocol)) throw new Error('Invalid session replay backend URL')
    const headers = { 'Content-Type': 'application/json', ...(options.token && { Authorization: `Bearer ${options.token}` }) }
    const send = async (url: URL, body: unknown): Promise<unknown> => {
      const response = await request(url, {
        body: JSON.stringify(body),
        credentials: 'include',
        headers,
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
      if (!uploadBatch) {
        uploadBatch = []
        let batchBytes = 0
        for (const event of pending) {
          const length = bytes(event)
          // Stop at the request size boundary while retaining the remaining events.
          // eslint-disable-next-line unicorn/no-break-in-nested-loop
          if (uploadBatch.length > 0 && (batchBytes + length > 800_000 || uploadBatch.length >= 250)) break
          uploadBatch.push(event)
          batchBytes += length
        }
      }
      const url = new URL(endpoint)
      url.pathname = `${url.pathname.replace(/\/$/, '')}/${encodeURIComponent(remote.id)}/events`
      // A response can be lost after the backend reserves this exact payload.
      await send(url, { events: uploadBatch, uploadToken: remote.uploadToken })
      pending.splice(0, uploadBatch.length)
      uploaded += uploadBatch.length
      uploadBatch = undefined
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
    return uploadPromise
  }
  return {
    export: (): Session => ({ ...metadata, events }),
    flush,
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
