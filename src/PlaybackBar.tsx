import { memo } from 'react'
import { stageAt, usePlayhead, type PlayheadStore, type TimelineLike } from './playhead'

export const StageLabel = memo(function StageLabel({ store, timeline }: { store: PlayheadStore; timeline: TimelineLike }) {
  const time = usePlayhead(store)
  return <span className="panel-label">REALTIME CANVAS STAGE · {stageAt(time, timeline)}</span>
})

export const TimeReadout = memo(function TimeReadout({ store, total }: { store: PlayheadStore; total: number }) {
  const time = usePlayhead(store)
  return (
    <span className="preview-status">
      {time.toFixed(1)}s / {total.toFixed(0)}s
    </span>
  )
})

export const ScrubBar = memo(function ScrubBar({
  store,
  total,
  disabled,
  onScrub,
}: {
  store: PlayheadStore
  total: number
  disabled: boolean
  onScrub: (seconds: number) => void
}) {
  const time = usePlayhead(store)
  return (
    <input
      type="range"
      className="scrubber"
      min={0}
      max={total - 0.05}
      step={0.05}
      value={time}
      disabled={disabled}
      onChange={(event) => onScrub(Number(event.target.value))}
    />
  )
})

export const SceneChips = memo(function SceneChips({
  store,
  timeline,
  disabled,
  onSeek,
}: {
  store: PlayheadStore
  timeline: TimelineLike
  disabled: boolean
  onSeek: (seconds: number) => void
}) {
  const time = usePlayhead(store)
  const stage = stageAt(time, timeline)
  const resultsStart = 11 + timeline.resultsShift
  const totalSeconds = Math.round(timeline.total)
  return (
    <div className={`scene-jump-bar${timeline.hasReplay ? ' has-replay' : ''}`}>
      <button type="button" className={`scene-chip ${stage === 'PLAYER' ? 'active' : ''}`} onClick={() => onSeek(0.8)} disabled={disabled}>
        01 · Player (0–5s)
      </button>
      <button type="button" className={`scene-chip ${stage === 'BEATMAP' ? 'active' : ''}`} onClick={() => onSeek(5.8)} disabled={disabled}>
        02 · Beatmap (5–{timeline.hasReplay ? Math.round(timeline.replayStart) : 11}s)
      </button>
      {timeline.hasReplay && (
        <button
          type="button"
          className={`scene-chip ${stage === 'REPLAY' ? 'active' : ''}`}
          onClick={() => onSeek(timeline.replayStart + 1.5)}
          disabled={disabled}
        >
          03 · Replay ({Math.round(timeline.replayStart)}–{Math.round(resultsStart)}s)
        </button>
      )}
      <button
        type="button"
        className={`scene-chip ${stage === 'RESULTS' ? 'active' : ''}`}
        onClick={() => onSeek(11.8 + timeline.resultsShift)}
        disabled={disabled}
      >
        {timeline.hasReplay ? '04' : '03'} · Results ({Math.round(resultsStart)}–{totalSeconds}s)
      </button>
    </div>
  )
})
