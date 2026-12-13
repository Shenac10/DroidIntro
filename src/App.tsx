import { useEffect, useMemo, useRef, useState } from 'react'
import './App.css'
import { getModsForScore, getProfile, getScores, type DroidProfile, type OsuDroidScore } from './api/osudroid'
import { getExactBeatmap, type HinaiBeatmapLookup } from './api/hinai'
import {
  createBlurredTexture,
  formatScoreMods,
  renderFrame,
  TOTAL_DURATION,
  type RenderTextures,
} from './engine/cinematicRenderer'
import { EXPORT_PRESETS, EXPORT_RESOLUTIONS, EXPORT_FRAME_RATES, exportIntroVideo, type ExportPreset } from './engine/videoExporter'
import { buildTimelineCues, scheduleSoundCue } from './engine/audioCues'

function loadCorsImage(url: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.onload = () => resolve(img)
    img.onerror = () => resolve(null)
    img.src = url
  })
}

/** Tries each URL in order and resolves with the first image that loads (CORS-enabled), or null. */
async function loadFirstImage(urls: Array<string | null | undefined>): Promise<HTMLImageElement | null> {
  const unique = Array.from(new Set(urls.filter((url): url is string => Boolean(url))))
  for (const url of unique) {
    const img = await Promise.race([
      loadCorsImage(url),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 9000)),
    ])
    if (img && img.naturalWidth > 0) return img
  }
  return null
}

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
  const [profile, setProfile] = useState<DroidProfile | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  const [playing, setPlaying] = useState(true)
  const [audioEnabled, setAudioEnabled] = useState(false)
  const [timelineTime, setTimelineTime] = useState(0)
  const [preset, setPreset] = useState<ExportPreset>(EXPORT_PRESETS[0])
  const [exporting, setExporting] = useState(false)
  const [exportProgress, setExportProgress] = useState(0)
  const [exportMessage, setExportMessage] = useState('')
  const [accentPrimary, setAccentPrimary] = useState('#a78bfa')
  const [accentSecondary, setAccentSecondary] = useState('#67e8f9')
  const [materialYou, setMaterialYou] = useState(false)
  const [assetsVersion, setAssetsVersion] = useState(0)

  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const audioContextRef = useRef<AudioContext | null>(null)
  const texturesRef = useRef<RenderTextures>({
    avatar: null,
    bannerBlurred: null,
    cover: null,
    coverBlurred: null,
    beatmapBackground: null,
    beatmapBackgroundBlurred: null,
  })
  const timeRef = useRef(0)
  const exportAbortRef = useRef<AbortController | null>(null)
  const downloadUrlRef = useRef<string | null>(null)
  const [downloadLink, setDownloadLink] = useState<{ url: string; name: string } | null>(null)
  const mapRequestRef = useRef(0)
  const profileRequestRef = useRef(0)

  useEffect(() => {
    let cancelled = false
    async function loadPlayerAssets() {
      if (!profile) {
        texturesRef.current.avatar = null
        texturesRef.current.bannerBlurred = null
        return
      }
      const avatarUrl = `https://new.osudroid.moe/api2/frontend/avatar/userid/${profile.UserId}?size=256`
      const bannerUrl = `https://new.osudroid.moe/api2/frontend/banner/userid/${profile.UserId}`

      const [avatarImg, bannerImg] = await Promise.all([
        loadCorsImage(avatarUrl),
        loadCorsImage(bannerUrl),
      ])
      if (cancelled) return
      texturesRef.current.avatar = avatarImg
      const bgSource = bannerImg ?? avatarImg
      texturesRef.current.bannerBlurred = bgSource ? createBlurredTexture(bgSource, 1600, 900, 42) : null
      setAssetsVersion((version) => version + 1)
    }
    void loadPlayerAssets()
    return () => {
      cancelled = true
    }
  }, [profile])

  useEffect(() => {
    let cancelled = false
    async function loadCoverAsset() {
      if (!mapData) {
        texturesRef.current.cover = null
        texturesRef.current.coverBlurred = null
        texturesRef.current.beatmapBackground = null
        texturesRef.current.beatmapBackgroundBlurred = null
        setAssetsVersion((version) => version + 1)
        return
      }

      const setId = mapData.beatmapset_id
      const covers = mapData.beatmapset.covers
      const bancho = (file: string) => `https://assets.ppy.sh/beatmaps/${setId}/covers/${file}`

      // Full-size background first (this is what the second scene shows behind everything)...
      const backgroundPromise = loadFirstImage([
        `https://mirror.hinamizawa.ai/v3/osu/beatmaps/bg/${setId}`,
        bancho('raw.jpg'),
        covers?.['cover@2x'],
        covers?.cover,
        bancho('cover@2x.jpg'),
        bancho('cover.jpg'),
        covers?.card,
        `https://b.ppy.sh/thumb/${setId}l.jpg`,
      ])
      // ...and a cover for the round medallion.
      const coverPromise = loadFirstImage([
        covers?.['cover@2x'],
        covers?.cover,
        bancho('cover@2x.jpg'),
        bancho('cover.jpg'),
        covers?.card,
        `https://mirror.hinamizawa.ai/v3/osu/beatmaps/bg/${setId}`,
        bancho('raw.jpg'),
      ])

      const [backgroundImg, coverImg] = await Promise.all([backgroundPromise, coverPromise])
      if (cancelled) return

      const medallionImg = coverImg ?? backgroundImg
      texturesRef.current.cover = medallionImg
      texturesRef.current.coverBlurred = medallionImg ? createBlurredTexture(medallionImg, 1200, 1200, 30) : null
      texturesRef.current.beatmapBackground = backgroundImg
      // Softer blur at a higher resolution than the profile banner so the map art stays recognisable.
      texturesRef.current.beatmapBackgroundBlurred = backgroundImg
        ? createBlurredTexture(backgroundImg, 1280, 720, 34)
        : null
      setAssetsVersion((version) => version + 1)
    }
    void loadCoverAsset()
    return () => {
      cancelled = true
    }
  }, [mapData])

  useEffect(() => {
    let rafId = 0
    let lastTs = performance.now()
    let lastUiSync = 0
    const canvas = canvasRef.current
    const ctx = canvas?.getContext('2d', { alpha: false, desynchronized: true }) ?? null

    const draw = () => {
      if (!canvas || !ctx) return
      renderFrame(
        ctx,
        {
          profile,
          selectedScore,
          mapData,
          manualBeatmapTitle: beatmap,
          textures: texturesRef.current,
          accentPrimary,
          accentSecondary,
          materialYou,
        },
        timeRef.current,
        canvas.width,
        canvas.height,
      )
    }

    const tick = (now: number) => {
      const dt = Math.min(0.05, (now - lastTs) / 1000)
      lastTs = now
      if (playing && !exporting) {
        timeRef.current = (timeRef.current + dt) % TOTAL_DURATION
        if (now - lastUiSync > 240) {
          lastUiSync = now
          setTimelineTime(timeRef.current)
        }
      }
      draw()
      if (playing && !exporting) rafId = requestAnimationFrame(tick)
    }

    // A paused preview is a still frame: render once instead of repainting forever.
    if (playing && !exporting) rafId = requestAnimationFrame(tick)
    else draw()

    return () => {
      if (rafId) cancelAnimationFrame(rafId)
    }
  }, [playing, exporting, profile, selectedScore, mapData, beatmap, accentPrimary, accentSecondary, materialYou, assetsVersion])

  useEffect(() => {
    if (playing || exporting) return
    const canvas = canvasRef.current
    const ctx = canvas?.getContext('2d', { alpha: false, desynchronized: true })
    if (!canvas || !ctx) return
    renderFrame(
      ctx,
      {
        profile,
        selectedScore,
        mapData,
        manualBeatmapTitle: beatmap,
        textures: texturesRef.current,
        accentPrimary,
        accentSecondary,
        materialYou,
      },
      timeRef.current,
      canvas.width,
      canvas.height,
    )
  }, [timelineTime, playing, exporting, profile, selectedScore, mapData, beatmap, accentPrimary, accentSecondary, materialYou, assetsVersion])

  function seekTo(seconds: number) {
    const clamped = Math.max(0, Math.min(TOTAL_DURATION - 0.01, seconds))
    timeRef.current = clamped
    setTimelineTime(clamped)
  }

  async function handleGenerate() {
    const requestId = ++profileRequestRef.current
    mapRequestRef.current++
    setLoading(true)
    setError('')
    setHistoryError('')
    setScores([])
    setHistoryPage(0)
    setHistoryHasMore(false)
    setMapQuery('')
    setSelectedMapHash('')
    setSelectedScore(null)
    setHistoryCollapsed(false)

    try {
      const data = await getProfile(player)
      if (requestId !== profileRequestRef.current) return
      setProfile(data)
      setMapData(null)
      setMapError('')
      setBeatmap('')
      seekTo(0)
      setPlaying(true)

      try {
        const firstPage = await getScores({
          uid: data.UserId,
          order: 'date',
          page: 0,
        })
        setScores(firstPage)
        setHistoryHasMore(firstPage.length === 100)
        if (firstPage.length > 0) {
          void handleSelectScore(firstPage[0], false)
        }
      } catch (err) {
        setHistoryError(err instanceof Error ? err.message : 'Could not load score history.')
      }
    } catch (err) {
      if (requestId === profileRequestRef.current) {
        setError(err instanceof Error ? err.message : 'Unknown error')
        setProfile(null)
      }
    } finally {
      if (requestId === profileRequestRef.current) setLoading(false)
    }
  }

  async function handleSelectScore(score: OsuDroidScore, jumpToResults = false) {
    const requestId = ++mapRequestRef.current
    setSelectedScore(score)
    setSelectedMapHash(score.hash)
    setMapData(null)
    setMapError('')
    setMapLoading(true)
    if (jumpToResults) {
      seekTo(11.1)
    }

    // score-search does not include mods: fetch them from the leaderboard in parallel with the map.
    void getModsForScore(score.hash, score.id, score.uid)
      .then((mods) => {
        if (!mods || requestId !== mapRequestRef.current) return
        setSelectedScore((current) => (current?.id === score.id ? { ...current, mods } : current))
        setScores((previous) => previous.map((item) => (item.id === score.id ? { ...item, mods } : item)))
      })
      .catch((err) => console.warn('[DroidIntro] No se pudieron recuperar los mods:', err))

    try {
      const data = await getExactBeatmap(score.hash)
      if (requestId !== mapRequestRef.current) return
      setMapData(data)
      setBeatmap(`${data.beatmapset.artist} - ${data.beatmapset.title} [${data.version}]`)
    } catch (err) {
      if (requestId === mapRequestRef.current) {
        setMapError(err instanceof Error ? err.message : 'Beatmap lookup failed.')
      }
    } finally {
      if (requestId === mapRequestRef.current) setMapLoading(false)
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
        page: nextPage,
      })
      setScores((previous) => [...previous, ...nextScores])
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
          page,
        })

        setScores((previous) => {
          const known = new Set(previous.map((item) => item.id))
          return [...previous, ...nextScores.filter((item) => !known.has(item.id))]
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

  async function handleExportVideo() {
    if (exporting) return
    setExporting(true)
    setExportProgress(0)
    setExportMessage('')
    if (downloadUrlRef.current) { URL.revokeObjectURL(downloadUrlRef.current); downloadUrlRef.current = null }
    setDownloadLink(null)
    const controller = new AbortController()
    exportAbortRef.current = controller

    try {
      const result = await exportIntroVideo(
        {
          profile,
          selectedScore,
          mapData,
          manualBeatmapTitle: beatmap,
          textures: texturesRef.current,
          accentPrimary,
          accentSecondary,
          materialYou,
          audioUrl,
        },
        preset,
        (ratio) => setExportProgress(ratio),
        controller.signal,
      )

      const url = URL.createObjectURL(result.blob)
      const a = document.createElement('a')
      const safeUser = (profile?.Username ?? 'player').replace(/[^a-zA-Z0-9_-]/g, '_')
      const fileName = `DroidIntro_${safeUser}_${preset.width}x${preset.height}_${preset.fps}fps.${result.extension}`
      a.href = url
      a.download = fileName
      document.body.appendChild(a)
      a.click()
      a.remove()
      downloadUrlRef.current = url
      setDownloadLink({ url, name: fileName })
      setExportMessage(
        result.mode === 'exact'
          ? `Vídeo exportado (${result.extension.toUpperCase()} · ${preset.width}×${preset.height} · ${preset.fps} FPS reales).`
          : `Vídeo exportado (${result.extension.toUpperCase()} · ${preset.width}×${preset.height}). Este navegador no soporta la exportación exacta (WebCodecs), así que se grabó en tiempo real y los FPS reales pueden ser menores que ${preset.fps}. Usa Chrome o Edge recientes para obtener ${preset.fps} FPS exactos.`,
        )
    } catch (err) {
      setExportMessage(err instanceof Error ? err.message : 'No se pudo exportar el vídeo.')
    } finally {
      setExporting(false)
      exportAbortRef.current = null
    }
  }

  const playedMaps = useMemo(() => {
    const counts = new Map<string, { hash: string; name: string; count: number }>()
    for (const score of scores) {
      const existing = counts.get(score.hash)
      if (existing) {
        existing.count += 1
      } else {
        counts.set(score.hash, { hash: score.hash, name: score.filename, count: 1 })
      }
    }
    return Array.from(counts.values())
  }, [scores])

  const filteredMaps = playedMaps
    .filter((item) => item.name.toLowerCase().includes(mapQuery.trim().toLowerCase()))
    .slice(0, 8)

  const selectedMapScores = scores.filter(
    (score) => !selectedMapHash || score.hash === selectedMapHash,
  )

  // Resolve the preview for this exact difficulty so alternate AudioFilename entries are respected.
  const audioUrl = mapData?.id
    ? `https://mirror.hinamizawa.ai/v3/osu/beatmaps/b/${mapData.id}/preview`
    : ''

  useEffect(() => {
    const audio = audioRef.current
    if (!audio || !audioUrl) {
      audio?.pause()
      return
    }
    audio.src = audioUrl
    audio.load()
    return () => audio.pause()
  }, [audioUrl])

  useEffect(() => () => {
    audioRef.current?.pause()
    if (audioContextRef.current && audioContextRef.current.state !== 'closed') {
      void audioContextRef.current.close()
    }
  }, [])

  // Drive preview playback from the same frame clock as the canvas. This keeps
  // the song running under the results scene and fades it smoothly to silence.
  useEffect(() => {
    const audio = audioRef.current
    if (!audio || !audioEnabled || !playing || !audioUrl) {
      audio?.pause()
      return
    }

    const mapStart = 5.35
    // Match the beatmap card's visual fade-out exactly.
    const fadeStart = 10.2
    const fadeEnd = 10.95
    let rafId = 0
    let lastSync = 0

    const syncAudio = (now: number) => {
      const t = timeRef.current
      if (t < mapStart || t >= TOTAL_DURATION) {
        audio.pause()
      } else {
        const target = Math.max(0, t - mapStart)
        const fade = t <= fadeStart
          ? 1
          : Math.max(0, 1 - (t - fadeStart) / (fadeEnd - fadeStart))
        audio.volume = 0.20 * fade
        if (Number.isFinite(audio.duration) && Math.abs(audio.currentTime - target) > 0.5) {
          audio.currentTime = Math.min(target, Math.max(0, audio.duration - 0.05))
        }
        if (audio.paused) void audio.play().catch(() => undefined)
        // Small drift corrections are enough; avoid seeking on every animation frame.
        if (now - lastSync > 450) {
          lastSync = now
          if (Number.isFinite(audio.duration) && Math.abs(audio.currentTime - target) > 0.8) {
            audio.currentTime = Math.min(target, Math.max(0, audio.duration - 0.05))
          }
        }
      }
      rafId = requestAnimationFrame(syncAudio)
    }

    rafId = requestAnimationFrame(syncAudio)
    return () => {
      cancelAnimationFrame(rafId)
      audio.pause()
    }
  }, [audioEnabled, audioUrl, playing])

  // One shared cue timeline for transitions, bars, cards, grade and score.
  // The canvas clock is authoritative in preview; missed cues are skipped rather
  // than played as a loud burst after a seek or a slow frame.
  useEffect(() => {
    const audioContext = audioContextRef.current
    if (!audioEnabled || !playing || !audioContext) return

    const cues = buildTimelineCues(selectedScore?.score)
    const compressor = audioContext.createDynamicsCompressor()
    compressor.threshold.value = -18
    compressor.knee.value = 16
    compressor.ratio.value = 3.5
    compressor.attack.value = 0.006
    compressor.release.value = 0.18
    const cueBus = audioContext.createGain()
    cueBus.gain.value = 1.0
    compressor.connect(cueBus)
    cueBus.connect(audioContext.destination)

    let lastTime = timeRef.current
    let nextIndex = cues.findIndex((cue) => cue.at >= lastTime)
    if (nextIndex < 0) nextIndex = cues.length
    let rafId = 0
    let disposed = false
    let resumePending = false

    const tick = () => {
      if (disposed) return
      const current = timeRef.current

      // Timeline loop or backward seek: restart cue lookup at the new position.
      if (current < lastTime - 0.08) {
        nextIndex = cues.findIndex((cue) => cue.at >= current)
        if (nextIndex < 0) nextIndex = cues.length
      }

      if (audioContext.state === 'suspended' && !resumePending) {
        resumePending = true
        void audioContext.resume().catch(() => undefined).finally(() => { resumePending = false })
      }

      if (audioContext.state === 'running') {
        while (nextIndex < cues.length && cues[nextIndex].at <= current + 0.002) {
          const cue = cues[nextIndex]
          // A long main-thread stall or forward seek must not create a sound burst.
          if (current - cue.at <= 0.14) {
            scheduleSoundCue(audioContext, cueBus, cue, audioContext.currentTime + Math.max(0, cue.at - current))
          }
          nextIndex++
        }
      }

      lastTime = current
      rafId = requestAnimationFrame(tick)
    }

    rafId = requestAnimationFrame(tick)
    return () => {
      disposed = true
      cancelAnimationFrame(rafId)
      try { compressor.disconnect() } catch { /* already disconnected */ }
      try { cueBus.disconnect() } catch { /* already disconnected */ }
    }
  }, [audioEnabled, playing, selectedScore])

  async function toggleAudio() {
    if (audioEnabled) {
      audioRef.current?.pause()
      setAudioEnabled(false)
      return
    }
    const AudioContextConstructor = window.AudioContext
    if (AudioContextConstructor && !audioContextRef.current) {
      audioContextRef.current = new AudioContextConstructor()
    }
    try {
      await audioContextRef.current?.resume()
    } catch {
      // The browser may reject audio activation; the user can retry with the control.
      return
    }
    setAudioEnabled(true)
  }

  const activeStage = timelineTime < 5 ? 'PLAYER' : timelineTime < 11 ? 'BEATMAP' : 'RESULTS'

  return (
    <main className={`app${materialYou ? " material-you" : ""}`}>
      <header className="topbar">
        <a className="brand" href="#">
          <span className="brand-icon">D</span>
          <span>Droid<span className="brand-accent">Intro</span></span>
        </a>
        <span className="version">ENGINE · 16:9 · 18S</span>
      </header>

      <section className="workspace">
        <div className="heading">
          <span className="eyebrow">OSU!DROID CINEMATIC INTRO GENERATOR</span>
          <h1>Create your <span>moment.</span></h1>
          <p>Deterministic 18s esports sequence with real osu!droid & Hinai data.</p>
        </div>

        <div className="editor-grid">
          <section className="preview-panel">
            <div className="panel-heading">
              <div>
                <span className="panel-label">REALTIME CANVAS STAGE · {activeStage}</span>
                <h2>Your introduction</h2>
              </div>
              <span className="preview-status">
                {timelineTime.toFixed(1)}s / {TOTAL_DURATION.toFixed(0)}s
              </span>
            </div>

            <div className="preview canvas-stage">
              <canvas
                ref={canvasRef}
                width={1280}
                height={720}
                className="preview-canvas"
              />
            </div>
            <audio ref={audioRef} preload="auto" />

            <div className="player-controls">
              <button
                type="button"
                className="control-btn"
                onClick={toggleAudio}
              >
                {audioEnabled ? 'Audio On' : 'Audio Off'}
              </button>
              <button
                type="button"
                className="control-btn"
                onClick={() => setPlaying((p) => !p)}
                disabled={exporting}
              >
                {playing ? 'Pause' : 'Play'}
              </button>

              <input
                type="range"
                className="scrubber"
                min={0}
                max={TOTAL_DURATION - 0.05}
                step={0.05}
                value={timelineTime}
                disabled={exporting}
                onChange={(e) => {
                  setPlaying(false)
                  seekTo(Number(e.target.value))
                }}
              />
            </div>

            <div className="scene-jump-bar">
              <button
                type="button"
                className={`scene-chip ${activeStage === 'PLAYER' ? 'active' : ''}`}
                onClick={() => seekTo(0.8)}
                disabled={exporting}
              >
                01 · Player (0–5s)
              </button>
              <button
                type="button"
                className={`scene-chip ${activeStage === 'BEATMAP' ? 'active' : ''}`}
                onClick={() => seekTo(5.8)}
                disabled={exporting}
              >
                02 · Beatmap (5–11s)
              </button>
              <button
                type="button"
                className={`scene-chip ${activeStage === 'RESULTS' ? 'active' : ''}`}
                onClick={() => seekTo(11.8)}
                disabled={exporting}
              >
                03 · Results (11–18s)
              </button>
            </div>
          </section>

          <aside className="settings-panel">
            <div className="panel-heading">
              <div>
                <span className="panel-label">CONFIGURATION</span>
                <h2>Build & Export</h2>
              </div>
              <span className="step-count">OSU!DROID</span>
            </div>

            <div className="field-group">
              <label htmlFor="player">PLAYER UID OR USERNAME</label>
              <input
                id="player"
                value={player}
                onChange={(e) => setPlayer(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && player.trim()) void handleGenerate()
                }}
                placeholder="Enter player UID or username"
              />
            </div>

            <button
              className="generate-button"
              type="button"
              onClick={() => void handleGenerate()}
              disabled={loading || !player.trim()}
            >
              {loading ? 'Loading profile...' : 'Load player & scores'}
              <span>↗</span>
            </button>

            {error && <p className="editor-error">{error}</p>}

            <div className="field-group beatmap-library" style={{ marginTop: 18 }}>
              <button
                type="button"
                className="library-toggle"
                aria-expanded={!historyCollapsed}
                onClick={() => setHistoryCollapsed((value) => !value)}
              >
                <span>
                  <strong>BEATMAP LIBRARY</strong>
                  <small>
                    {profile
                      ? `${playedMaps.length} maps · ${scores.length} scores loaded`
                      : 'Load a player first'}
                  </small>
                </span>
                <span className="library-arrow">{historyCollapsed ? '＋' : '－'}</span>
              </button>

              {!historyCollapsed && (
                <div className="library-content">
                  <input
                    className="library-search"
                    value={mapQuery}
                    onChange={(e) => {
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
                      {filteredMaps.map((item) => (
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
                    {selectedMapScores.slice(0, 30).map((score) => (
                      <button
                        type="button"
                        key={score.id}
                        className={`library-score ${selectedScore?.id === score.id ? 'active' : ''}`}
                        onClick={() => void handleSelectScore(score, true)}
                      >
                        <span className="library-score-main">
                          <strong>{score.filename}</strong>
                          <small>
                            {score.mark} · {(score.accuracy ?? 0).toFixed(2)}% · {score.combo != null ? `${score.combo}x` : "—"} · {formatScoreMods(score.mods)}
                          </small>
                        </span>
                        <span className="library-score-pp">{(score.pp ?? 0).toFixed(2)} PP</span>
                      </button>
                    ))}
                  </div>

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

              {mapLoading && <span className="field-hint">Loading beatmap details from Hinai...</span>}
              {mapError && <p className="editor-error">{mapError}</p>}
            </div>

            <div className="field-group">
              <label htmlFor="beatmap">MANUAL BEATMAP TITLE</label>
              <input
                id="beatmap"
                value={beatmap}
                onChange={(e) => {
                  mapRequestRef.current++
                  setMapLoading(false)
                  setBeatmap(e.target.value)
                  setSelectedMapHash('')
                  setSelectedScore(null)
                  setMapData(null)
                  setMapError('')
                }}
                placeholder="Enter beatmap title manually"
              />
            </div>

            <div className="field-group theme-controls">
              <label>VISUAL STYLE</label>
              <button
                type="button"
                className={`material-you-toggle${materialYou ? ' active' : ''}`}
                aria-pressed={materialYou}
                onClick={() => setMaterialYou((current) => !current)}
              >
                <span className="material-you-swatch" />
                {materialYou ? 'Material You · Enabled' : 'Enable Material You'}
              </button>
              <label>INTRO COLOR PALETTE</label>
              <div className="color-pickers">
                <label className="color-picker" htmlFor="accent-primary">
                  <span>Primary accent</span>
                  <input id="accent-primary" type="color" value={accentPrimary}
                    onChange={(e) => setAccentPrimary(e.target.value)} />
                </label>
                <label className="color-picker" htmlFor="accent-secondary">
                  <span>Secondary accent</span>
                  <input id="accent-secondary" type="color" value={accentSecondary}
                    onChange={(e) => setAccentSecondary(e.target.value)} />
                </label>
              </div>
              <span className="field-hint">Los colores se aplican a las tres escenas y al vídeo exportado.</span>
            </div>

            <div className="export-box">
              <label>VIDEO EXPORT (16:9 · 18S)</label>
              <label htmlFor="export-resolution">Resolución</label>
              <select
                id="export-resolution"
                className="preset-select"
                value={`${preset.width}x${preset.height}`}
                disabled={exporting}
                onChange={(e) => {
                  const found = EXPORT_PRESETS.find((p) => `${p.width}x${p.height}` === e.target.value && p.fps === preset.fps)
                  if (found) setPreset(found)
                }}
              >
                {EXPORT_RESOLUTIONS.map((resolution) => (
                  <option key={resolution.id} value={`${resolution.width}x${resolution.height}`}>{resolution.label}</option>
                ))}
              </select>
              <label htmlFor="export-fps" style={{ marginTop: 12 }}>Fotogramas por segundo (FPS)</label>
              <select
                id="export-fps"
                className="preset-select"
                value={preset.fps}
                disabled={exporting}
                onChange={(e) => {
                  const found = EXPORT_PRESETS.find((p) => p.width === preset.width && p.height === preset.height && p.fps === Number(e.target.value))
                  if (found) setPreset(found)
                }}
              >
                {EXPORT_FRAME_RATES.map((fps) => (
                  <option key={fps} value={fps}>{fps} FPS</option>
                ))}
              </select>
              <span className="field-hint">Calidad seleccionada: {preset.width}×{preset.height} a {preset.fps} FPS. La exportación genera cada fotograma a su tiempo exacto, así que el archivo tendrá los FPS elegidos; las opciones altas tardan más en exportarse y usan más memoria. Mantén la pestaña visible mientras exporta.</span>

              {!exporting ? (
                <button
                  type="button"
                  className="export-button"
                  onClick={() => void handleExportVideo()}
                >
                  Export Video ({preset.width}×{preset.height} · {preset.fps} FPS)
                </button>
              ) : (
                <button
                  type="button"
                  className="export-button cancel"
                  onClick={() => exportAbortRef.current?.abort()}
                >
                  Rendering {Math.round(exportProgress * 100)}% — Cancel
                </button>
              )}

              {exporting && (
                <div className="export-progress-track">
                  <div
                    className="export-progress-fill"
                    style={{ width: `${Math.round(exportProgress * 100)}%` }}
                  />
                </div>
              )}

              {exportMessage && <p className="field-hint">{exportMessage}</p>}
              {downloadLink && !exporting && (
                <a
                  className="export-button"
                  href={downloadLink.url}
                  download={downloadLink.name}
                  style={{ display: 'block', textAlign: 'center', textDecoration: 'none', marginTop: 8 }}
                >
                  Descargar {downloadLink.name}
                </a>
              )}
            </div>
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
