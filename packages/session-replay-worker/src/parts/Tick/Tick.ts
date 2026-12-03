import type { SessionReplayState } from '../SessionReplayState/SessionReplayState.ts'
import { seek } from '../Seek/Seek.ts'

export const getPlaybackPosition = (state: SessionReplayState, now: number): number =>
  state.playing ? (now - state.origin) * state.playbackSpeed : state.position

export const tick = (state: SessionReplayState, now: number): SessionReplayState =>
  state.playing ? seek(state, getPlaybackPosition(state, now), now) : state
