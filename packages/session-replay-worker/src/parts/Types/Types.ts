import type { ViewEvent } from '../ViewEvent/ViewEvent.ts'
import type { ViewRender } from '../ViewRender/ViewRender.ts'
export interface ReplayNode {
  attrs?: Record<string, string>
  checked?: boolean
  children?: ReplayNode[]
  scroll?: [number, number]
  svg?: boolean
  tag?: string
  text?: string | null
  value?: string
}

export type PointerPosition = [x: number, y: number]

export interface Frame<Style = string> {
  commandReplay?: boolean
  documentElement?: { className: string; style: string }
  dom: ReplayNode
  pointer?: PointerPosition
  styles: Style[]
  viewport: [number, number]
}

export type ReplayEvent<Style = string> = { sequence: number; timestamp: number } & (
  { type: 'frame'; data: Frame<Style> } | { type: 'message'; data: unknown } | { type: 'pointermove'; data: PointerPosition }
)

export interface SessionMetadata {
  createdAt: string
  id: string
  platform?: string
  userAgent?: string
  version: number
}

// Each version 2 or 3 event contributes definitions before resolving its references.
// Version 3 events can also define pooled command arguments (see ReplayValues).
export type StoredReplayEvent = ReplayEvent<string | number> & { styleDefinitions?: string[]; valueDefinitions?: unknown[] }

export interface Session extends SessionMetadata {
  events: StoredReplayEvent[]
}

export interface RecordingOptions {
  endpoint?: string
  local: boolean
  recordPointerMovement?: boolean
  token?: string
  upload: boolean
}

export interface RecordingStatus {
  bytes: number
  error: string
  events: number
  id?: string
  pending: number
  saved: number
  uploaded: number
}

export interface SeekResult {
  duration: number
  frame: Frame
  position: number
}

// Imported recordings are untrusted until validated by the worker.
export type ReplaySource = { localId: string } | { url: string } | { session: unknown }
export type RecordParams = [type: 'frame', data: Frame] | [type: 'message', data: unknown] | [type: 'pointermove', data: PointerPosition]

export interface WorkerCommands {
  'SessionReplay.create'(uid: number, enabled: boolean, assetBaseUrl?: string): ViewRender
  'SessionReplay.dispatch'(uid: number, event: ViewEvent, sequence: number): ViewRender
  'SessionReplay.dispose'(uid: number): void
  'SessionReplay.loadContent'(uid: number, source: ReplaySource): Promise<ViewRender>
  'SessionReplay.render'(uid: number): ViewRender
  export(): Session | Promise<Session>
  flush(): Promise<void>
  load(source: ReplaySource): Promise<SeekResult & { activity: number[] }>
  preview(timestamp: number): SeekResult
  proxy(port: MessagePort): MessagePort
  record(...params: RecordParams): Promise<void>
  seek(timestamp: number): SeekResult
  start(options: RecordingOptions, initialFrame?: Frame): Promise<string>
  status(): RecordingStatus
  stop(): Promise<void>
}

export interface ReplayClient {
  dispose(): void
  invoke<K extends keyof WorkerCommands>(method: K, ...params: Parameters<WorkerCommands[K]>): Promise<Awaited<ReturnType<WorkerCommands[K]>>>
  invokeAndTransfer<K extends keyof WorkerCommands>(
    method: K,
    ...params: Parameters<WorkerCommands[K]>
  ): Promise<Awaited<ReturnType<WorkerCommands[K]>>>
}

export interface PlayerOptions {
  /**
  Same-origin directory containing trusted icons, fonts, file-icons and extension images.
  */
  assetBaseUrl?: string | URL
  source: ReplaySource
  /**
  Enable timeline hover previews; otherwise use the saved player setting (default true).
  */
  timelinePreviewEnabled?: boolean
  workerUrl: string | URL
}
