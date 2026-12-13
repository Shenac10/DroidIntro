import { memo, useDeferredValue, useMemo, useState } from 'react'
import type { OsuDroidScore } from './api/osudroid'
import { formatScoreMods } from './engine/cinematicRenderer'

/** How many plays are revealed (and fetched, when needed) per click. */
export const LIBRARY_STEP = 50

interface BeatmapLibraryProps {
  hasProfile: boolean
  scores: OsuDroidScore[]
  collapsed: boolean
  mapQuery: string
  selectedMapHash: string
  selectedScoreId: number | null
  historyHasMore: boolean
  historyLoading: boolean
  historyError: string
  searchingAll: boolean
  searchProgress: number
  mapLoading: boolean
  mapError: string
  onToggle: () => void
  onMapQueryChange: (query: string) => void
  onSelectMap: (hash: string) => void
  onSelectScore: (score: OsuDroidScore) => void
  onLoadMore: () => Promise<void>
  onSearchAll: () => Promise<void>
}

interface ScoreRowProps {
  score: OsuDroidScore
  active: boolean
  onSelect: (score: OsuDroidScore) => void
}

// One row per score. Memoised so that the 4 Hz timeline updates of the preview (and every
// other App state change) never re-render hundreds of rows.
const ScoreRow = memo(function ScoreRow({ score, active, onSelect }: ScoreRowProps) {
  return (
    <button
      type="button"
      className={`library-score ${active ? 'active' : ''}`}
      onClick={() => onSelect(score)}
    >
      <span className="library-score-main">
        <strong>{score.filename}</strong>
        <small>
          {score.mark} · {(score.accuracy ?? 0).toFixed(2)}% · {score.combo != null ? `${score.combo}x` : '—'} · {formatScoreMods(score.mods)}
        </small>
      </span>
      <span className="library-score-pp">{(score.pp ?? 0).toFixed(2)} PP</span>
    </button>
  )
})

interface PlayedMap {
  hash: string
  name: string
  lowerName: string
  count: number
}

function BeatmapLibraryView({
  hasProfile,
  scores,
  collapsed,
  mapQuery,
  selectedMapHash,
  selectedScoreId,
  historyHasMore,
  historyLoading,
  historyError,
  searchingAll,
  searchProgress,
  mapLoading,
  mapError,
  onToggle,
  onMapQueryChange,
  onSelectMap,
  onSelectScore,
  onLoadMore,
  onSearchAll,
}: BeatmapLibraryProps) {
  const [visibleCount, setVisibleCount] = useState(LIBRARY_STEP)

  // Start again at 50 whenever the list changes meaning (another map filter or another player).
  // Adjusting state while rendering is the React-recommended way to reset it from props.
  const viewKey = `${selectedMapHash}|${scores.length === 0 ? 'empty' : 'loaded'}`
  const [lastViewKey, setLastViewKey] = useState(viewKey)
  if (viewKey !== lastViewKey) {
    setLastViewKey(viewKey)
    setVisibleCount(LIBRARY_STEP)
  }

  // Typing stays responsive even with thousands of scores: filtering follows at low priority.
  const deferredQuery = useDeferredValue(mapQuery)

  const playedMaps = useMemo<PlayedMap[]>(() => {
    const byHash = new Map<string, PlayedMap>()
    for (const score of scores) {
      const existing = byHash.get(score.hash)
      if (existing) {
        existing.count += 1
      } else {
        byHash.set(score.hash, {
          hash: score.hash,
          name: score.filename,
          lowerName: score.filename.toLowerCase(),
          count: 1,
        })
      }
    }
    return Array.from(byHash.values())
  }, [scores])

  const filteredMaps = useMemo(() => {
    const needle = deferredQuery.trim().toLowerCase()
    return playedMaps.filter((item) => item.lowerName.includes(needle)).slice(0, LIBRARY_STEP)
  }, [playedMaps, deferredQuery])

  const matchingScores = useMemo(
    () => (selectedMapHash ? scores.filter((score) => score.hash === selectedMapHash) : scores),
    [scores, selectedMapHash],
  )

  const visibleScores = matchingScores.slice(0, visibleCount)
  const hiddenCount = matchingScores.length - visibleScores.length
  const canShowMore = hiddenCount > 0
  const canLoadMore = !canShowMore && historyHasMore

  async function handleMore() {
    if (canShowMore) {
      setVisibleCount((count) => count + LIBRARY_STEP)
      return
    }
    if (!historyHasMore || historyLoading) return
    // The server answers in bigger pages; fetch the next one and reveal 50 of it.
    await onLoadMore()
    setVisibleCount((count) => count + LIBRARY_STEP)
  }

  return (
    <div className="field-group beatmap-library" style={{ marginTop: 18 }}>
      <button
        type="button"
        className="library-toggle"
        aria-expanded={!collapsed}
        onClick={onToggle}
      >
        <span>
          <strong>BEATMAP LIBRARY</strong>
          <small>
            {hasProfile
              ? `${playedMaps.length} maps · ${scores.length} scores loaded`
              : 'Load a player first'}
          </small>
        </span>
        <span className="library-arrow">{collapsed ? '＋' : '－'}</span>
      </button>

      {!collapsed && (
        <div className="library-content">
          <input
            className="library-search"
            value={mapQuery}
            onChange={(e) => onMapQueryChange(e.target.value)}
            placeholder="Search maps by name..."
            disabled={!hasProfile}
          />

          {mapQuery.trim() !== '' && historyHasMore && (
            <button
              type="button"
              className="library-action"
              onClick={() => void onSearchAll()}
              disabled={searchingAll || historyLoading}
            >
              {searchingAll ? `Searching... ${searchProgress}/100 pages` : 'Search entire history'}
            </button>
          )}

          {historyError && <p className="editor-error">{historyError}</p>}
          {historyLoading && <p className="field-hint">Loading scores...</p>}

          {filteredMaps.length > 0 && (
            <div className="library-map-list">
              {filteredMaps.map((item) => (
                <button
                  type="button"
                  key={item.hash}
                  className={`library-map ${selectedMapHash === item.hash ? 'active' : ''}`}
                  onClick={() => onSelectMap(item.hash)}
                >
                  <span>{item.name}</span>
                  <small>{item.count} plays</small>
                </button>
              ))}
            </div>
          )}

          <div className="library-score-heading">
            <strong>{selectedMapHash ? 'MAP SCORES' : 'RECENT SCORES'}</strong>
            <span>
              {visibleScores.length} shown · {matchingScores.length} loaded
            </span>
          </div>

          {selectedMapHash && (
            <button
              type="button"
              className="library-action"
              onClick={() => onSelectMap('')}
            >
              Show all scores
            </button>
          )}

          <div className="library-score-list">
            {visibleScores.map((score) => (
              <ScoreRow
                key={score.id}
                score={score}
                active={selectedScoreId === score.id}
                onSelect={onSelectScore}
              />
            ))}
          </div>

          {(canShowMore || canLoadMore) && (
            <button
              type="button"
              className="library-action"
              onClick={() => void handleMore()}
              disabled={historyLoading || searchingAll}
            >
              {historyLoading
                ? 'Loading...'
                : canShowMore
                  ? `Show ${Math.min(LIBRARY_STEP, hiddenCount)} more`
                  : `Load ${LIBRARY_STEP} more`}
            </button>
          )}
        </div>
      )}

      {mapLoading && <span className="field-hint">Loading beatmap details from Hinai...</span>}
      {mapError && <p className="editor-error">{mapError}</p>}
    </div>
  )
}

export const BeatmapLibrary = memo(BeatmapLibraryView)
