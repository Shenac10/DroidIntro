import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type SyntheticEvent } from 'react'
import './App.css'
import { getModsForScore, getProfile, getScores, scorePageHasMore, type DroidProfile, type OsuDroidScore } from './api/osudroid'
import { BeatmapLibrary } from './BeatmapLibrary'
import { getExactBeatmap, type HinaiBeatmapLookup } from './api/hinai'
import {
  BASE_DURATION,
  createBlurredTexture,
  getTimeline,
  REPLAY_START,
  renderFrame,
  type ReplayInput,
  type RenderTextures,
} from './engine/cinematicRenderer'
import { EXPORT_PRESETS, EXPORT_RESOLUTIONS, EXPORT_FRAME_RATES, exportIntroVideo, type ExportPreset } from './engine/videoExporter'
import { buildTimelineCues, scheduleSoundCue, MAP_PREVIEW_VOLUME, SFX_GAIN } from './engine/audioCues'
import { LiveReplayFrames, measureFirstFrameTime, replayOptions } from './engine/replayFrames'
import { DecodeAheadReplay } from './engine/decodeAhead'
import { createPlayheadStore } from './playhead'
import { ReplayDiag } from './ReplayDiag'
import { SceneChips, ScrubBar, StageLabel, TimeReadout } from './PlaybackBar'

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

/**
 * Internal resolution of the live preview. Every frame is fully repainted, so the number of
 * pixels is what decides how smooth it feels on a phone. Exports use their own resolution.
 */
const PREVIEW_QUALITIES = [
  { id: 'fast', label: 'Fast · 640×360', width: 640, height: 360 },
  { id: 'balanced', label: 'Balanced · 960×540', width: 960, height: 540 },
  { id: 'sharp', label: 'Sharp · 1280×720', width: 1280, height: 720 },
] as const

type PreviewQualityId = (typeof PREVIEW_QUALITIES)[number]['id']

/** Volume of the recording's own sound in the preview (the export uses the same level). */
const REPLAY_PREVIEW_VOLUME = 0.9
/**
 * La línea de tiempo nunca se adelanta más de esto (s) al vídeo mientras este arranca, hace un seek o
 * se queda sin datos; cuando el vídeo corre, la línea de tiempo lo sigue ajustando como mucho este
 * porcentaje de su velocidad (así no hay saltos visibles en las transiciones).
 */
const REPLAY_START_LEASH = 0.35
const REPLAY_CLOCK_SLEW = 0.1
/** Longer recordings still work, but they take a long time to export and use a lot of memory. */
const REPLAY_LONG_WARNING_SECONDS = 180

interface ReplayMeta {
  name: string
  /** null while the browser is still reading the file. */
  duration: number | null
  width: number
  height: number
}

/**
 * Screen recordings written by MediaRecorder often have no duration in their header
 * (it reads as Infinity). Seeking far past the end makes the browser measure the real one.
 */
function measureUnknownDuration(video: HTMLVideoElement): Promise<number> {
  return new Promise((resolve) => {
    let timer = 0
    const finish = () => {
      window.clearTimeout(timer)
      video.removeEventListener('timeupdate', onUpdate)
      const duration = video.duration
      video.currentTime = 0
      resolve(duration)
    }
    const onUpdate = () => {
      if (Number.isFinite(video.duration)) finish()
    }
    timer = window.setTimeout(finish, 4000)
    video.addEventListener('timeupdate', onUpdate)
    video.currentTime = 1e101
  })
}

