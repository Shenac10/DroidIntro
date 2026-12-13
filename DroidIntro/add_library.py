from pathlib import Path
import re

p = Path("src/App.tsx")
s = p.read_text()

# 1. Imports
s = s.replace(
    "import { getProfile, type DroidProfile, type DroidPlay } from './api/osudroid'",
    "import { getProfile, getScores, type DroidProfile, type OsuDroidScore } from './api/osudroid'"
)

# 2. States
old = "const [selectedPlay, setSelectedPlay] = useState<DroidPlay | null>(null)"
new = """const [scores, setScores] = useState<OsuDroidScore[]>([])
  const [historyPage, setHistoryPage] = useState(0)
  const [historyHasMore, setHistoryHasMore] = useState(false)
  const [historyLoading, setHistoryLoading] = useState(false)
  const [historyError, setHistoryError] = useState('')
  const [historyCollapsed, setHistoryCollapsed] = useState(true)
  const [searchingAll, setSearchingAll] = useState(false)
  const [searchProgress, setSearchProgress] = useState(0)
  const [mapQuery, setMapQuery] = useState('')
  const [selectedMapHash, setSelectedMapHash] = useState('')"""

if old not in s:
    raise SystemExit("No encuentro el estado selectedPlay.")
s = s.replace(old, new, 1)

# 3. handleGenerate
generate = """async function handleGenerate() {
    setLoading(true)
    setError('')
    setHistoryError('')
    setScores([])
    setHistoryPage(0)
    setHistoryHasMore(false)
    setMapQuery('')
    setSelectedMapHash('')
    setHistoryCollapsed(true)

    try {
      const data = await getProfile(player)
      setProfile(data)
      setMapData(null)
      setMapError('')
      setBeatmap('')
      setAvatarError(false)
      setBannerError(false)
      setBackgroundError(false)

      try {
        const firstPage = await getScores({
          uid: data.UserId,
          order: 'date',
          page: 0
        })
        setScores(firstPage)
        setHistoryHasMore(firstPage.length === 100)
      } catch (err) {
        setHistoryError(err instanceof Error ? err.message : 'Could not load score history.')
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unknown error')
      setProfile(null)
    } finally {
      setLoading(false)
    }
  }"""

s, n = re.subn(
    r"async function handleGenerate\(\)\s*\{[\s\S]*?\n  \}",
    generate, s, count=1
)
if n != 1:
    raise SystemExit("No encuentro handleGenerate.")

# 4. Handlers and grouped maps
handlers = """async function handleSelectScore(score: OsuDroidScore) {
    setSelectedMapHash(score.hash)
    setMapData(null)
    setMapError('')
    setMapLoading(true)

    try {
      const data = await getBeatmapByMd5(score.hash)
      setMapData(data)
      setBeatmap(`${data.beatmapset.artist} - ${data.beatmapset.title} [${data.version}]`)
    } catch (err) {
      setMapError(err instanceof Error ? err.message : 'Beatmap lookup failed.')
    } finally {
      setMapLoading(false)
    }
  }

  async function loadMoreHistory() {
    if (!profile || historyLoading || !historyHasMore) return
    const nextPage = historyPage + 1
    setHistoryLoading(true)
    setHistoryError('')

    try {
      const nextScores = await getScores({
        uid: profile.UserId,
        order: 'date',
        page: nextPage
      })
      setScores(previous => [...previous, ...nextScores])
      setHistoryPage(nextPage)
      setHistoryHasMore(nextScores.length === 100)
    } catch (err) {
      setHistoryError(err instanceof Error ? err.message : 'Could not load more scores.')
    } finally {
      setHistoryLoading(false)
    }
  }

  async function searchAllHistory() {
    if (!profile || historyLoading || searchingAll || !historyHasMore) return
    setSearchingAll(true)
    setHistoryError('')
    setSearchProgress(0)

    let page = historyPage
    let hasMore = true
    let loaded = 0

    try {
      while (hasMore && loaded < 100) {
        page++
        const nextScores = await getScores({
          uid: profile.UserId,
          order: 'date',
          page
        })

        setScores(previous => {
          const known = new Set(previous.map(item => item.id))
          return [...previous, ...nextScores.filter(item => !known.has(item.id))]
        })

        loaded++
        setSearchProgress(loaded)
        setHistoryPage(page)
        hasMore = nextScores.length === 100
        setHistoryHasMore(hasMore)
      }
    } catch (err) {
      setHistoryError(err instanceof Error ? err.message : 'History search failed.')
    } finally {
      setSearchingAll(false)
    }
  }

  const playedMaps = Array.from(
    new Map(scores.map(score => [
      score.hash,
      {
        hash: score.hash,
        name: score.filename,
        count: scores.filter(item => item.hash === score.hash).length
      }
    ])).values()
  )

  const filteredMaps = playedMaps
    .filter(item => item.name.toLowerCase().includes(mapQuery.trim().toLowerCase()))
    .slice(0, 8)

  const selectedMapScores = scores.filter(
    score => !selectedMapHash || score.hash === selectedMapHash
  )

  """

