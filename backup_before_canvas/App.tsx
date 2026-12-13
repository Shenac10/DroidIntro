import { useState } from 'react'
import './App.css'
import { getProfile, getScores, type DroidProfile, type OsuDroidScore } from './api/osudroid'
import { getBeatmapByMd5, type HinaiBeatmapLookup } from './api/hinai'

function App() {
  const [player, setPlayer] = useState('')
  const [beatmap, setBeatmap] = useState('')
  const [scores, setScores] = useState<OsuDroidScore[]>([])
  const [historyPage, setHistoryPage] = useState(0)
  const [historyHasMore, setHistoryHasMore] = useState(false)
  const [historyLoading, setHistoryLoading] = useState(false)
  const [historyError, setHistoryError] = useState('')
  const [historyCollapsed, setHistoryCollapsed] = useState(true)
  const [searchingAll, setSearchingAll] = useState(false)
  const [searchProgress, setSearchProgress] = useState(0)
  const [mapQuery, setMapQuery] = useState('')
  const [selectedMapHash, setSelectedMapHash] = useState('')
  const [selectedScore, setSelectedScore] = useState<OsuDroidScore | null>(null)
  const [mapData, setMapData] = useState<HinaiBeatmapLookup | null>(null)
  const [mapLoading, setMapLoading] = useState(false)
  const [mapError, setMapError] = useState('')
  const [advanced, setAdvanced] = useState(false)
  const [profile, setProfile] = useState<DroidProfile | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [avatarError, setAvatarError] = useState(false)
  const [bannerError, setBannerError] = useState(false)
  const [backgroundError, setBackgroundError] = useState(false)

  async function handleGenerate() {
    setLoading(true)
    setError('')
    setHistoryError('')
    setScores([])
    setHistoryPage(0)
    setHistoryHasMore(false)
    setMapQuery('')
    setSelectedMapHash('')
    setSelectedScore(null)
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
  }


  async function handleSelectScore(score: OsuDroidScore) {
    setSelectedScore(score)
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

  return (
    <main className="app">
      <header className="topbar">
        <a className="brand" href="#">
          <span className="brand-icon">D</span>
          <span>Droid<span className="brand-accent">Intro</span></span>
        </a>
        <span className="version">BETA · 0.1.0</span>
      </header>

      <section className="workspace">
        <div className="heading">
          <span className="eyebrow">OSU!DROID INTRO GENERATOR</span>
          <h1>Create your <span>moment.</span></h1>
          <p>Transform your gameplay into a cinematic experience.</p>
        </div>

        <div className="editor-grid">
          <section className="preview-panel">
            <div className="panel-heading">
              <div>
                <span className="panel-label">LIVE PREVIEW</span>
                <h2>Your introduction</h2>
              </div>
              <span className="preview-status">
                {profile ? 'PROFILE LOADED' : 'PREVIEW'}
              </span>
            </div>

            <div className="preview">
              {profile && (
                <img
                  className="preview-background"
                  src={
                    !bannerError
                      ? `https://new.osudroid.moe/api2/frontend/banner/userid/${profile.UserId}`
                      : !backgroundError
                        ? `https://new.osudroid.moe/api2/frontend/avatar/userid/${profile.UserId}?size=256`
                        : ''
                  }
                  alt=""
                  onError={() => {
                    if (!bannerError) {
                      setBannerError(true)
                    } else {
                      setBackgroundError(true)
                    }
                  }}
                />
              )}
              <div className="preview-overlay" />
              <div className="preview-glow" />
              <div className="preview-scenes">
                <section className="cinematic-scene scene-player">
                  <span className="preview-overline">PLAYER PRESENTATION</span>
                  <div className="avatar-placeholder">
                    {profile && !avatarError ? (
                      <img
                        src={`https://new.osudroid.moe/api2/frontend/avatar/userid/${profile.UserId}?size=256`}
                        alt={`${profile.Username} avatar`}
                        onError={() => setAvatarError(true)}
                      />
                    ) : (
                      profile ? profile.Username.charAt(0).toUpperCase() : '?'
                    )}
                  </div>
                  <h2>{profile?.Username ?? 'YOUR NAME'}</h2>
                  <span className="preview-subtitle">
                    {profile
                      ? `OSU!DROID PLAYER · ${profile.Region.toUpperCase()}`
                      : 'OSU!DROID PLAYER'}
                  </span>
                  {profile && (
                    <div className="profile-stats">
                      <div>
                        <strong>#{profile.GlobalRank.toLocaleString()}</strong>
                        <span>GLOBAL RANK</span>
                      </div>
                      <div>
                        <strong>#{profile.CountryRank.toLocaleString()}</strong>
                        <span>NATIONAL RANK</span>
                      </div>
                      <div>
                        <strong>{profile.OverallPP.toLocaleString()}</strong>
                        <span>TOTAL PP</span>
                      </div>
                      <div>
                        <strong>{(profile.OverallAccuracy * 100).toFixed(2)}%</strong>
                        <span>ACCURACY</span>
                      </div>
                    </div>
                  )}
                  <span className="scene-caption">
                    {profile ? `${profile.OverallPlaycount.toLocaleString()} PLAYS` : 'PLAYER PROFILE'}
                  </span>
                </section>

                <section className="cinematic-scene scene-beatmap">
                  <span className="preview-overline">NOW PLAYING</span>
                  {mapData?.beatmapset.covers?.['cover@2x'] ||
                   mapData?.beatmapset.covers?.cover ||
                   mapData?.beatmapset.covers?.card ? (
                    <img
                      className="scene-map-cover"
                      src={
                        mapData.beatmapset.covers['cover@2x'] ??
                        mapData.beatmapset.covers.cover ??
                        mapData.beatmapset.covers.card
                      }
                      alt="Beatmap cover"
                    />
                  ) : (
                    <div className="scene-map-cover scene-map-placeholder">♫</div>
                  )}
                  <h2>{mapData?.beatmapset.title ?? (beatmap.trim() || 'BEATMAP REVEAL')}</h2>
                  <span className="preview-subtitle">
                    {mapData
                      ? `${mapData.beatmapset.artist} · ${mapData.beatmapset.creator}`
                      : 'BEATMAP INFORMATION'}
                  </span>
                  <div className="scene-map-details">
                    <div>
                      <strong>{mapData?.version ?? '—'}</strong>
                      <span>DIFFICULTY</span>
                    </div>
                    <div>
                      <strong>{mapData ? `${mapData.difficulty_rating.toFixed(2)}★` : '—'}</strong>
                      <span>STAR RATING</span>
                    </div>
                    <div>
                      <strong>{mapData?.bpm ?? '—'}</strong>
                      <span>BPM</span>
                    </div>
                    <div>
                      <strong>{mapData?.total_length != null
                        ? `${Math.floor(mapData.total_length / 60)}:${String(mapData.total_length % 60).padStart(2, '0')}`
                        : '—'}</strong>
                      <span>DURATION</span>
                    </div>
                  </div>
                </section>

                <section className="cinematic-scene scene-results">
                  <div className="scene-results-player">
                    <div className="avatar-placeholder">
                      {profile && !avatarError ? (
                        <img
                          src={`https://new.osudroid.moe/api2/frontend/avatar/userid/${profile.UserId}?size=256`}
                          alt={`${profile.Username} avatar`}
                          onError={() => setAvatarError(true)}
                        />
                      ) : '?'}
                    </div>
                    <strong>{profile?.Username ?? 'PLAYER'}</strong>
                    <span>OSU!DROID</span>
                  </div>
                  <div className="scene-results-data">
                    <span className="preview-overline">PERFORMANCE RESULTS</span>
                    <h2>{selectedScore?.mark ?? '—'}</h2>
                    <div className="scene-result-grid">
                      <div>
                        <strong>{selectedScore?.score.toLocaleString() ?? '—'}</strong>
                        <span>SCORE</span>
                      </div>
                      <div>
                        <strong>{selectedScore ? `${selectedScore.accuracy.toFixed(2)}%` : '—'}</strong>
                        <span>ACCURACY</span>
                      </div>
                      <div>
                        <strong>{selectedScore?.combo != null ? `${selectedScore.combo}x` : '—'}</strong>
                        <span>MAX COMBO</span>
                      </div>
                      <div>
                        <strong>{selectedScore?.pp != null ? selectedScore.pp.toFixed(2) : '—'}</strong>
                        <span>PERFORMANCE</span>
                      </div>
                      <div>
                        <strong>{selectedScore?.miss ?? '—'}</strong>
                        <span>MISSES</span>
                      </div>
                    </div>
                    <span className="scene-mods">
                      MODS: {selectedScore?.mods == null
                        ? '—'
                        : JSON.stringify(selectedScore.mods)}
                    </span>
                  </div>
                </section>
              </div>

              <span className="preview-resolution">16:9 · 1920 × 1080</span>
            </div>

            <div className="timeline">
              <span className="timeline-dot active" />
              <span className="timeline-line" />
              <span className="timeline-dot" />
              <span className="timeline-line" />
              <span className="timeline-dot" />
            </div>

            <div className="timeline-labels">
              <span>Player</span>
              <span>Beatmap</span>
              <span>Results</span>
            </div>
          </section>

          <aside className="settings-panel">
            <div className="panel-heading">
              <div>
                <span className="panel-label">CONFIGURATION</span>
                <h2>Build your intro</h2>
              </div>
              <span className="step-count">01 / 03</span>
            </div>

            <div className="field-group">
              <label htmlFor="player">PLAYER</label>
              <input
                id="player"
                value={player}
                onChange={(e) => setPlayer(e.target.value)}
                placeholder="Enter player UID or username"
              />
              <span className="field-hint">
                Your osu!droid profile will be used.
              </span>
            </div>

            <div className="field-group beatmap-library">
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
                              <small>{score.mark} · {(score.accuracy ?? 0).toFixed(2)}% · {score.combo}x</small>
                            </span>
                            <span className="library-score-pp">{(score.pp ?? 0).toFixed(2)} PP</span>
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

                <div className="field-group">
                  <label htmlFor="beatmap">MANUAL BEATMAP</label>
                  <input
                    id="beatmap"
                    value={beatmap}
                    onChange={(e) => {
                      setBeatmap(e.target.value)
                      setSelectedMapHash('')
                      setSelectedScore(null)
                      setMapData(null)
                      setMapError('')
                    }}
                    placeholder="Enter beatmap ID or title"
                  />
                  <span className="field-hint">
                    You can also enter a beatmap manually.
                  </span>
                </div>

            <button
              className="advanced-toggle"
              onClick={() => setAdvanced(!advanced)}
              type="button"
            >
              <span>Advanced settings</span>
              <span>{advanced ? '−' : '+'}</span>
            </button>

            {advanced && (
              <div className="advanced-content">
                <div className="field-group">
                  <label>COLOR PALETTE</label>
                  <div className="palette-options">
                    <span className="color-swatch violet" />
                    <span className="color-swatch cyan" />
                    <span className="color-swatch pink" />
                    <span className="color-swatch blue" />
                  </div>
                  <span className="field-hint">
                    More customization options coming soon.
                  </span>
                </div>
              </div>
            )}

            <button
              className="generate-button"
              type="button"
              onClick={handleGenerate}
              disabled={loading || !player.trim()}
            >
              {loading ? 'Loading profile...' : 'Generate introduction'}
              <span>↗</span>
            </button>

            {error && <p className="editor-error">{error}</p>}

            <p className="editor-note">
              Your introduction will be customized around your gameplay.
            </p>
          </aside>
        </div>
      </section>

      <footer className="footer">
        <span>DROIDINTRO</span>
        <span>MADE FOR THE OSU!DROID COMMUNITY</span>
      </footer>
    </main>
  )
}

export default App