function formatReplaySeconds(seconds: number): string {
  const total = Math.round(seconds)
  return total >= 60 ? `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')} min` : `${total} s`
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
  // Solo se actualiza al hacer seek o al pausar: durante la reproducción el tiempo vive en `timeRef`
  // y en `playhead` (que no renderiza <App>).
  const [timelineTime, setTimelineTime] = useState(0)
  const playhead = useMemo(() => createPlayheadStore(), [])
  const [preset, setPreset] = useState<ExportPreset>(EXPORT_PRESETS[0])
  const [exporting, setExporting] = useState(false)
  const [exportProgress, setExportProgress] = useState(0)
  const [exportMessage, setExportMessage] = useState('')
  const [accentPrimary, setAccentPrimary] = useState('#a78bfa')
  const [accentSecondary, setAccentSecondary] = useState('#67e8f9')
  const [materialYou, setMaterialYou] = useState(false)
  const [assetsVersion, setAssetsVersion] = useState(0)
  const [previewQuality, setPreviewQuality] = useState<PreviewQualityId>('balanced')
  const previewSize = PREVIEW_QUALITIES.find((quality) => quality.id === previewQuality) ?? PREVIEW_QUALITIES[1]
  const [replayUrl, setReplayUrl] = useState<string | null>(null)
  const [replayMeta, setReplayMeta] = useState<ReplayMeta | null>(null)
  const [replayError, setReplayError] = useState('')
  // Bumped when the recording shows a new frame while the preview is paused, to repaint the canvas.
  const [frameTick, setFrameTick] = useState(0)
  // Interpolación de fotogramas del replay: se recuerda entre visitas.
  const [replayBlend, setReplayBlend] = useState(() => {
    let saved = true
    try {
      saved = localStorage.getItem('replay-blend') !== '0'
    } catch {
      // Sin almacenamiento: activada por defecto.
    }
    replayOptions.blend = saved
    return saved
  })
  function toggleReplayBlend(enabled: boolean) {
    replayOptions.blend = enabled
    setReplayBlend(enabled)
    setFrameTick((tick) => tick + 1)
    try {
      localStorage.setItem('replay-blend', enabled ? '1' : '0')
    } catch {
      // Sin almacenamiento: vale solo para esta visita.
    }
  }
  const replayDuration = replayMeta?.duration ?? null
  // 18 s without a replay; with one, the recording is inserted before the results.
  const timeline = useMemo(() => getTimeline(replayDuration), [replayDuration])

  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const replayVideoRef = useRef<HTMLVideoElement | null>(null)
  const diagEnabled = useMemo(() => new URLSearchParams(window.location.search).has('diag'), [])
  // Opción `?decode`: el replay se decodifica por adelantado (WebCodecs) y la app elige el fotograma de su
  // propio reloj; el sonido va aparte. Si no se puede (formato, navegador, error), se usa el <video> de siempre.
  const useDecodeAhead = useMemo(() => new URLSearchParams(window.location.search).has('decode'), [])
  const decodeRef = useRef<DecodeAheadReplay | null>(null)
  const decodeTokenRef = useRef(0)
  const [decodeReady, setDecodeReady] = useState(false)
  const replayAudioRef = useRef<HTMLAudioElement | null>(null)
  const releaseDecode = useCallback(() => {
    decodeTokenRef.current++
    decodeRef.current?.dispose()
    decodeRef.current = null
    setDecodeReady(false)
  }, [])
  useEffect(() => () => { decodeRef.current?.dispose(); decodeRef.current = null }, [])
  const liveVideo = useMemo(() => !new URLSearchParams(window.location.search).has('nolive'), [])
  const timelineRef = useRef(timeline)
  const playingRef = useRef(true)
  const exportingRef = useRef(false)
  const liveFramesRef = useRef<LiveReplayFrames | null>(null)
  /** Duración media de un fotograma de pantalla (para decidir si interpolar). */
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
    timelineRef.current = timeline
  }, [timeline])

  useEffect(() => {
    playingRef.current = playing
    if (!playing) {
      // Paused: the still frame and the parked recording follow `timelineTime`, so bring it up to date.
      setTimelineTime(timeRef.current)
      playhead.set(timeRef.current)
    }
  }, [playing, playhead])

  useEffect(() => () => {
    if (replayUrl) URL.revokeObjectURL(replayUrl)
  }, [replayUrl])

  // Captura de fotogramas del replay (requestVideoFrameCallback): el lienzo nunca se queda sin
  // imagen durante un seek y, si el vídeo tiene pocos FPS, se interpola entre fotogramas.
  useEffect(() => {
    const video = replayVideoRef.current
    if (!video || !replayUrl) return
    const live = new LiveReplayFrames(video)
    liveFramesRef.current = live
    live.start()
    return () => {
      live.stop()
      if (liveFramesRef.current === live) liveFramesRef.current = null
    }
  }, [replayUrl])

  /** `time`: instante de la línea de tiempo; solo en reproducción se usa el fotograma capturado. */
  const getReplayInput = useCallback((time?: number): ReplayInput | null => {
    const video = replayVideoRef.current
    if (!video || !replayUrl || !replayDuration) return null
    let frame: ReplayInput['frame'] = null
    const live = liveFramesRef.current
    const decoder = decodeRef.current
    const playingNow = time !== undefined && playingRef.current && !exportingRef.current
    if (playingNow && decoder && !decoder.failed) {
      // Fotograma ya decodificado que corresponde al reloj de la app (sin depender del vídeo).
      const t = time - timeline.replayStart
      decoder.update(t)
      // Interpolación: si el vídeo tiene menos FPS que la pantalla se mezcla con el siguiente fotograma.
      const pair = decoder.framePairAt(t, live?.screenInterval ?? 1 / 60, !(live?.overloaded ?? false))
      if (pair) frame = { a: pair.a, b: pair.b, mix: pair.mix, width: decoder.width, height: decoder.height, key: Math.floor(Math.max(0, t) * 12) }
    } else if (playingNow && live?.hasFrames()) {
      frame = live.get()
    }
    return { video, duration: replayDuration, url: replayUrl, frame }
  }, [replayUrl, replayDuration, timeline])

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
      // coverBlurred is only the fallback backdrop used when the full background is unavailable;
      // blurring a 1200×1200 canvas for nothing froze the page for a moment on every map change.
      texturesRef.current.coverBlurred = !backgroundImg && medallionImg
        ? createBlurredTexture(medallionImg, 1200, 1200, 30)
        : null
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
    let smoothDt = 0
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
          replay: getReplayInput(timeRef.current),
        },
        timeRef.current,
        canvas.width,
        canvas.height,
      )
    }

    const tick = (now: number) => {
      const rawDt = (now - lastTs) / 1000
      // El avance se suaviza un poco (el rAF tiene jitter de ±1-2 ms): la animación va más pareja.
      const clampedDt = Math.min(0.05, rawDt)
      const dt = smoothDt > 0 && clampedDt > smoothDt * 0.5 && clampedDt < smoothDt * 2
        ? smoothDt * 0.7 + clampedDt * 0.3
        : clampedDt
      smoothDt = dt
      lastTs = now
      liveFramesRef.current?.pushFrameTime(rawDt)
      if (decodeRef.current?.failed) releaseDecode()
      if (playing && !exporting) {
        let clock = timeRef.current + dt
        const replayVideo = replayVideoRef.current
        if (timeline.hasReplay && replayDuration !== null && replayVideo && !decodeReady) {
          const target = clock - timeline.replayStart
          if (target >= 0 && target < replayDuration) {
            // The recording (and its sound) is the truth, but the timeline never jumps to it: while
            // the video is starting / seeking / buffering the timeline waits at most a moment, and
            // once it runs the timeline eases towards it by a few percent per frame.
            const videoClock = timeline.replayStart + replayVideo.currentTime
            const running = !replayVideo.paused && !replayVideo.seeking && replayVideo.readyState >= 3
            if (!running) {
              clock = Math.min(clock, videoClock + REPLAY_START_LEASH)
            } else {
              const error = videoClock - clock
              if (Math.abs(error) > 0.6) clock = videoClock
              else {
                const maxStep = dt * REPLAY_CLOCK_SLEW
                clock += Math.max(-maxStep, Math.min(maxStep, error))
              }
            }
          }
        }
        timeRef.current = clock % timeline.total
        if (now - lastUiSync > 200) {
          lastUiSync = now
          playhead.set(timeRef.current)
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
  }, [playing, exporting, profile, selectedScore, mapData, beatmap, accentPrimary, accentSecondary, materialYou, assetsVersion, previewQuality, timeline, replayDuration, getReplayInput, frameTick, playhead, decodeReady, releaseDecode])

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
        replay: getReplayInput(),
      },
      timeRef.current,
      canvas.width,
      canvas.height,
    )
  }, [timelineTime, playing, exporting, profile, selectedScore, mapData, beatmap, accentPrimary, accentSecondary, materialYou, assetsVersion, previewQuality, getReplayInput, frameTick])

  const seekTo = useCallback((seconds: number, total = timelineRef.current.total) => {
    const clamped = Math.max(0, Math.min(total - 0.01, seconds))
    timeRef.current = clamped
    setTimelineTime(clamped)
    playhead.set(clamped)
  }, [playhead])

  const handleSelectScore = useCallback(async (score: OsuDroidScore, jumpToResults = false) => {
    const requestId = ++mapRequestRef.current
    setSelectedScore(score)
    setSelectedMapHash(score.hash)
    setMapData(null)
    setMapError('')
    setMapLoading(true)
    if (jumpToResults) {
      // The results slide sits at the very end when a replay is attached.
      seekTo(11.1 + timelineRef.current.resultsShift)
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
  }, [seekTo])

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
        setHistoryHasMore(scorePageHasMore(firstPage))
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

  const loadMoreHistory = useCallback(async () => {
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
      setScores((previous) => {
        const known = new Set(previous.map((item) => item.id))
        return [...previous, ...nextScores.filter((item) => !known.has(item.id))]
      })
      setHistoryPage(nextPage)
      setHistoryHasMore(scorePageHasMore(nextScores))
    } catch (err) {
      setHistoryError(err instanceof Error ? err.message : 'Could not load more scores.')
    } finally {
      setHistoryLoading(false)
    }
  }, [profile, historyLoading, historyHasMore, historyPage])

  const searchAllHistory = useCallback(async () => {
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
        hasMore = scorePageHasMore(nextScores)
        setHistoryHasMore(hasMore)
      }
    } catch (err) {
      setHistoryError(err instanceof Error ? err.message : 'History search failed.')
    } finally {
      setSearchingAll(false)
    }
  }, [profile, historyLoading, searchingAll, historyHasMore, historyPage])

  // Stable handlers for the memoised library panel, so the 4 Hz preview clock never re-renders it.
  const toggleLibrary = useCallback(() => setHistoryCollapsed((value) => !value), [])
  const changeMapQuery = useCallback((query: string) => {
    setMapQuery(query)
    setSelectedMapHash('')
  }, [])
  const selectMapHash = useCallback((hash: string) => setSelectedMapHash(hash), [])
  const pickScore = useCallback((score: OsuDroidScore) => { void handleSelectScore(score, true) }, [handleSelectScore])

  function handleReplayFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    // Allow picking the same file again after removing it.
    event.target.value = ''
    if (!file) return
    if (!file.type.startsWith('video/') && !/\.(mp4|m4v|mov|webm|mkv)$/i.test(file.name)) {
      setReplayError('Ese archivo no parece un vídeo. Usa un MP4 o WebM con la grabación de tu replay.')
      return
    }
    setReplayError('')
    releaseDecode()
    setReplayMeta({ name: file.name, duration: null, width: 0, height: 0 })
    setReplayUrl(URL.createObjectURL(file))
    if (useDecodeAhead) {
      const token = decodeTokenRef.current
      void DecodeAheadReplay.create(file).then(async (decoder) => {
        if (!decoder) return
        if (token !== decodeTokenRef.current) { decoder.dispose(); return }
        // Alinea los tiempos del archivo con los que muestra el <video> (FPS variable, retrasos iniciales…).
        const video = replayVideoRef.current
        const measured = video ? await measureFirstFrameTime(video).catch(() => null) : null
        if (token !== decodeTokenRef.current) { decoder.dispose(); return }
        if (measured !== null) decoder.alignFirstFrame(measured)
        decodeRef.current = decoder
        setDecodeReady(true)
      }).catch(() => undefined)
    }
  }

  function discardReplay() {
    const video = replayVideoRef.current
    if (video) {
      video.pause()
      video.removeAttribute('src')
      video.load()
    }
    releaseDecode()
    setReplayUrl(null)
    setReplayMeta(null)
    setReplayError('')
    // The intro is shorter again: do not leave the playhead past its end.
    if (timeRef.current >= BASE_DURATION) seekTo(0, BASE_DURATION)
  }

  async function handleReplayMetadata(event: SyntheticEvent<HTMLVideoElement>) {
    const video = event.currentTarget
    let duration = video.duration
    if (!Number.isFinite(duration)) duration = await measureUnknownDuration(video)
    if (!Number.isFinite(duration) || duration < 1) {
      setReplayError('No se pudo leer la duración del vídeo (o dura menos de 1 s). Prueba con otro archivo.')
      discardReplay()
      return
    }
    setReplayMeta((current) => current && { ...current, duration, width: video.videoWidth, height: video.videoHeight })
    // Show the new transition right away: start just before the recording opens.
    seekTo(REPLAY_START - 1.5, getTimeline(duration).total)
    setPlaying(true)
  }

  function handleReplayError() {
    setReplayError('No se pudo leer el vídeo: el formato o el códec no es compatible con este navegador. Prueba con un MP4 (H.264).')
    discardReplay()
  }

  async function handleExportVideo() {
    if (exporting) return
    exportingRef.current = true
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
          replay: getReplayInput(),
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
      const exportedMessage = result.mode === 'exact'
        ? `Vídeo exportado (${result.extension.toUpperCase()} · ${preset.width}×${preset.height} · ${preset.fps} FPS reales).`
        : `Vídeo exportado (${result.extension.toUpperCase()} · ${preset.width}×${preset.height}). Este navegador no soporta la exportación exacta (WebCodecs), así que se grabó en tiempo real y los FPS reales pueden ser menores que ${preset.fps}. Usa Chrome o Edge recientes para obtener ${preset.fps} FPS exactos.`
      setExportMessage([exportedMessage, ...result.notes].join(' '))
    } catch (err) {
      setExportMessage(err instanceof Error ? err.message : 'No se pudo exportar el vídeo.')
    } finally {
      exportingRef.current = false
      setExporting(false)
      exportAbortRef.current = null
      // The export moved the recording around; repaint the preview from its current position.
      setFrameTick((tick) => tick + 1)
    }
  }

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
      if (t < mapStart || t >= fadeEnd) {
        audio.pause()
      } else {
        const target = Math.max(0, t - mapStart)
        const fade = t <= fadeStart
          ? 1
          : Math.max(0, 1 - (t - fadeStart) / (fadeEnd - fadeStart))
        audio.volume = MAP_PREVIEW_VOLUME * fade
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

    const cues = buildTimelineCues(selectedScore?.score, timeline)
    const compressor = audioContext.createDynamicsCompressor()
    compressor.threshold.value = -18
    compressor.knee.value = 16
    compressor.ratio.value = 3.5
    compressor.attack.value = 0.006
    compressor.release.value = 0.18
    const cueBus = audioContext.createGain()
    cueBus.gain.value = SFX_GAIN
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
  }, [audioEnabled, playing, selectedScore, timeline])

  // Paused: keep the recording parked on the frame that belongs to the playhead (scrubbing included).
  useEffect(() => {
    const video = replayVideoRef.current
    if (!video || !replayUrl || !replayDuration || playing || exporting) return
    video.pause()
    const target = Math.min(Math.max(0, timelineTime - timeline.replayStart), Math.max(0, replayDuration - 0.05))
    if (Math.abs(video.currentTime - target) > 0.001) video.currentTime = target
  }, [playing, exporting, timelineTime, timeline, replayUrl, replayDuration])

  // Playing: el vídeo corre solo y es la referencia de imagen y sonido; la línea de tiempo lo sigue
  // suavemente (ver `tick`). Aquí solo se aparca antes, se arranca y se aparca después, SIN seeks
  // durante la reproducción: los seeks eran lo que provocaba los tirones.
  useEffect(() => {
    const video = replayVideoRef.current
    if (!video || !replayUrl || !replayDuration || !playing || exporting) return
    if (decodeReady) {
      // Con decodificación por adelantado el vídeo no corre: la imagen sale de la cola y el sonido de <audio>.
      video.pause()
      return
    }
    const { replayStart } = timeline
    let rafId = 0

    /** Seek con red: se guarda el fotograma actual para no enseñar negro mientras el vídeo busca. */
    const seekVideo = (time: number) => {
      liveFramesRef.current?.hold()
      video.currentTime = Math.max(0, time)
      liveFramesRef.current?.reset()
    }

    const sync = () => {
      const target = timeRef.current - replayStart
      if (target < 0) {
        // Antes del replay: parado en el primer fotograma, listo para arrancar.
        if (!video.paused) video.pause()
        if (video.playbackRate !== 1) video.playbackRate = 1
        if (!video.seeking && video.currentTime > 0.05) seekVideo(0)
      } else if (target >= replayDuration) {
        // Después: se queda en su último fotograma. No se hace seek (pararía el vídeo en plena transición).
        if (!video.paused) video.pause()
        if (video.playbackRate !== 1) video.playbackRate = 1
        if (!video.seeking && video.currentTime < replayDuration - 0.6) seekVideo(replayDuration - 0.05)
      } else {
        const fade = Math.min(1, target / 0.4, (replayDuration - target) / 0.5)
        const volume = REPLAY_PREVIEW_VOLUME * Math.max(0, fade)
        if (video.muted !== !audioEnabled) video.muted = !audioEnabled
        if (Math.abs(video.volume - volume) > 0.01) video.volume = volume
        if (video.playbackRate !== 1) video.playbackRate = 1
        if (video.paused) {
          // Arranque (o reanudación tras mover la barra). Solo se busca si hay una diferencia real.
          if (!video.seeking && Math.abs(video.currentTime - target) > 0.25) seekVideo(target)
          void video.play().catch(() => {
            // The browser refused sound-on playback: keep the picture moving without it.
            video.muted = true
            void video.play().catch(() => undefined)
          })
        } else if (!video.seeking && Math.abs(target - video.currentTime) > 1.2) {
          // Solo si algo ha ido muy mal (la línea de tiempo ya sigue al vídeo por sí sola).
          seekVideo(target)
        }
      }
      rafId = requestAnimationFrame(sync)
    }

    rafId = requestAnimationFrame(sync)
    return () => {
      cancelAnimationFrame(rafId)
      video.pause()
      video.playbackRate = 1
    }
  }, [playing, exporting, audioEnabled, timeline, replayUrl, replayDuration, decodeReady])

  // Sonido del replay en el modo de decodificación por adelantado: sigue al reloj de la app.
  useEffect(() => {
    const audio = replayAudioRef.current
    if (!audio || !decodeReady || !audioEnabled || !playing || exporting || !replayDuration) {
      audio?.pause()
      return
    }
    const { replayStart } = timeline
    let rafId = 0
    const sync = () => {
      const target = timeRef.current - replayStart
      if (target < 0 || target >= replayDuration) {
        if (!audio.paused) audio.pause()
      } else {
        const fade = Math.min(1, target / 0.4, (replayDuration - target) / 0.5)
        const volume = REPLAY_PREVIEW_VOLUME * Math.max(0, fade)
        if (Math.abs(audio.volume - volume) > 0.01) audio.volume = volume
        if (!audio.seeking && Number.isFinite(audio.duration) && Math.abs(audio.currentTime - target) > 0.3) {
          audio.currentTime = Math.min(target, Math.max(0, audio.duration - 0.05))
        }
        if (audio.paused) void audio.play().catch(() => undefined)
      }
      rafId = requestAnimationFrame(sync)
    }
    rafId = requestAnimationFrame(sync)
    return () => {
      cancelAnimationFrame(rafId)
      audio.pause()
    }
  }, [decodeReady, audioEnabled, playing, exporting, replayDuration, timeline])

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

  const totalSeconds = Math.round(timeline.total)

  return (
    <main className={`app${materialYou ? " material-you" : ""}`}>
      <header className="topbar">
        <a className="brand" href="#">
          <span className="brand-icon">D</span>
          <span>Droid<span className="brand-accent">Intro</span></span>
        </a>
        <span className="version">ENGINE · 16:9 · {totalSeconds}S</span>
      </header>

      <section className="workspace">
        <div className="heading">
          <span className="eyebrow">OSU!DROID CINEMATIC INTRO GENERATOR</span>
          <h1>Create your <span>moment.</span></h1>
          <p>Deterministic {totalSeconds}s esports sequence with real osu!droid & Hinai data.</p>
        </div>

        <div className="editor-grid">
          <section className="preview-panel">
            <div className="panel-heading">
              <div>
                <StageLabel store={playhead} timeline={timeline} />
                <h2>Your introduction</h2>
              </div>
              <TimeReadout store={playhead} total={timeline.total} />
            </div>

            <div className="preview canvas-stage">
              <canvas
                ref={canvasRef}
                width={previewSize.width}
                height={previewSize.height}
                className="preview-canvas"
              />
            </div>
            <audio ref={audioRef} preload="auto" />
            <audio ref={replayAudioRef} src={decodeReady && replayUrl ? replayUrl : undefined} preload="auto" />
            {/* Only a source of frames for the canvas (and of sound); it is never shown itself. */}
            <video
              ref={replayVideoRef}
              className={liveVideo ? 'replay-source replay-source--live' : 'replay-source'}
              src={replayUrl ?? undefined}
              preload="auto"
              playsInline
              muted
              onLoadedMetadata={(event) => void handleReplayMetadata(event)}
              onLoadedData={() => setFrameTick((tick) => tick + 1)}
              onSeeked={() => {
                if (!playingRef.current && !exportingRef.current) setFrameTick((tick) => tick + 1)
              }}
              onError={handleReplayError}
            />

            {diagEnabled && <ReplayDiag videoRef={replayVideoRef} decodeRef={decodeRef} />}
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

              <ScrubBar
                store={playhead}
                total={timeline.total}
                disabled={exporting}
                onScrub={(seconds) => {
                  setPlaying(false)
                  seekTo(seconds)
                }}
              />
            </div>

            <SceneChips store={playhead} timeline={timeline} disabled={exporting} onSeek={(seconds) => seekTo(seconds)} />

            <div className="preview-quality">
              <label htmlFor="preview-quality">PREVIEW QUALITY</label>
              <select
                id="preview-quality"
                className="preset-select"
                value={previewQuality}
                onChange={(e) => setPreviewQuality(e.target.value as PreviewQualityId)}
              >
                {PREVIEW_QUALITIES.map((quality) => (
                  <option key={quality.id} value={quality.id}>{quality.label}</option>
                ))}
              </select>
              <span className="field-hint">Solo afecta a la vista previa; el vídeo exportado usa su propia resolución. Si va a tirones, baja a Fast.</span>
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

            <BeatmapLibrary
              hasProfile={profile !== null}
              scores={scores}
              collapsed={historyCollapsed}
              mapQuery={mapQuery}
              selectedMapHash={selectedMapHash}
              selectedScoreId={selectedScore?.id ?? null}
              historyHasMore={historyHasMore}
              historyLoading={historyLoading}
              historyError={historyError}
              searchingAll={searchingAll}
              searchProgress={searchProgress}
              mapLoading={mapLoading}
              mapError={mapError}
              onToggle={toggleLibrary}
              onMapQueryChange={changeMapQuery}
              onSelectMap={selectMapHash}
              onSelectScore={pickScore}
              onLoadMore={loadMoreHistory}
              onSearchAll={searchAllHistory}
            />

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

            <div className="field-group replay-box">
              <label htmlFor="replay-file">REPLAY VIDEO (OPCIONAL)</label>
              <input
                id="replay-file"
                type="file"
                accept="video/*"
                disabled={exporting}
                onChange={handleReplayFile}
              />
              <p className="replay-notice" role="note">
                <strong>Importante:</strong> en ningún momento debe aparecer el panel de ranking en la grabación.
                Corta el vídeo justo antes de que se muestre: los resultados los genera DroidIntro y así la transición del replay a los resultados queda limpia.
              </p>
              <span className="field-hint">
                Con replay, la intro pasa de las estadísticas del mapa al vídeo y termina con los resultados de la play.
              </span>

              <label className="field-hint">
                <input
                  type="checkbox"
                  checked={replayBlend}
                  disabled={exporting}
                  onChange={(e) => toggleReplayBlend(e.target.checked)}
                />{' '}
                Interpolar fotogramas del archivo de replay
              </label>

              {replayMeta && replayMeta.duration == null && !replayError && (
                <span className="field-hint">Leyendo {replayMeta.name}…</span>
              )}
              {replayMeta && replayMeta.duration != null && (
                <div className="replay-info">
                  <div>
                    <strong title={replayMeta.name}>{replayMeta.name}</strong>
                    <small>
                      {formatReplaySeconds(replayMeta.duration)} · {replayMeta.width}×{replayMeta.height} · la intro dura {totalSeconds} s
                    </small>
                  </div>
                  <button type="button" className="control-btn" onClick={discardReplay} disabled={exporting}>
                    Quitar
                  </button>
                </div>
              )}
              {replayMeta && replayMeta.duration != null && replayMeta.duration > REPLAY_LONG_WARNING_SECONDS && (
                <span className="field-hint">
                  El vídeo dura más de {Math.round(REPLAY_LONG_WARNING_SECONDS / 60)} minutos: la exportación tardará bastante y usará mucha memoria.
                </span>
              )}
              {replayError && <p className="editor-error">{replayError}</p>}
            </div>

            <div className="export-box">
              <label>VIDEO EXPORT (16:9 · {totalSeconds}S)</label>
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
