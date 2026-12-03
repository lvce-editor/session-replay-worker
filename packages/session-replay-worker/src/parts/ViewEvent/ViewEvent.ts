export interface TimelinePoint {
  left: number
  pointerId: number
  pointerType: string
  slider: boolean
  top: number
  width: number
  windowWidth: number
  x: number
}

export const playbackSpeeds: readonly number[] = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2]

export type ViewEvent =
  | { type: 'togglePlay'; now: number }
  | { type: 'tick'; now: number }
  | { type: 'seek'; position: number; now: number }
  | { type: 'seekBy'; offset: number; now: number }
  | { type: 'pointerDown'; point: TimelinePoint; now: number }
  | { type: 'pointerMove'; point: TimelinePoint; now: number }
  | { type: 'pointerUp'; pointerId: number }
  | { type: 'preview'; point: TimelinePoint }
  | { type: 'hidePreview' }
  | { type: 'setPlaybackSpeed'; speed: number; now: number }
  | { type: 'setPreviewEnabled'; enabled: boolean }