s, n = re.subn(
    r"async function handleSelectPlay\(scoreId: string\)\s*\{[\s\S]*?\n  \}",
    handlers.rstrip(), s, count=1
)
if n != 1:
    raise SystemExit("No encuentro handleSelectPlay.")

# 5. Replace Top 50 selector
pos = s.find('<label htmlFor="top50">')
if pos < 0:
    raise SystemExit("No encuentro el selector Top 50.")

start = s.rfind('<div className="field-group">', 0, pos)
manual = s.find('<label htmlFor="beatmap">', pos)
end = s.rfind('<div className="field-group">', pos, manual)

if start < 0 or manual < 0 or end < 0:
    raise SystemExit("No puedo delimitar el selector Top 50.")

jsx = """<div className="field-group beatmap-library">
                  <button
                    type="button"
                    className="library-toggle"
                    aria-expanded={!historyCollapsed}
                    onClick={() => setHistoryCollapsed(value => !value)}
                  >
                    <span>
                      <strong>BEATMAP LIBRARY</strong>
                      <small>{profile ? `${playedMaps.length} maps · ${scores.length} scores loaded` : 'Load a player first'}</small>
                    </span>
                    <span className="library-arrow">{historyCollapsed ? '＋' : '－'}</span>
                  </button>

                  {!historyCollapsed && (
                    <div className="library-content">
                      <input
                        className="library-search"
                        value={mapQuery}
                        onChange={e => {
                          setMapQuery(e.target.value)
                          setSelectedMapHash('')
                        }}
                        placeholder="Search maps by name..."
                        disabled={!profile}
                      />

                      {mapQuery.trim() !== '' && historyHasMore && (
                        <button
                          type="button"
                          className="library-action"
                          onClick={() => void searchAllHistory()}
                          disabled={searchingAll || historyLoading}
                        >
                          {searchingAll ? `Searching... ${searchProgress}/100 pages` : 'Search entire history'}
                        </button>
                      )}

                      {historyError && <p className="editor-error">{historyError}</p>}
                      {historyLoading && <p className="field-hint">Loading scores...</p>}

                      {filteredMaps.length > 0 && (
                        <div className="library-map-list">
                          {filteredMaps.map(item => (
                            <button
                              type="button"
                              key={item.hash}
                              className={`library-map ${selectedMapHash === item.hash ? 'active' : ''}`}
                              onClick={() => setSelectedMapHash(item.hash)}
                            >
                              <span>{item.name}</span>
                              <small>{item.count} plays</small>
                            </button>
                          ))}
                        </div>
                      )}

                      {mapQuery.trim() !== '' && filteredMaps.length === 0 && (
                        <p className="field-hint">No matching maps in loaded scores.</p>
                      )}

                      <div className="library-score-heading">
                        <strong>{selectedMapHash ? 'MAP SCORES' : 'RECENT SCORES'}</strong>
                        <span>{selectedMapScores.length} loaded</span>
                      </div>

                      {selectedMapHash && (
                        <button
                          type="button"
                          className="library-action"
                          onClick={() => setSelectedMapHash('')}
                        >
                          Show all scores
                        </button>
                      )}

                      <div className="library-score-list">
                        {selectedMapScores.slice(0, 30).map(score => (
                          <button
                            type="button"
                            key={score.id}
                            className="library-score"
                            onClick={() => void handleSelectScore(score)}
                          >
                            <span className="library-score-main">
                              <strong>{score.filename}</strong>
                              <small>{score.mark} · {score.accuracy.toFixed(2)}% · {score.combo}x</small>
                            </span>
                            <span className="library-score-pp">{score.pp.toFixed(2)} PP</span>
                          </button>
                        ))}
                      </div>

                      {scores.length === 0 && !historyLoading && (
                        <p className="field-hint">No scores found for this player.</p>
                      )}

                      {historyHasMore && (
                        <button
                          type="button"
                          className="library-action"
                          onClick={() => void loadMoreHistory()}
                          disabled={historyLoading || searchingAll}
                        >
                          {historyLoading ? 'Loading...' : 'Load 100 more'}
                        </button>
                      )}
                    </div>
                  )}

                  {mapLoading && <span className="field-hint">Loading beatmap details...</span>}
                  {mapError && <p className="editor-error">{mapError}</p>}
                  {mapData && (
                    <div className="field-hint">
                      <strong>{mapData.beatmapset.artist} - {mapData.beatmapset.title}</strong>
                      <br />
                      {mapData.version} · {mapData.difficulty_rating.toFixed(2)}★
                      <br />
                      {mapData.bpm ?? '—'} BPM · CS {mapData.cs ?? '—'} · AR {mapData.ar ?? '—'} · OD {mapData.accuracy ?? '—'}
                    </div>
                  )}
                </div>

                """

s = s[:start] + jsx + s[end:]
p.write_text(s)
print("Biblioteca integrada correctamente.")