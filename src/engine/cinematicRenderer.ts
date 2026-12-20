import {
  getProfileInsights,
  normalizeScoreAccuracy,
  toPercent,
  type DroidProfile,
  type OsuDroidScore,
} from '../api/osudroid'
import type { HinaiBeatmapLookup } from '../api/hinai'
import type { ReplayFrame } from './replayFrames'

export interface RenderTextures {
  avatar: HTMLImageElement | null
  bannerBlurred: HTMLCanvasElement | null
  cover: HTMLImageElement | null
  coverBlurred: HTMLCanvasElement | null
  beatmapBackground: HTMLImageElement | null
  beatmapBackgroundBlurred: HTMLCanvasElement | null
}

/** A gameplay recording that is shown between the beatmap stats and the results. */
export interface ReplayInput {
  /** The decoded recording; it is painted onto the canvas frame by frame. */
  video: HTMLVideoElement | null
  /** Length of the recording in seconds. */
  duration: number
  /** Object URL of the file; the exporter reads the recording's soundtrack from it. */
  url?: string
  /**
   * Fotograma ya preparado (con interpolación y sin huecos durante los seeks). Si no viene,
   * se dibuja el <video> directamente.
   */
  frame?: ReplayFrame | null
}

export interface RenderInput {
  profile: DroidProfile | null
  selectedScore: OsuDroidScore | null
  mapData: HinaiBeatmapLookup | null
  manualBeatmapTitle: string
  textures: RenderTextures
  accentPrimary?: string
  accentSecondary?: string
  materialYou?: boolean
  audioUrl?: string
  replay?: ReplayInput | null
}

/** Length of the intro without a replay. With a replay use `getTimeline(duration).total`. */
export const BASE_DURATION = 18
export const TOTAL_DURATION = BASE_DURATION

/** The beatmap scene hands over to the replay here (the same moment it starts to fade out). */
export const REPLAY_START = 10.2
/** Time the results scene needs, from its first frame, to be fully on screen. */
const RESULTS_ENTER_AT = 10.72
/** The recording opens as a circle that grows out of the beatmap medallion, over this many seconds. */
const REPLAY_IRIS_DURATION = 1.3
/** The recording dissolves into black over this many seconds... */
const REPLAY_FADE_DURATION = 0.9
/** ...starting this long before its last frame (the last frame is held while the fade finishes). */
const REPLAY_FADE_LEAD = 0.3
/** Once the screen is fully black, the results slide starts to enter after this many seconds. */
const REPLAY_BLACK_HOLD = 2.0
/** The black lifts off the results over this many seconds. */
const REPLAY_BLACK_LIFT = 0.78

export interface Timeline {
  total: number
  hasReplay: boolean
  /** Replay card starts to open at this time. */
  replayStart: number
  /** The last frame of the recording is reached at this time. */
  replayEnd: number
  /** The recording starts dissolving into black here. */
  fadeStart: number
  /** The screen is completely black from here (exporters stop feeding frames). */
  replayVisibleEnd: number
  /** Seconds added to every results-scene timestamp (0 without a replay). */
  resultsShift: number
}

const NO_REPLAY_TIMELINE: Timeline = {
  total: BASE_DURATION,
  hasReplay: false,
  replayStart: REPLAY_START,
  replayEnd: REPLAY_START,
  fadeStart: REPLAY_START,
  replayVisibleEnd: REPLAY_START,
  resultsShift: 0,
}

let lastTimeline: { duration: number; value: Timeline } | null = null

/**
 * Without a replay the intro is the original fixed 18 s sequence. With one, the recording is
 * inserted between the beatmap stats and the results, and the results slide moves to the end.
 */
export function getTimeline(replayDuration?: number | null): Timeline {
  const duration = Number(replayDuration)
  if (!Number.isFinite(duration) || duration < 0.5) return NO_REPLAY_TIMELINE
  if (lastTimeline && lastTimeline.duration === duration) return lastTimeline.value
  const replayEnd = REPLAY_START + duration
  const fadeStart = Math.max(replayEnd - REPLAY_FADE_LEAD, REPLAY_START + 0.9)
  const blackAt = fadeStart + REPLAY_FADE_DURATION
  const resultsShift = blackAt + REPLAY_BLACK_HOLD - RESULTS_ENTER_AT
  const value: Timeline = {
    total: BASE_DURATION + resultsShift,
    hasReplay: true,
    replayStart: REPLAY_START,
    replayEnd,
    fadeStart,
    replayVisibleEnd: blackAt,
    resultsShift,
  }
  lastTimeline = { duration, value }
  return value
}

function clamp(v: number, min = 0, max = 1): number {
  return Math.max(min, Math.min(max, v))
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t
}

// ─── Per-frame caches ────────────────────────────────────────────────────────
// renderFrame runs up to 60-120 times per second (and once per exported frame), so
// anything that does not change between frames must not be recomputed inside it.

/** `Number#toLocaleString()` builds a new Intl.NumberFormat on every call; reuse one. */
const integerFormatter = new Intl.NumberFormat()
function formatInt(value: number): string {
  return integerFormatter.format(value)
}

/**
 * `ctx.measureText` forces text shaping and is surprisingly slow on phones. The strings
 * drawn by the intro are static for long stretches, so memoise widths per font + text.
 */
const textWidthCache = new Map<string, number>()
const TEXT_CACHE_LIMIT = 4000

function textWidth(ctx: CanvasRenderingContext2D, text: string): number {
  const key = `${ctx.font}\u0000${text}`
  const cached = textWidthCache.get(key)
  if (cached !== undefined) return cached
  if (textWidthCache.size >= TEXT_CACHE_LIMIT) textWidthCache.clear()
  const width = ctx.measureText(text).width
  textWidthCache.set(key, width)
  return width
}

/** The profile never changes while a video is being previewed, so derive its insights once. */
const insightsCache = new WeakMap<DroidProfile, ReturnType<typeof getProfileInsights>>()
function getCachedProfileInsights(profile: DroidProfile): ReturnType<typeof getProfileInsights> {
  let insights = insightsCache.get(profile)
  if (!insights) {
    insights = getProfileInsights(profile)
    insightsCache.set(profile, insights)
  }
  return insights
}

/** Single-entry memo (by identity) for pure functions: the selected score/map is constant across frames. */
function memoizeLast<A, R>(compute: (a: A) => R) {
  let hasValue = false
  let lastA: A
  let lastResult: R
  return (a: A): R => {
    if (hasValue && Object.is(a, lastA)) return lastResult
    lastResult = compute(a)
    lastA = a
    hasValue = true
    return lastResult
  }
}

function memoizeLast2<A, B, R>(compute: (a: A, b: B) => R) {
  let hasValue = false
  let lastA: A
  let lastB: B
  let lastResult: R
  return (a: A, b: B): R => {
    if (hasValue && Object.is(a, lastA) && Object.is(b, lastB)) return lastResult
    lastResult = compute(a, b)
    lastA = a
    lastB = b
    hasValue = true
    return lastResult
  }
}

function formatOptionalCount(value: unknown): string {
  const n = Number(value)
  return value != null && Number.isFinite(n) ? formatInt(Math.round(n)) : '—'
}

function formatProfileAccuracy(value: unknown): string {
  const n = toPercent(value)
  return Number.isFinite(n) ? `${n.toFixed(2)}%` : '—'
}

function formatPP(value: number | null | undefined): string {
  return value != null && Number.isFinite(value) ? `${formatInt(Math.round(value))} PP` : '—'
}

function formatDuration(totalSeconds: number): string {
  const secs = Math.max(0, Math.round(totalSeconds))
  return `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`
}

function formatAccountAge(days: number | null): string {
  if (days == null) return '—'
  if (days < 60) return `${Math.floor(days)} DAYS`
  if (days < 730) return `${Math.floor(days / 30.4)} MONTHS`
  return `${(days / 365.25).toFixed(1)} YEARS`
}

function formatScoreDate(ms: number): string {
  if (!ms) return '—'
  const date = new Date(ms)
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleDateString()
}

/** osu!-style star rating colour ramp so the number reads at a glance. */
function starColor(stars: number): string {
  if (stars < 2) return '#7dd3fc'
  if (stars < 2.7) return '#86efac'
  if (stars < 4) return '#fde047'
  if (stars < 5.3) return '#fb923c'
  if (stars < 6.5) return '#f472b6'
  if (stars < 8) return '#c084fc'
  return '#e9d5ff'
}

function segmentProgress(t: number, start: number, end: number): number {
  if (end <= start) return t >= end ? 1 : 0
  return clamp((t - start) / (end - start))
}

function easeOutCubic(x: number): number {
  const c = clamp(x)
  return 1 - Math.pow(1 - c, 3)
}

function easeOutQuart(x: number): number {
  const c = clamp(x)
  return 1 - Math.pow(1 - c, 4)
}

function easeInOutQuart(x: number): number {
  const c = clamp(x)
  return c < 0.5 ? 8 * c * c * c * c : 1 - Math.pow(-2 * c + 2, 4) / 2
}
function easeInOutSine(x: number): number {
  return -(Math.cos(Math.PI * clamp(x)) - 1) / 2
}
function easeInOutCubic(x: number): number {
  const c = clamp(x)
  return c < 0.5 ? 4 * c * c * c : 1 - Math.pow(-2 * c + 2, 3) / 2
}

function easeOutBack(x: number): number {
  const c = clamp(x)
  const c1 = 1.70158
  const c3 = c1 + 1
  return 1 + c3 * Math.pow(c - 1, 3) + c1 * Math.pow(c - 1, 2)
}

export function formatScoreMods(mods: unknown): string {
  if (mods == null) return 'NM'
  if (typeof mods === 'string') {
    const trimmed = mods.trim()
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      try {
        return formatScoreMods(JSON.parse(trimmed) as unknown)
      } catch {
        // Not JSON after all: keep treating it as a plain acronym string.
      }
    }
    if (!trimmed || /^(nm|nomod|none)$/i.test(trimmed)) return 'NM'
    return trimmed.toUpperCase()
  }
  if (Array.isArray(mods)) {
    if (mods.length === 0) return 'NM'
    const labels = mods
      .map((item) => {
        if (typeof item === 'string') return item.trim().toUpperCase()
        if (item && typeof item === 'object') {
          const obj = item as Record<string, unknown>
          const acronym = typeof obj.acronym === 'string'
            ? obj.acronym
            : typeof obj.name === 'string'
              ? obj.name
              : typeof obj.mod === 'string'
                ? obj.mod
                : ''
          if (!acronym) return ''
          const settings = obj.settings && typeof obj.settings === 'object'
            ? (obj.settings as Record<string, unknown>)
            : null
          const rate = settings && typeof settings.rateMultiplier === 'number'
            ? settings.rateMultiplier
            : typeof obj.rateMultiplier === 'number'
              ? obj.rateMultiplier
              : null
          if (rate && Math.abs(rate - 1) > 0.001) {
            return `${acronym.toUpperCase()} (${rate.toFixed(2)}x)`
          }
          return acronym.toUpperCase()
        }
        return ''
      })
      .filter(Boolean)
    return labels.length > 0 ? labels.join(' ') : 'NM'
  }
  if (typeof mods === 'object') {
    const obj = mods as Record<string, unknown>
    if (Array.isArray(obj.mods)) {
      return formatScoreMods(obj.mods)
    }
    const keys = Object.keys(obj).filter((k) => Boolean(obj[k]))
    return keys.length > 0 ? keys.map((k) => k.toUpperCase()).join(' ') : 'NM'
  }
  return 'NM'
}


/** Extracts known mod acronyms without assuming an undocumented wire shape. */
function getModAcronyms(mods: unknown): Set<string> {
  const result = new Set<string>()
  const visit = (value: unknown) => {
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (!trimmed || /^(nm|nomod|none)$/i.test(trimmed)) return
      if ((trimmed.startsWith('[') && trimmed.endsWith(']')) ||
          (trimmed.startsWith('{') && trimmed.endsWith('}'))) {
        try {
          visit(JSON.parse(trimmed) as unknown)
          return
        } catch {
          // Fall through and try to read the string as a list of acronyms.
        }
      }
      // Supports a plain acronym list such as "HDHR" or "HD HR".
      const tokens = trimmed.toUpperCase().match(/NC|DT|DC|HT|HR|EZ|HD|FL|NF|SD|PF|SO|RX|AP|AT|4K|5K|6K|7K|8K|FI|RD|MR/g)
      if (tokens) tokens.forEach((token) => result.add(token))
      return
    }
    if (Array.isArray(value)) {
      value.forEach(visit)
      return
    }
    if (value && typeof value === 'object') {
      const obj = value as Record<string, unknown>
      const acronym = obj.acronym ?? obj.name ?? obj.mod
      if (typeof acronym === 'string') result.add(acronym.toUpperCase())
      else if (Array.isArray(obj.mods)) visit(obj.mods)
      else {
        Object.entries(obj).forEach(([key, enabled]) => {
          if (enabled === true) result.add(key.toUpperCase())
        })
      }
    }
  }
  visit(mods)
  return result
}

function getRateMultiplier(mods: unknown, acronyms: Set<string>): number {
  // In osu!droid the "CS" mod is Custom Speed (not circle size); 1.5x when it carries no explicit rate.
  let rate = acronyms.has('DT') || acronyms.has('NC') || acronyms.has('CS') ? 1.5 : acronyms.has('HT') || acronyms.has('DC') ? 0.75 : 1
  const inspect = (value: unknown) => {
    if (Array.isArray(value)) value.forEach(inspect)
    else if (value && typeof value === 'object') {
      const obj = value as Record<string, unknown>
      const settings = obj.settings && typeof obj.settings === 'object'
        ? obj.settings as Record<string, unknown>
        : obj
      const candidate = Number(settings.rateMultiplier)
      if (Number.isFinite(candidate) && candidate > 0) rate = candidate
      if (Array.isArray(obj.mods)) inspect(obj.mods)
    }
  }
  inspect(mods)
  return rate
}

function applyRateToApproachRate(ar: number, rate: number): number {
  const preempt = ar < 5 ? 1800 - 120 * ar : 1200 - 150 * (ar - 5)
  const adjusted = preempt / rate
  return adjusted > 1200 ? (1800 - adjusted) / 120 : 5 + (1200 - adjusted) / 150
}

function applyRateToOverallDifficulty(od: number, rate: number): number {
  const greatWindow = (80 - 6 * od) / rate
  return (80 - greatWindow) / 6
}

/** Reads the first numeric setting found under any of the given keys across all mods. */
function readModSetting(mods: unknown, acronym: string, keys: string[]): number | undefined {
  let found: number | undefined
  const visit = (value: unknown) => {
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
        try {
          visit(JSON.parse(trimmed) as unknown)
        } catch {
          // ignore
        }
      }
      return
    }
    if (Array.isArray(value)) {
      value.forEach(visit)
      return
    }
    if (value && typeof value === 'object') {
      const obj = value as Record<string, unknown>
      const name = String(obj.acronym ?? obj.name ?? obj.mod ?? '').toUpperCase()
      if (name === acronym && obj.settings && typeof obj.settings === 'object') {
        const settings = obj.settings as Record<string, unknown>
        for (const key of keys) {
          const candidate = Number(settings[key])
          if (settings[key] != null && Number.isFinite(candidate)) {
            found = candidate
            return
          }
        }
      }
      if (Array.isArray(obj.mods)) visit(obj.mods)
    }
  }
  visit(mods)
  return found
}

export function getModdedBeatmapStats(
  mapData: HinaiBeatmapLookup,
  mods: unknown,
): { cs?: number; ar?: number; od?: number; hp?: number; bpm?: number; length?: number; rate: number } {
  const acronyms = getModAcronyms(mods)
  const rate = getRateMultiplier(mods, acronyms)
  const hr = acronyms.has('HR')
  const ez = acronyms.has('EZ') && !hr
  const cap = (value: number, max: number) => Math.min(max, value)

  // Same rules as the game: HR scales CS by 1.3 and the rest by 1.4; EZ halves everything.
  const scaled = (base: number | undefined, hrFactor: number): number | undefined => {
    if (base == null) return undefined
    if (hr) return cap(base * hrFactor, 10)
    if (ez) return base * 0.5
    return base
  }

  // Difficulty Adjust overrides the final value (before any speed change is applied to AR/OD).
  const da = (keys: string[]) => readModSetting(mods, 'DA', keys)
  const cs = da(['cs', 'circleSize', 'circle_size']) ?? scaled(mapData.cs, 1.3)
  const arBase = da(['ar', 'approachRate', 'approach_rate']) ?? scaled(mapData.ar, 1.4)
  const odBase = da(['od', 'overallDifficulty', 'overall_difficulty']) ?? scaled(mapData.accuracy, 1.4)
  const hp = da(['hp', 'drainRate', 'drain_rate']) ?? scaled(mapData.drain, 1.4)

  return {
    cs,
    ar: arBase == null ? undefined : applyRateToApproachRate(arBase, rate),
    od: odBase == null ? undefined : applyRateToOverallDifficulty(odBase, rate),
    hp,
    bpm: mapData.bpm == null ? undefined : mapData.bpm * rate,
    length: mapData.total_length == null ? undefined : mapData.total_length / rate,
    rate,
  }
}


/** S/X ranks played with Hidden are shown as SH/XH (silver), like in the game. */
function displayMark(score: OsuDroidScore | null): string {
  if (!score) return '—'
  const mark = String(score.mark ?? '').trim().toUpperCase().replace(/^(SH|XH)$/, (m) => m[0])
  const hidden = getModAcronyms(score.mods).has('HD')
  if (hidden && (mark === 'S' || mark === 'X')) return `${mark}H`
  return mark || '—'
}

// Frame-loop versions of the helpers above. The selected score and map stay the same
// object for thousands of consecutive frames, so a one-entry identity memo is enough.
const displayMarkCached = memoizeLast(displayMark)
const formatScoreModsCached = memoizeLast(formatScoreMods)
const getModdedBeatmapStatsCached = memoizeLast2(
  (mapData: HinaiBeatmapLookup, mods: unknown) => getModdedBeatmapStats(mapData, mods),
)

export function createBlurredTexture(
  source: HTMLImageElement,
  targetW = 240,
  targetH = 135,
  blurPx = 28,
): HTMLCanvasElement | null {
  try {
    const c = document.createElement('canvas')
    c.width = targetW
    c.height = targetH
    const ctx = c.getContext('2d')
    if (!ctx || !source.complete || source.naturalWidth <= 0) return null
    const srcRatio = source.naturalWidth / Math.max(1, source.naturalHeight)
    const dstRatio = targetW / targetH
    let dw = targetW
    let dh = targetH
    let dx = 0
    let dy = 0
    if (srcRatio > dstRatio) {
      dw = targetH * srcRatio
      dx = (targetW - dw) * 0.5
    } else {
      dh = targetW / srcRatio
      dy = (targetH - dh) * 0.5
    }
    // Keep a full-resolution source texture; blur is applied once during asset loading,
    // never on every animation frame. Overscan avoids transparent edges.
    ctx.imageSmoothingEnabled = true
    ctx.imageSmoothingQuality = 'high'
    const bleed = Math.ceil(Math.max(0, blurPx) * 2)
    ctx.save()
    ctx.filter = `blur(${Math.max(0, blurPx)}px)`
    ctx.drawImage(source, dx - bleed, dy - bleed, dw + bleed * 2, dh + bleed * 2)
    ctx.restore()
    return c
  } catch {
    return null
  }
}

function drawCoverImage(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement | HTMLCanvasElement,
  x: number,
  y: number,
  w: number,
  h: number,
) {
  const iw = 'naturalWidth' in img ? img.naturalWidth : img.width
  const ih = 'naturalHeight' in img ? img.naturalHeight : img.height
  if (!iw || !ih) return
  const ir = iw / ih
  const r = w / h
  let dw = w
  let dh = h
  let dx = x
  let dy = y
  if (ir > r) {
    dw = h * ir
    dx = x + (w - dw) * 0.5
  } else {
    dh = w / ir
    dy = y + (h - dh) * 0.5
  }
  ctx.drawImage(img, dx, dy, dw, dh)
}

const fitTextCache = new Map<string, string>()

function fitText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
): string {
  // Long titles used to be trimmed one character at a time with measureText on every frame.
  const key = `${ctx.font}\u0000${Math.round(maxWidth * 100)}\u0000${text}`
  const cached = fitTextCache.get(key)
  if (cached !== undefined) return cached

  let result = text
  if (textWidth(ctx, text) > maxWidth) {
    // Binary search for the longest prefix that still fits with the ellipsis.
    let low = 1
    let high = text.length
    while (low < high) {
      const mid = Math.ceil((low + high) / 2)
      if (textWidth(ctx, `${text.slice(0, mid)}…`) <= maxWidth) low = mid
      else high = mid - 1
    }
    result = `${text.slice(0, low)}…`
  }

  if (fitTextCache.size >= TEXT_CACHE_LIMIT) fitTextCache.clear()
  fitTextCache.set(key, result)
  return result
}

// Cache the subtle background dot-grid as a repeating pattern. Drawing hundreds
// of individual rectangles on every 4K/120 FPS frame was needlessly expensive.
const dotGridPatterns = new WeakMap<CanvasRenderingContext2D, Map<number, CanvasPattern>>()

function getDotGridPattern(ctx: CanvasRenderingContext2D, step: number): CanvasPattern | null {
  let byStep = dotGridPatterns.get(ctx)
  if (!byStep) {
    byStep = new Map<number, CanvasPattern>()
    dotGridPatterns.set(ctx, byStep)
  }
  const cached = byStep.get(step)
  if (cached) return cached

  const tile = ctx.canvas.ownerDocument.createElement('canvas')
  tile.width = step
  tile.height = step
  const tileCtx = tile.getContext('2d')
  if (!tileCtx) return null
  tileCtx.fillStyle = 'rgba(255, 255, 255, 0.025)'
  tileCtx.fillRect(0, 0, 2, 2)
  const pattern = ctx.createPattern(tile, 'repeat')
  if (pattern) byStep.set(step, pattern)
  return pattern
}

/** Radial vignette followed by the dot grid, exactly as they used to be painted every frame. */
function paintStaticOverlay(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  step: number,
) {
  const vignette = ctx.createRadialGradient(
    width * 0.5,
    height * 0.5,
    width * 0.12,
    width * 0.5,
    height * 0.5,
    width * 0.72,
  )
  vignette.addColorStop(0, 'rgba(10, 13, 26, 0.30)')
  vignette.addColorStop(1, 'rgba(6, 8, 15, 0.78)')
  ctx.fillStyle = vignette
  ctx.fillRect(0, 0, width, height)

  ctx.save()
  const dotPattern = getDotGridPattern(ctx, step)
  if (dotPattern) {
    ctx.fillStyle = dotPattern
    ctx.fillRect(0, 0, width, height)
  }
  ctx.restore()
}

const overlayLayers = new WeakMap<HTMLCanvasElement, { key: string; layer: HTMLCanvasElement }>()
// Above ~1440p the extra layer costs more memory than the gradient costs time.
const MAX_CACHED_OVERLAY_PIXELS = 2560 * 1440

function getStaticOverlayLayer(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  step: number,
): HTMLCanvasElement | null {
  if (width * height > MAX_CACHED_OVERLAY_PIXELS) return null
  const key = `${width}x${height}|${step}`
  const cached = overlayLayers.get(ctx.canvas)
  if (cached && cached.key === key) return cached.layer

  const layer = ctx.canvas.ownerDocument.createElement('canvas')
  layer.width = width
  layer.height = height
  const layerCtx = layer.getContext('2d')
  if (!layerCtx) return null
  paintStaticOverlay(layerCtx, width, height, step)
  overlayLayers.set(ctx.canvas, { key, layer })
  return layer
}

function drawOuterFrame(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  _t: number,
  accentA: string,
  accentB: string,
) {
  const pad = Math.round(w * 0.016)
  const radius = Math.round(w * 0.02)
  const grad = ctx.createLinearGradient(0, 0, w, h)
  grad.addColorStop(0, accentA)
  grad.addColorStop(0.5, accentB)
  grad.addColorStop(1, accentA)

  ctx.save()
  ctx.strokeStyle = grad
  ctx.lineWidth = Math.max(2, w * 0.0022)
  ctx.globalAlpha = 0.82
  ctx.beginPath()
  ctx.roundRect(pad, pad, w - pad * 2, h - pad * 2, radius)
  ctx.stroke()

  const tickLen = w * 0.022
  ctx.lineWidth = Math.max(3, w * 0.0032)
  ctx.globalAlpha = 0.9
  ctx.beginPath()
  ctx.moveTo(pad, pad + tickLen)
  ctx.lineTo(pad, pad)
  ctx.lineTo(pad + tickLen, pad)
  ctx.moveTo(w - pad, h - pad - tickLen)
  ctx.lineTo(w - pad, h - pad)
  ctx.lineTo(w - pad - tickLen, h - pad)
  ctx.stroke()
  ctx.restore()
}

function drawCircularMedallion(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  radius: number,
  t: number,
  image: HTMLImageElement | null,
  fallbackText: string,
  ringColorA: string,
  ringColorB: string,
  scale: number,
  alpha: number,
) {
  if (alpha <= 0.001 || scale <= 0.01) return
  ctx.save()
  ctx.globalAlpha = alpha
  ctx.translate(cx, cy)
  ctx.scale(scale, scale)

  const aura = ctx.createRadialGradient(0, 0, radius * 0.75, 0, 0, radius * 1.38)
  aura.addColorStop(0, 'rgba(167, 139, 250, 0.24)')
  aura.addColorStop(0.6, 'rgba(103, 232, 249, 0.09)')
  aura.addColorStop(1, 'rgba(8, 10, 18, 0)')
  ctx.fillStyle = aura
  ctx.beginPath()
  ctx.arc(0, 0, radius * 1.38, 0, Math.PI * 2)
  ctx.fill()

  ctx.save()
  ctx.rotate(t * 0.22)
  ctx.strokeStyle = ringColorB
  ctx.lineWidth = Math.max(2, radius * 0.024)
  ctx.setLineDash([radius * 0.14, radius * 0.09])
  ctx.beginPath()
  ctx.arc(0, 0, radius * 1.12, 0, Math.PI * 2)
  ctx.stroke()
  ctx.restore()

  ctx.save()
  ctx.rotate(-t * 0.15)
  ctx.strokeStyle = ringColorA
  ctx.globalAlpha = alpha * 0.65
  ctx.lineWidth = Math.max(1.5, radius * 0.014)
  ctx.beginPath()
  ctx.arc(0, 0, radius * 1.05, -0.4, Math.PI * 0.85)
  ctx.stroke()
  ctx.beginPath()
  ctx.arc(0, 0, radius * 1.05, Math.PI - 0.4, Math.PI * 1.85)
  ctx.stroke()
  ctx.restore()

  ctx.save()
  ctx.beginPath()
  ctx.arc(0, 0, radius, 0, Math.PI * 2)
  ctx.closePath()
  ctx.clip()

  const bgGrad = ctx.createLinearGradient(-radius, -radius, radius, radius)
  bgGrad.addColorStop(0, '#221c3d')
  bgGrad.addColorStop(1, '#102336')
  ctx.fillStyle = bgGrad
  ctx.fillRect(-radius, -radius, radius * 2, radius * 2)

  if (image && image.complete && image.naturalWidth > 0) {
    drawCoverImage(ctx, image, -radius, -radius, radius * 2, radius * 2)
  } else {
    ctx.fillStyle = '#f2f3fa'
    ctx.font = `800 ${Math.round(radius * 0.62)}px Inter, system-ui, sans-serif`
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(fallbackText, 0, 2)
  }
  ctx.restore()

  ctx.strokeStyle = 'rgba(255, 255, 255, 0.85)'
  ctx.lineWidth = Math.max(2, radius * 0.022)
  ctx.beginPath()
  ctx.arc(0, 0, radius, 0, Math.PI * 2)
  ctx.stroke()

  ctx.restore()
}

interface VerticalStatBar {
  label: string
  valueText: string
  fillRatio: number
  accent: string
}

interface VerticalBarStyle {
  barWidth: number
  barHeight: number
  valueFont: number
  labelFont: number
  /** Minimum empty space between the text of two neighbouring bars. */
  minGap: number
}

/**
 * Draws a row of vertical bars. Each slot is as wide as its widest text (value or label),
 * so long labels never touch each other: the row spreads itself out instead.
 */
function drawVerticalStatBars(
  ctx: CanvasRenderingContext2D,
  centerX: number,
  baseY: number,
  style: VerticalBarStyle,
  bars: VerticalStatBar[],
  progress: number,
  alpha: number,
) {
  if (bars.length === 0 || alpha <= 0.001) return
  const { barWidth, barHeight, valueFont, labelFont, minGap } = style

  const slotWidths = bars.map((bar) => {
    ctx.font = `900 ${Math.round(valueFont)}px Inter, system-ui, sans-serif`
    const valueW = textWidth(ctx, bar.valueText)
    ctx.font = `800 ${Math.round(labelFont)}px Inter, system-ui, sans-serif`
    const labelW = textWidth(ctx, bar.label)
    return Math.max(valueW, labelW, barWidth)
  })
  const totalW = slotWidths.reduce((sum, w) => sum + w, 0) + minGap * (bars.length - 1)
  let cursor = centerX - totalW * 0.5

  ctx.save()
  ctx.globalAlpha = alpha

  bars.forEach((bar, idx) => {
    const slotW = slotWidths[idx]
    const slotCenter = cursor + slotW * 0.5
    cursor += slotW + minGap

    const stagger = easeOutQuart(segmentProgress(progress, idx * 0.14, 0.65 + idx * 0.11))
    const x = slotCenter - barWidth * 0.5
    const yTop = baseY - barHeight

    // Value (above the bar)
    ctx.fillStyle = '#ffffff'
    ctx.font = `900 ${Math.round(valueFont)}px Inter, system-ui, sans-serif`
    ctx.textAlign = 'center'
    ctx.textBaseline = 'bottom'
    ctx.fillText(bar.valueText, slotCenter, yTop - valueFont * 0.4)

    // Track + faint scale marks
    ctx.fillStyle = 'rgba(255, 255, 255, 0.1)'
    ctx.beginPath()
    ctx.roundRect(x, yTop, barWidth, barHeight, barWidth * 0.5)
    ctx.fill()

    // Fill
    const hFill = Math.max(barWidth, barHeight * clamp(bar.fillRatio) * stagger)
    const grad = ctx.createLinearGradient(0, baseY - hFill, 0, baseY)
    grad.addColorStop(0, bar.accent)
    grad.addColorStop(1, `${bar.accent}59`)
    ctx.save()
    // A clean, stable fill avoids the bright halo shimmer caused by repeatedly
    // compositing a large canvas shadow on every animation frame.
    ctx.shadowColor = 'transparent'
    ctx.shadowBlur = 0
    ctx.fillStyle = grad
    ctx.beginPath()
    ctx.roundRect(x, baseY - hFill, barWidth, hFill, barWidth * 0.5)
    ctx.fill()
    ctx.restore()

    // Label (below the bar)
    ctx.fillStyle = '#b4bfdc'
    ctx.font = `800 ${Math.round(labelFont)}px Inter, system-ui, sans-serif`
    ctx.textAlign = 'center'
    ctx.textBaseline = 'top'
    ctx.fillText(bar.label, slotCenter, baseY + labelFont * 0.7)
  })

  ctx.restore()
}

interface StripItem {
  label: string
  value: string
  color?: string
}

/** Large, high-contrast info strip (stars · BPM · length · …) used at the top of the beatmap scene. */
function drawStatStrip(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  items: StripItem[],
  accent: string,
  alpha: number,
  scale: number,
  expansion: number,
) {
  if (alpha <= 0.001 || items.length === 0) return
  const valueFont = Math.round(40 * scale)
  const labelFont = Math.round(14 * scale)
  const padX = 30 * scale
  const h = 88 * scale
  const widths = items.map((item) => {
    ctx.font = `900 ${valueFont}px Inter, system-ui, sans-serif`
    const vw = textWidth(ctx, item.value)
    ctx.font = `800 ${labelFont}px Inter, system-ui, sans-serif`
    return Math.max(vw, textWidth(ctx, item.label)) + padX * 2
  })
  const contentW = widths.reduce((sum, w) => sum + w, 0)
  const compactW = 224 * scale
  const expandedW = Math.min(contentW, 980 * scale)
  const reveal = easeOutCubic(expansion)
  const capsuleW = compactW + (expandedW - compactW) * reveal
  const radius = h * 0.5
  const left = cx - capsuleW * 0.5

  ctx.save()
  ctx.globalAlpha = alpha
  // Dynamic-Island-like capsule: one stable dark surface that smoothly expands.
  ctx.fillStyle = 'rgba(4, 6, 12, 0.94)'
  ctx.strokeStyle = `${accent}bb`
  ctx.lineWidth = Math.max(1.5, 2 * scale)
  ctx.beginPath()
  ctx.roundRect(left, cy - h * 0.5, capsuleW, h, radius)
  ctx.fill()
  ctx.stroke()

  if (reveal < 0.28) {
    ctx.fillStyle = accent
    ctx.beginPath()
    ctx.arc(cx - 78 * scale, cy, 5 * scale, 0, Math.PI * 2)
    ctx.fill()
    ctx.fillStyle = '#ffffff'
    ctx.font = `800 ${Math.round(19 * scale)}px Inter, system-ui, sans-serif`
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText('BEATMAP', cx + 12 * scale, cy)
  }

  // Reveal the stat row only as the capsule has enough room; clipping prevents
  // labels from appearing outside the expanding island.
  ctx.save()
  ctx.beginPath()
  ctx.roundRect(left + 8 * scale, cy - h * 0.5 + 2 * scale, Math.max(0, capsuleW - 16 * scale), h - 4 * scale, radius)
  ctx.clip()
  const contentAlpha = easeOutCubic(segmentProgress(reveal, 0.48, 1))
  if (contentAlpha > 0.001) {
    const fitScale = Math.min(1, expandedW / Math.max(1, contentW))
    let x = cx - contentW * fitScale * 0.5
    ctx.globalAlpha = alpha * contentAlpha
    items.forEach((item, i) => {
      const w = widths[i] * fitScale
      const mid = x + w * 0.5
      if (i > 0) {
        ctx.strokeStyle = 'rgba(255,255,255,0.15)'
        ctx.lineWidth = Math.max(1, scale)
        ctx.beginPath()
        ctx.moveTo(x, cy - h * 0.27)
        ctx.lineTo(x, cy + h * 0.27)
        ctx.stroke()
      }
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillStyle = '#aab6d6'
      ctx.font = `800 ${Math.max(10, Math.round(labelFont * fitScale))}px Inter, system-ui, sans-serif`
      ctx.fillText(item.label, mid, cy - h * 0.2)
      ctx.fillStyle = item.color ?? '#ffffff'
      ctx.font = `900 ${Math.max(14, Math.round(valueFont * fitScale))}px Inter, system-ui, sans-serif`
      ctx.fillText(item.value, mid, cy + h * 0.17)
      x += w
    })
  }
  ctx.restore()
  ctx.restore()
}

function drawChip(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  text: string,
  color: string,
  scale: number,
  alpha: number,
) {
  ctx.save()
  ctx.globalAlpha = alpha
  ctx.font = `800 ${Math.round(17 * scale)}px Inter, system-ui, sans-serif`
  const w = textWidth(ctx, text) + 34 * scale
  const h = 34 * scale
  ctx.fillStyle = 'rgba(11, 15, 28, 0.78)'
  ctx.strokeStyle = color
  ctx.lineWidth = Math.max(1.5, 1.8 * scale)
  ctx.beginPath()
  ctx.roundRect(cx - w * 0.5, cy - h * 0.5, w, h, h * 0.5)
  ctx.fill()
  ctx.stroke()
  ctx.fillStyle = '#f2f3fa'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText(text, cx, cy + 1)
  ctx.restore()
}

// ─── Beatmap ranked status (ranked, loved, graveyard, …) ─────────────────────

export type MapStatus = 'ranked' | 'approved' | 'qualified' | 'loved' | 'pending' | 'wip' | 'graveyard'

const MAP_STATUS_BY_NUMBER: Record<number, MapStatus> = {
  [-2]: 'graveyard',
  [-1]: 'wip',
  0: 'pending',
  1: 'ranked',
  2: 'approved',
  3: 'qualified',
  4: 'loved',
}

const MAP_STATUS_STYLES: Record<MapStatus, { label: string; color: string }> = {
  ranked: { label: 'RANKED', color: '#4ade80' },
  approved: { label: 'APPROVED', color: '#86efac' },
  qualified: { label: 'QUALIFIED', color: '#38bdf8' },
  loved: { label: 'LOVED', color: '#f472b6' },
  pending: { label: 'PENDING', color: '#fbbf24' },
  wip: { label: 'WORK IN PROGRESS', color: '#fb923c' },
  graveyard: { label: 'GRAVEYARD', color: '#a8a3b8' },
}

/** Accepts the textual status ("ranked", "Graveyard"…) or osu!'s numeric one (-2…4). */
function parseMapStatus(value: unknown): MapStatus | null {
  if (typeof value === 'number') return Number.isFinite(value) ? MAP_STATUS_BY_NUMBER[value] ?? null : null
  if (typeof value !== 'string') return null
  const text = value.trim().toLowerCase().replace(/[\s_-]+/g, '')
  if (!text) return null
  if (/^-?\d+$/.test(text)) return MAP_STATUS_BY_NUMBER[Number(text)] ?? null
  if (text.startsWith('grave')) return 'graveyard'
  if (text === 'wip' || text === 'workinprogress') return 'wip'
  if (text === 'pending') return 'pending'
  if (text === 'ranked') return 'ranked'
  if (text === 'approved') return 'approved'
  if (text === 'qualified') return 'qualified'
  if (text === 'loved') return 'loved'
  return null
}

/** The difficulty's own status wins over the one of its set. */
export function resolveMapStatus(mapData: HinaiBeatmapLookup): MapStatus | null {
  return parseMapStatus(mapData.status)
    ?? parseMapStatus(mapData.ranked)
    ?? parseMapStatus(mapData.beatmapset?.status)
}
const resolveMapStatusCached = memoizeLast(resolveMapStatus)

/** Draws the icon of a status inside a `size`×`size` box centred on (cx, cy). */
function drawMapStatusIcon(
  ctx: CanvasRenderingContext2D,
  status: MapStatus,
  cx: number,
  cy: number,
  size: number,
  color: string,
) {
  const u = size / 2
  ctx.save()
  ctx.translate(cx, cy)
  ctx.strokeStyle = color
  ctx.fillStyle = color
  ctx.lineWidth = Math.max(1.6, size * 0.12)
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.beginPath()

  switch (status) {
    case 'ranked':
      // Two stacked chevrons pointing up.
      ctx.moveTo(-0.62 * u, 0.02 * u)
      ctx.lineTo(0, -0.6 * u)
      ctx.lineTo(0.62 * u, 0.02 * u)
      ctx.moveTo(-0.62 * u, 0.66 * u)
      ctx.lineTo(0, 0.04 * u)
      ctx.lineTo(0.62 * u, 0.66 * u)
      ctx.stroke()
      break
    case 'approved':
      // Check mark inside a circle.
      ctx.arc(0, 0, 0.92 * u, 0, Math.PI * 2)
      ctx.moveTo(-0.42 * u, 0.02 * u)
      ctx.lineTo(-0.1 * u, 0.34 * u)
      ctx.lineTo(0.44 * u, -0.28 * u)
      ctx.stroke()
      break
    case 'qualified':
      // Check mark inside a rounded square.
      ctx.roundRect(-0.86 * u, -0.86 * u, 1.72 * u, 1.72 * u, 0.32 * u)
      ctx.moveTo(-0.42 * u, 0.02 * u)
      ctx.lineTo(-0.1 * u, 0.34 * u)
      ctx.lineTo(0.44 * u, -0.28 * u)
      ctx.stroke()
      break
    case 'loved':
      ctx.moveTo(0, 0.8 * u)
      ctx.bezierCurveTo(-1.05 * u, 0.12 * u, -0.92 * u, -0.78 * u, -0.42 * u, -0.78 * u)
      ctx.bezierCurveTo(-0.16 * u, -0.78 * u, 0, -0.56 * u, 0, -0.34 * u)
      ctx.bezierCurveTo(0, -0.56 * u, 0.16 * u, -0.78 * u, 0.42 * u, -0.78 * u)
      ctx.bezierCurveTo(0.92 * u, -0.78 * u, 1.05 * u, 0.12 * u, 0, 0.8 * u)
      ctx.closePath()
      ctx.fill()
      break
    case 'pending':
      // Clock.
      ctx.arc(0, 0, 0.92 * u, 0, Math.PI * 2)
      ctx.moveTo(0, -0.5 * u)
      ctx.lineTo(0, 0)
      ctx.lineTo(0.38 * u, 0.24 * u)
      ctx.stroke()
      break
    case 'wip':
      // Pencil, tip down-left.
      ctx.rotate(Math.PI / 4)
      ctx.roundRect(-0.2 * u, -0.95 * u, 0.4 * u, 1.1 * u, 0.08 * u)
      ctx.moveTo(-0.2 * u, 0.15 * u)
      ctx.lineTo(0, 0.88 * u)
      ctx.lineTo(0.2 * u, 0.15 * u)
      ctx.stroke()
      break
    case 'graveyard':
      // Tombstone with a cross.
      ctx.moveTo(-0.56 * u, 0.86 * u)
      ctx.lineTo(-0.56 * u, -0.24 * u)
      ctx.arc(0, -0.24 * u, 0.56 * u, Math.PI, 0)
      ctx.lineTo(0.56 * u, 0.86 * u)
      ctx.closePath()
      ctx.moveTo(0, -0.42 * u)
      ctx.lineTo(0, 0.4 * u)
      ctx.moveTo(-0.26 * u, -0.1 * u)
      ctx.lineTo(0.26 * u, -0.1 * u)
      ctx.stroke()
      break
  }
  ctx.restore()
}

/** Pill with the status icon on the left and its name on the right. */
function drawMapStatusBadge(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  status: MapStatus,
  scale: number,
  alpha: number,
) {
  if (alpha <= 0.001) return
  const { label, color } = MAP_STATUS_STYLES[status]
  const h = 46 * scale
  const iconSize = 26 * scale
  const gap = 12 * scale
  const padX = 24 * scale

  ctx.save()
  ctx.globalAlpha = alpha
  ctx.font = `800 ${Math.round(21 * scale)}px Inter, system-ui, sans-serif`
  const w = padX * 2 + iconSize + gap + textWidth(ctx, label)
  const left = cx - w * 0.5

  ctx.fillStyle = 'rgba(11, 15, 28, 0.78)'
  ctx.strokeStyle = color
  ctx.lineWidth = Math.max(1.5, 1.8 * scale)
  ctx.beginPath()
  ctx.roundRect(left, cy - h * 0.5, w, h, h * 0.5)
  ctx.fill()
  ctx.stroke()

  drawMapStatusIcon(ctx, status, left + padX + iconSize * 0.5, cy, iconSize, color)

  ctx.fillStyle = '#f2f3fa'
  ctx.textAlign = 'left'
  ctx.textBaseline = 'middle'
  ctx.fillText(label, left + padX + iconSize + gap, cy + 1)
  ctx.restore()
}

// ─── Replay recording layer ───────────────────────────────────────────────────
//
// Entrada (mapa → replay): el medallón del mapa "se abre" como un iris circular que crece hasta llenar
// el cuadro; la información del mapa se retira en escalonado (franja arriba, título abajo, barras a los
// lados). Salida (replay → resultados): empuje suave + oscurecimiento y una cortinilla diagonal con
// borde luminoso que barre de izquierda a derecha; los resultados entran justo detrás del borde.


interface ReplayPhase {
  /** The recording is on screen (at least partially). */
  visible: boolean
  /** The recording covers the whole canvas: nothing underneath needs to be painted. */
  opaque: boolean
  /** 0..1 radius progress of the opening iris. */
  iris: number
  /** 0..1 fade-in of the card's dark base. */
  appear: number
  /** 0..1 fade-in of the picture itself. */
  contentIn: number
  /** Extra zoom: settles from 1.14 to 1 on entry, pushes in slightly while it dissolves into black. */
  zoom: number
}

function replayPhase(t: number, tl: Timeline): ReplayPhase {
  const start = tl.replayStart
  const irisEnd = start + REPLAY_IRIS_DURATION
  const settle = easeOutCubic(segmentProgress(t, start, start + 1.9))
  const outro = easeInOutSine(segmentProgress(t, tl.fadeStart, tl.replayVisibleEnd))
  return {
    visible: t >= start && t < tl.replayVisibleEnd,
    opaque: t >= irisEnd && t < tl.replayVisibleEnd,
    iris: easeInOutQuart(segmentProgress(t, start, irisEnd)),
    appear: easeOutCubic(segmentProgress(t, start, start + 0.3)),
    contentIn: easeInOutCubic(segmentProgress(t, start + 0.08, start + 0.75)),
    zoom: lerp(1.14, 1, settle) * lerp(1, 1.04, outro),
  }
}

function drawSource(
  ctx: CanvasRenderingContext2D,
  source: CanvasImageSource,
  sw: number,
  sh: number,
  x: number,
  y: number,
  w: number,
  h: number,
  mode: 'cover' | 'contain',
  zoom = 1,
) {
  if (!sw || !sh) return
  const scale = (mode === 'cover' ? Math.max(w / sw, h / sh) : Math.min(w / sw, h / sh)) * zoom
  const dw = sw * scale
  const dh = sh * scale
  ctx.drawImage(source, x + (w - dw) * 0.5, y + (h - dh) * 0.5, dw, dh)
}

/** Dibuja un fotograma; si trae un segundo fotograma lo mezcla encima (interpolación). */
function drawReplayFrame(
  ctx: CanvasRenderingContext2D,
  frame: ReplayFrame,
  x: number,
  y: number,
  w: number,
  h: number,
  mode: 'cover' | 'contain',
  alpha: number,
  zoom: number,
) {
  ctx.globalAlpha = alpha
  drawSource(ctx, frame.a, frame.width, frame.height, x, y, w, h, mode, zoom)
  if (frame.b && frame.mix > 0.004) {
    ctx.globalAlpha = alpha * frame.mix
    drawSource(ctx, frame.b, frame.width, frame.height, x, y, w, h, mode, zoom)
  }
  ctx.globalAlpha = 1
}

/** El fotograma preparado por la app o, si no hay, el que tenga el <video> en este momento. */
function resolveReplayFrame(replay: ReplayInput): ReplayFrame | null {
  if (replay.frame) return replay.frame
  const video = replay.video
  if (!video || video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) return null
  return { a: video, b: null, mix: 0, width: video.videoWidth, height: video.videoHeight, key: Math.floor(video.currentTime * 12) }
}

/**
 * Entrada: iris circular que nace en el medallón del mapa. Con la grabación a pantalla completa no hay
 * recorte alguno. La salida (fundido a negro) se dibuja aparte, como última capa de `renderFrame`.
 */
function drawReplayLayer(
  ctx: CanvasRenderingContext2D,
  replay: ReplayInput,
  ph: ReplayPhase,
  width: number,
  height: number,
  sx: number,
  accentA: string,
  accentB: string,
) {
  if (!ph.visible) return

  const cx = width * 0.5
  const cy = height * 0.44
  const r0 = 150 * sx
  const r1 = Math.hypot(Math.max(cx, width - cx), Math.max(cy, height - cy)) + 4
  const irisActive = ph.iris < 0.999
  const radius = lerp(r0, r1, ph.iris)

  const frame = resolveReplayFrame(replay)
  const hasFrame = !!frame && frame.width > 0 && frame.height > 0

  ctx.save()
  if (irisActive) {
    ctx.beginPath()
    ctx.arc(cx, cy, radius, 0, Math.PI * 2)
    ctx.clip()
  }

  if (!hasFrame) {
    // Sin imagen todavía: base oscura, nunca un hueco.
    ctx.globalAlpha = ph.appear
    ctx.fillStyle = '#04060c'
    ctx.fillRect(0, 0, width, height)
    ctx.globalAlpha = 1
  } else {
    const videoRatio = frame.width / frame.height
    if (Math.abs(videoRatio - width / height) > 0.02) {
      // No es 16:9: el vídeo se ve entero y las franjas sobrantes quedan en negro puro.
      ctx.globalAlpha = ph.contentIn
      ctx.fillStyle = '#000'
      ctx.fillRect(0, 0, width, height)
      ctx.globalAlpha = 1
      drawReplayFrame(ctx, frame, 0, 0, width, height, 'contain', ph.contentIn, ph.zoom)
    } else {
      drawReplayFrame(ctx, frame, 0, 0, width, height, 'cover', ph.contentIn, ph.zoom)
    }
  }

  ctx.restore()

  if (irisActive) {
    // Aro de acento en el borde del iris; se ensancha y se apaga al abrirse.
    const fade = Math.pow(1 - ph.iris, 1.4) * ph.appear
    if (fade > 0.01) {
      const grad = ctx.createLinearGradient(cx - radius, cy - radius, cx + radius, cy + radius)
      grad.addColorStop(0, accentA)
      grad.addColorStop(1, accentB)
      ctx.save()
      ctx.strokeStyle = grad
      ctx.globalAlpha = fade * 0.28
      ctx.lineWidth = Math.max(8, 22 * sx * (1 - ph.iris * 0.5))
      ctx.beginPath()
      ctx.arc(cx, cy, radius, 0, Math.PI * 2)
      ctx.stroke()
      ctx.globalAlpha = fade
      ctx.lineWidth = Math.max(2, 4 * sx)
      ctx.beginPath()
      ctx.arc(cx, cy, radius, 0, Math.PI * 2)
      ctx.stroke()
      ctx.restore()
    }
  }
}

function drawTopPill(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  text: string,
  accent: string,
  alpha: number,
  scaleX: number,
) {
  if (alpha <= 0.001) return
  ctx.save()
  ctx.globalAlpha = alpha
  ctx.font = `900 ${Math.round(scaleX * 22)}px Inter, system-ui, sans-serif`
  const padX = scaleX * 25
  const h = scaleX * 46
  const w = textWidth(ctx, text) + padX * 2

  ctx.fillStyle = 'rgba(11, 15, 28, 0.72)'
  ctx.strokeStyle = accent
  ctx.lineWidth = Math.max(1.5, scaleX * 1.5)
  ctx.beginPath()
  ctx.roundRect(cx - w * 0.5, cy - h * 0.5, w, h, h * 0.5)
  ctx.fill()
  ctx.stroke()

  ctx.fillStyle = '#f2f3fa'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText(text, cx, cy + 1)
  ctx.restore()
}

function drawGradeBadge(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  radius: number,
  mark: string,
  progress: number,
) {
  const p = easeOutBack(progress)
  if (p <= 0.01) return
  const upper = (mark || 'A').toUpperCase()
  let primary = '#67e8f9'
  let secondary = '#a78bfa'
  if (upper === 'SH' || upper === 'XH') {
    primary = '#e2e8f0'
    secondary = '#94a3b8'
  } else if (upper.includes('X') || upper.includes('SS')) {
    primary = '#fde047'
    secondary = '#f59e0b'
  } else if (upper.startsWith('S')) {
    primary = '#67e8f9'
    secondary = '#38bdf8'
  } else if (upper === 'A') {
    primary = '#4ade80'
    secondary = '#22c55e'
  } else if (upper === 'B') {
    primary = '#60a5fa'
    secondary = '#818cf8'
  } else if (upper === 'C') {
    primary = '#c084fc'
    secondary = '#a855f7'
  } else if (upper === 'D') {
    primary = '#f87171'
    secondary = '#ef4444'
  }

  ctx.save()
  // Preserve the scene's fade while applying the badge's own entrance animation.
  const sceneAlpha = ctx.globalAlpha
  ctx.globalAlpha = sceneAlpha * clamp(progress * 1.4)
  ctx.translate(cx, cy)
  ctx.scale(p, p)

  const glow = ctx.createRadialGradient(0, 0, radius * 0.2, 0, 0, radius * 1.35)
  glow.addColorStop(0, `${primary}44`)
  glow.addColorStop(1, 'rgba(8, 10, 18, 0)')
  ctx.fillStyle = glow
  ctx.beginPath()
  ctx.arc(0, 0, radius * 1.35, 0, Math.PI * 2)
  ctx.fill()

  ctx.strokeStyle = primary
  ctx.lineWidth = Math.max(2.5, radius * 0.04)
  ctx.setLineDash([radius * 0.2, radius * 0.12])
  ctx.beginPath()
  ctx.arc(0, 0, radius * 1.05, 0, Math.PI * 2)
  ctx.stroke()
  ctx.setLineDash([])

  const textGrad = ctx.createLinearGradient(0, -radius * 0.7, 0, radius * 0.7)
  textGrad.addColorStop(0, '#ffffff')
  textGrad.addColorStop(0.45, primary)
  textGrad.addColorStop(1, secondary)

  ctx.fillStyle = textGrad
  ctx.font = `900 ${Math.round(radius * 1.28)}px Inter, system-ui, sans-serif`
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText(upper, 0, radius * 0.05)
  ctx.restore()
}


export function renderFrame(
  ctx: CanvasRenderingContext2D,
  input: RenderInput,
  rawTime: number,
  width: number,
  height: number,
): void {
  const tl = getTimeline(input.replay?.duration)
  const total = tl.total
  const t = ((rawTime % total) + total) % total
  // The results slide keeps its own clock; a replay pushes it back to the end of the video.
  const tr = t - tl.resultsShift
  const sx = width / 1920
  const sy = height / 1080
  const { profile, selectedScore, mapData, manualBeatmapTitle, textures } = input
  const materialYou = input.materialYou === true
  const accentA = materialYou ? '#d0bcff' : (input.accentPrimary ?? '#a78bfa')
  const accentB = materialYou ? '#b8c8ff' : (input.accentSecondary ?? '#67e8f9')

  const s1In = easeOutCubic(segmentProgress(t, 0.0, 0.75))
  const s1Out = 1 - easeInOutCubic(segmentProgress(t, 4.35, 5.15))
  const s1Alpha = t < 5.2 ? s1In * s1Out : 0

  const s2In = easeOutCubic(segmentProgress(t, 4.75, 5.55))
  // Without a replay the beatmap scene fades into the results. With one, its information leaves in
  // stages (`exit`) while the recording opens out of the medallion, and the scene is dropped once the
  // recording has covered it.
  const replayPhaseNow = input.replay && tl.hasReplay ? replayPhase(t, tl) : null
  const exit = tl.hasReplay ? easeInOutCubic(segmentProgress(t, tl.replayStart - 0.3, tl.replayStart + 0.65)) : 0
  const s2Out = tl.hasReplay
    ? 1 - easeInOutCubic(segmentProgress(t, tl.replayStart + 1.0, tl.replayStart + 1.4))
    : 1 - easeInOutCubic(segmentProgress(t, 10.2, 10.95))
  const s2End = tl.hasReplay ? tl.replayStart + 1.5 : 11.0
  const s2Alpha = t >= 4.7 && t < s2End ? s2In * s2Out : 0
  // The recording is full-frame and opaque for most of its length: nothing underneath is visible,
  // so none of it is painted (a large saving on phones).
  const replayCovers = replayPhaseNow !== null && replayPhaseNow.opaque

  const s3In = easeOutCubic(segmentProgress(tr, 10.72, 11.42))
  const s3Out = 1 - easeInOutCubic(segmentProgress(tr, 17.35, 18.0))
  const s3Alpha = tr >= 10.4 ? s3In * s3Out : 0

  if (!replayCovers) {
  const baseBg = ctx.createLinearGradient(0, 0, width, height)
  baseBg.addColorStop(0, materialYou ? '#171426' : '#090b16')
  baseBg.addColorStop(0.5, materialYou ? '#242039' : '#0f1426')
  baseBg.addColorStop(1, materialYou ? '#11131f' : '#080a12')
  ctx.fillStyle = baseBg
  ctx.fillRect(0, 0, width, height)

  const bgZoom = 1.06 + 0.03 * Math.sin((t / total) * Math.PI)
  const coverBlend = easeInOutCubic(segmentProgress(t, 4.7, 5.6))

  if (textures.bannerBlurred && coverBlend < 0.999) {
    ctx.save()
    ctx.globalAlpha = 0.58 * (1 - coverBlend)
    const bw = width * bgZoom
    const bh = height * bgZoom
    drawCoverImage(ctx, textures.bannerBlurred, (width - bw) * 0.5, (height - bh) * 0.5, bw, bh)
    ctx.restore()
  }

  if (coverBlend > 0.001) {
    const mapBackdrop = textures.beatmapBackgroundBlurred ?? textures.coverBlurred
    ctx.save()
    if (mapBackdrop) {
      ctx.globalAlpha = 0.9 * coverBlend
      const cw = width * bgZoom
      const ch = height * bgZoom
      drawCoverImage(ctx, mapBackdrop, (width - cw) * 0.5, (height - ch) * 0.5, cw, ch)
    } else {
      // No remote image available: keep the scene alive with an accent glow instead of a flat void.
      const glow = ctx.createRadialGradient(width * 0.5, height * 0.45, 0, width * 0.5, height * 0.45, width * 0.55)
      glow.addColorStop(0, `${accentA}55`)
      glow.addColorStop(0.6, `${accentB}22`)
      glow.addColorStop(1, 'rgba(8, 10, 18, 0)')
      ctx.globalAlpha = coverBlend
      ctx.fillStyle = glow
      ctx.fillRect(0, 0, width, height)
    }
    ctx.restore()
  }

  // Vignette + dot grid never change, so they are rendered once into a cached layer and
  // composited with a single drawImage instead of two full-screen fills per frame.
  const step = Math.max(24, Math.round(36 * sx))
  const overlayLayer = getStaticOverlayLayer(ctx, width, height, step)
  if (overlayLayer) {
    ctx.drawImage(overlayLayer, 0, 0, width, height)
  } else {
    paintStaticOverlay(ctx, width, height, step)
  }

  drawOuterFrame(ctx, width, height, t, accentA, accentB)

  if (s1Alpha > 0.001) {
    const p1 = segmentProgress(t, 0, 5.0)
    const leftCx = width * 0.215
    const cy = height * 0.36
    const avatarRadius = 142 * sx
    const insights = profile ? getCachedProfileInsights(profile) : null

    drawTopPill(
      ctx,
      width * 0.5,
      84 * sy,
      profile ? `OSU!DROID PLAYER · ${String(profile.Region ?? 'GLOBAL').toUpperCase()}` : 'OSU!DROID PLAYER PROFILE',
      accentB,
      s1Alpha * easeOutCubic(segmentProgress(t, 0.15, 0.85)),
      sx * 1.3,
    )

    drawCircularMedallion(
      ctx,
      leftCx,
      cy,
      avatarRadius,
      t,
      textures.avatar,
      profile ? profile.Username.charAt(0).toUpperCase() : '?',
      accentA,
      accentB,
      0.88 + 0.12 * easeOutQuart(segmentProgress(t, 0.05, 0.9)),
      s1Alpha,
    )

    // Soft divider between identity (left) and numbers (right)
    ctx.save()
    ctx.globalAlpha = s1Alpha * 0.5 * easeOutCubic(segmentProgress(t, 0.3, 1.1))
    const dividerGrad = ctx.createLinearGradient(0, 170 * sy, 0, 700 * sy)
    dividerGrad.addColorStop(0, 'rgba(255,255,255,0)')
    dividerGrad.addColorStop(0.5, accentB)
    dividerGrad.addColorStop(1, 'rgba(255,255,255,0)')
    ctx.fillStyle = dividerGrad
    ctx.fillRect(width * 0.425, 170 * sy, Math.max(2, 2 * sx), 530 * sy)
    ctx.restore()

    // Identity block
    const textProg = easeOutCubic(segmentProgress(t, 0.35, 1.15))
    const yOffset = (1 - textProg) * 20 * sy
    ctx.save()
    ctx.globalAlpha = s1Alpha * textProg
    ctx.textAlign = 'center'
    ctx.textBaseline = 'top'

    ctx.fillStyle = '#ffffff'
    ctx.font = `900 ${Math.round(62 * sx)}px Inter, system-ui, sans-serif`
    ctx.fillText(
      fitText(ctx, profile?.Username ?? 'PLAYER NAME', width * 0.36),
      leftCx,
      cy + avatarRadius + 42 * sy + yOffset,
    )

    ctx.fillStyle = accentA
    ctx.font = `800 ${Math.round(24 * sx)}px Inter, system-ui, sans-serif`
    const subline = profile
      ? `UID #${profile.UserId}  ·  ${formatInt(profile.OverallPlaycount)} PLAYS`
      : 'ENTER A PLAYER UID OR USERNAME'
    ctx.fillText(subline, leftCx, cy + avatarRadius + 118 * sy + yOffset)
    ctx.restore()

    if (profile) {
      const chips: Array<[string, string]> = []
      if (profile.Supporter) chips.push(['SUPPORTER', '#f472b6'])
      if (profile.CoreDeveloper) chips.push(['CORE DEV', accentB])
      else if (profile.Developer) chips.push(['DEVELOPER', accentB])
      if (profile.Contributor) chips.push(['CONTRIBUTOR', accentA])
      if (chips.length === 0 && insights?.daysSinceLogin != null) {
        chips.push([
          insights.daysSinceLogin < 1 ? 'ACTIVE TODAY' : `LAST SEEN ${Math.floor(insights.daysSinceLogin)}D AGO`,
          accentB,
        ])
      }
      ctx.save()
      ctx.font = `800 ${Math.round(17 * sx)}px Inter, system-ui, sans-serif`
      const chipWidths = chips.map(([text]) => textWidth(ctx, text) + 34 * sx)
      const chipGap = 12 * sx
      let chipX = leftCx - (chipWidths.reduce((a, b) => a + b, 0) + chipGap * (chips.length - 1)) * 0.5
      ctx.restore()
      chips.forEach(([text, color], i) => {
        drawChip(
          ctx,
          chipX + chipWidths[i] * 0.5,
          cy + avatarRadius + 190 * sy + yOffset,
          text,
          color,
          sx,
          s1Alpha * textProg,
        )
        chipX += chipWidths[i] + chipGap
      })

      // Ranking & performance bars (right side, large)
      const globalRank = Number(profile.GlobalRank)
      const countryRank = Number(profile.CountryRank)
      const overallPP = Number(profile.OverallPP)
      const accuracyPercent = toPercent(profile.OverallAccuracy)
      const rankNorm = globalRank > 0 ? clamp(1 - Math.log10(globalRank) / 6) : 0
      const countryNorm = countryRank > 0 ? clamp(1 - Math.log10(countryRank) / 5) : 0
      const ppNorm = clamp(overallPP / 12000)
      const accNorm = clamp((accuracyPercent - 85) / 15)

      ctx.save()
      ctx.globalAlpha = s1Alpha * easeOutCubic(segmentProgress(t, 0.4, 1.1))
      ctx.fillStyle = accentB
      ctx.font = `800 ${Math.round(22 * sx)}px Inter, system-ui, sans-serif`
      ctx.textAlign = 'center'
      ctx.textBaseline = 'top'
      ctx.fillText('RANKING & PERFORMANCE', width * 0.695, 168 * sy)
      ctx.restore()

      drawVerticalStatBars(
        ctx,
        width * 0.695,
        620 * sy,
        {
          barWidth: 46 * sx,
          barHeight: 290 * sy,
          valueFont: 40 * sx,
          labelFont: 22 * sx,
          minGap: 64 * sx,
        },
        [
          {
            label: 'GLOBAL',
            valueText: globalRank > 0 ? `#${formatInt(globalRank)}` : 'UNRANKED',
            fillRatio: rankNorm,
            accent: accentA,
          },
          {
            label: 'COUNTRY',
            valueText: countryRank > 0 ? `#${formatInt(countryRank)}` : 'UNRANKED',
            fillRatio: countryNorm,
            accent: accentB,
          },
          {
            label: 'TOTAL PP',
            valueText: Number.isFinite(overallPP) ? formatInt(Math.round(overallPP)) : '—',
            fillRatio: ppNorm,
            accent: accentB,
          },
          {
            label: 'ACCURACY',
            valueText: Number.isFinite(accuracyPercent) ? `${accuracyPercent.toFixed(2)}%` : '—',
            fillRatio: accNorm,
            accent: accentA,
          },
        ],
        segmentProgress(t, 0.4, 2.4),
        s1Alpha,
      )

      // Useful derived stats
      const details: Array<[string, string]> = [
        ['BEST PLAY', formatPP(insights?.topPlayPP)],
        ['TOP 50 AVERAGE', formatPP(insights?.avgTop50PP)],
        ['TOP 50 ACCURACY', insights?.avgTop50Accuracy != null ? `${insights.avgTop50Accuracy.toFixed(2)}%` : '—'],
        [
          'TOP 50 RANKS',
          insights && insights.topPlayCount > 0 ? `${insights.ssCount} SS  ·  ${insights.sCount} S` : '—',
        ],
        [
          'FAVORITE MODS',
          insights?.favoriteMods ? `${insights.favoriteMods}  ·  ${insights.favoriteModsCount}/${insights.topPlayCount}` : '—',
        ],
        ['AVG SCORE / PLAY', insights?.avgScorePerPlay != null ? formatOptionalCount(insights.avgScorePerPlay) : '—'],
        ['PLAYS / DAY', insights?.playsPerDay != null ? insights.playsPerDay.toFixed(1) : '—'],
        ['ACCOUNT AGE', formatAccountAge(insights?.accountAgeDays ?? null)],
      ]
      const cols = 4
      const gapX = 18 * sx
      const gapY = 14 * sy
      const cardW = (width * 0.88 - gapX * (cols - 1)) / cols
      const cardH = 108 * sy
      const left = width * 0.06
      const top = 752 * sy
      details.forEach(([label, value], i) => {
        const progress = easeOutCubic(segmentProgress(t, 1.15 + i * 0.055, 1.85 + i * 0.055))
        if (progress <= 0.01) return
        const col = i % cols
        const row = Math.floor(i / cols)
        const x = left + col * (cardW + gapX)
        const y = top + row * (cardH + gapY) + (1 - progress) * 12 * sy
        ctx.save()
        ctx.globalAlpha = s1Alpha * progress
        ctx.fillStyle = 'rgba(12, 17, 31, 0.8)'
        ctx.strokeStyle = `${accentA}66`
        ctx.lineWidth = Math.max(1, 1.4 * sx)
        ctx.beginPath()
        ctx.roundRect(x, y, cardW, cardH, 14 * sx)
        ctx.fill()
        ctx.stroke()
        ctx.fillStyle = i % 2 === 0 ? accentA : accentB
        ctx.beginPath()
        ctx.roundRect(x + 16 * sx, y + 20 * sy, Math.max(4, 5 * sx), cardH - 40 * sy, 3 * sx)
        ctx.fill()
        ctx.textAlign = 'left'
        ctx.textBaseline = 'top'
        ctx.fillStyle = '#aab6d6'
        ctx.font = `800 ${Math.round(16 * sx)}px Inter, system-ui, sans-serif`
        ctx.fillText(label, x + 38 * sx, y + 20 * sy)
        ctx.fillStyle = '#ffffff'
        ctx.font = `900 ${Math.round(34 * sx)}px Inter, system-ui, sans-serif`
        ctx.fillText(fitText(ctx, value, cardW - 56 * sx), x + 38 * sx, y + 52 * sy)
        ctx.restore()
      })
    }

    void p1
  }

  if (s2Alpha > 0.001) {
    const cx = width * 0.5
    const cy = height * 0.44
    const coverRadius = 148 * sx

    const moddedStats = mapData ? getModdedBeatmapStatsCached(mapData, selectedScore?.mods) : null
    const modsLabel = formatScoreModsCached(selectedScore?.mods)
    const hasMods = modsLabel !== 'NM'

    const stripItems: StripItem[] = []
    if (mapData) {
      const stars = Number(mapData.difficulty_rating)
      if (Number.isFinite(stars)) {
        stripItems.push({
          label: hasMods ? 'STARS · NOMOD' : 'STAR RATING',
          value: `★ ${stars.toFixed(2)}`,
          color: starColor(stars),
        })
      }
      if (moddedStats?.bpm != null) {
        const lo = mapData.min_bpm
        const hi = mapData.max_bpm
        const rate = moddedStats.rate
        const varies = typeof lo === 'number' && typeof hi === 'number' && Math.round(lo) !== Math.round(hi)
        stripItems.push({
          label: 'BPM',
          value: varies ? `${Math.round(lo * rate)}–${Math.round(hi * rate)}` : String(Math.round(moddedStats.bpm)),
        })
      }
      if (moddedStats?.length != null) {
        stripItems.push({ label: 'LENGTH', value: formatDuration(moddedStats.length) })
      }
      if (moddedStats && Math.abs(moddedStats.rate - 1) > 0.001) {
        stripItems.push({ label: 'SPEED', value: `${moddedStats.rate.toFixed(2)}x`, color: accentB })
      }
      if (selectedScore) {
        stripItems.push({ label: 'MODS', value: modsLabel, color: hasMods ? accentA : '#ffffff' })
      }
    }
    if (stripItems.length === 0) stripItems.push({ label: 'BEATMAP', value: 'NOW PLAYING' })

    drawStatStrip(
      ctx,
      cx,
      118 * sy - exit * 64 * sy,
      stripItems,
      accentA,
      s2Alpha * (1 - exit) * easeOutCubic(segmentProgress(t, 4.95, 5.65)),
      sx,
      segmentProgress(t, 4.85, 6.15),
    )

    drawCircularMedallion(
      ctx,
      cx,
      cy,
      coverRadius,
      t,
      textures.cover,
      '♫',
      accentB,
      accentA,
      0.86 + 0.14 * easeOutQuart(segmentProgress(t, 4.85, 5.75)),
      s2Alpha,
    )

    const leftBars: VerticalStatBar[] = []
    if (moddedStats?.cs != null) {
      leftBars.push({
        label: 'CS',
        valueText: moddedStats.cs.toFixed(1),
        fillRatio: clamp(moddedStats.cs / 10),
        accent: accentB,
      })
    }
    if (moddedStats?.ar != null) {
      leftBars.push({
        label: 'AR',
        valueText: moddedStats.ar.toFixed(1),
        fillRatio: clamp(moddedStats.ar / 11),
        accent: accentA,
      })
    }

    const rightBars: VerticalStatBar[] = []
    if (moddedStats?.od != null) {
      rightBars.push({
        label: 'OD',
        valueText: moddedStats.od.toFixed(1),
        fillRatio: clamp(moddedStats.od / 11),
        accent: accentA,
      })
    }
    if (moddedStats?.hp != null) {
      rightBars.push({
        label: 'HP',
        valueText: moddedStats.hp.toFixed(1),
        fillRatio: clamp(moddedStats.hp / 10),
        accent: accentB,
      })
    }

    const barAnim = segmentProgress(t, 5.2, 7.2)
    const sideBarStyle: VerticalBarStyle = {
      barWidth: 42 * sx,
      barHeight: 250 * sy,
      valueFont: 42 * sx,
      labelFont: 26 * sx,
      minGap: 70 * sx,
    }
    drawVerticalStatBars(ctx, width * 0.215 - exit * 150 * sx, cy + 120 * sy, sideBarStyle, leftBars, barAnim, s2Alpha * (1 - exit))
    drawVerticalStatBars(ctx, width * 0.785 + exit * 150 * sx, cy + 120 * sy, sideBarStyle, rightBars, barAnim, s2Alpha * (1 - exit))

    const titleProg = easeOutCubic(segmentProgress(t, 5.1, 5.95))
    const yOff = (1 - titleProg) * 22 * sy + exit * 38 * sy
    ctx.save()
    ctx.globalAlpha = s2Alpha * titleProg * (1 - exit)
    ctx.textAlign = 'center'
    ctx.textBaseline = 'top'

    const artist = mapData?.beatmapset.artist ?? 'OSU!DROID BEATMAP'
    const title = mapData?.beatmapset.title ?? (manualBeatmapTitle.trim() || selectedScore?.filename || 'SELECT A SCORE OR BEATMAP')
    const diffLine = mapData
      ? `[${mapData.version}]  ·  MAPPED BY ${mapData.beatmapset.creator.toUpperCase()}`
      : 'BEATMAP SHOWCASE'

    ctx.fillStyle = accentB
    ctx.font = `800 ${Math.round(24 * sx)}px Inter, system-ui, sans-serif`
    ctx.fillText(fitText(ctx, artist.toUpperCase(), width * 0.72), cx, cy + coverRadius + 36 * sy + yOff)

    ctx.fillStyle = '#ffffff'
    ctx.font = `900 ${Math.round(54 * sx)}px Inter, system-ui, sans-serif`
    ctx.fillText(fitText(ctx, title, width * 0.78), cx, cy + coverRadius + 70 * sy + yOff)

    ctx.fillStyle = '#d4c8ff'
    ctx.font = `700 ${Math.round(24 * sx)}px Inter, system-ui, sans-serif`
    ctx.fillText(fitText(ctx, diffLine, width * 0.76), cx, cy + coverRadius + 138 * sy + yOff)

    const hasCounts = mapData != null && [mapData.total_objects, mapData.count_circles, mapData.count_sliders, mapData.count_spinners, mapData.max_combo].some((value) => value != null)
    if (mapData && hasCounts) {
      const counts = [
        mapData.total_objects != null ? `${mapData.total_objects} OBJECTS` : null,
        mapData.count_circles != null ? `${mapData.count_circles} CIRCLES` : null,
        mapData.count_sliders != null ? `${mapData.count_sliders} SLIDERS` : null,
        mapData.count_spinners != null ? `${mapData.count_spinners} SPINNERS` : null,
        mapData.max_combo != null ? `${mapData.max_combo}x MAX COMBO` : null,
      ].filter(Boolean).join('   ·   ')
      ctx.fillStyle = '#aab6d6'
      ctx.font = `700 ${Math.round(19 * sx)}px Inter, system-ui, sans-serif`
      ctx.fillText(fitText(ctx, counts, width * 0.8), cx, cy + coverRadius + 178 * sy + yOff)
    }
    ctx.restore()

    // Ranked / loved / graveyard… with its icon, right under the map information.
    const mapStatus = mapData ? resolveMapStatusCached(mapData) : null
    if (mapStatus) {
      const statusProg = easeOutCubic(segmentProgress(t, 5.5, 6.25))
      drawMapStatusBadge(
        ctx,
        cx,
        cy + coverRadius + (hasCounts ? 246 : 196) * sy + (1 - statusProg) * 16 * sy + exit * 30 * sy,
        mapStatus,
        sx,
        s2Alpha * statusProg * (1 - exit),
      )
    }
  }

  } // !replayCovers

  if (input.replay && replayPhaseNow) {
    drawReplayLayer(ctx, input.replay, replayPhaseNow, width, height, sx, accentA, accentB)
  }

  if (s3Alpha > 0.001) {
    const enter3 = easeOutQuart(segmentProgress(tr, 10.72, 11.42))

    const leftX = width * 0.23
    const leftY = height * 0.43

    ctx.save()
    ctx.globalAlpha = s3Alpha * enter3
    // The player card glides in from the left and settles softly into place.
    const cardSlide = easeOutQuart(segmentProgress(tr, 10.72, 11.65))
    ctx.translate(-(1 - cardSlide) * 120 * sx, 0)

    const cardW = 360 * sx
    const cardH = 560 * sy
    ctx.fillStyle = 'rgba(13, 17, 32, 0.74)'
    ctx.strokeStyle = 'rgba(167, 139, 250, 0.32)'
    ctx.lineWidth = Math.max(1.5, 2 * sx)
    ctx.beginPath()
    ctx.roundRect(leftX - cardW * 0.5, height * 0.5 - cardH * 0.5, cardW, cardH, 24 * sx)
    ctx.fill()
    ctx.stroke()

    drawCircularMedallion(
      ctx,
      leftX,
      leftY - 68 * sy,
      92 * sx,
      t,
      textures.avatar,
      profile ? profile.Username.charAt(0).toUpperCase() : '?',
      accentA,
      accentB,
      1,
      s3Alpha * enter3,
    )

    ctx.fillStyle = '#ffffff'
    ctx.font = `900 ${Math.round(32 * sx)}px Inter, system-ui, sans-serif`
    ctx.textAlign = 'center'
    ctx.textBaseline = 'top'
    ctx.fillText(fitText(ctx, profile?.Username ?? 'PLAYER', cardW * 0.84), leftX, leftY + 56 * sy)

    ctx.fillStyle = accentB
    ctx.font = `800 ${Math.round(15 * sx)}px Inter, system-ui, sans-serif`
    ctx.fillText(
      profile ? `${Number(profile.GlobalRank) > 0 ? `#${formatInt(Number(profile.GlobalRank))} GLOBAL` : 'UNRANKED'} · ${String(profile.Region ?? 'GLOBAL').toUpperCase()}` : 'OSU!DROID',
      leftX,
      leftY + 102 * sy,
    )

    if (profile) {
      ctx.fillStyle = '#9aa5c4'
      ctx.font = `700 ${Math.round(15 * sx)}px Inter, system-ui, sans-serif`
      ctx.fillText(
        `${formatOptionalCount(profile.OverallPP)} PP  ·  ${formatProfileAccuracy(profile.OverallAccuracy)}`,
        leftX,
        leftY + 134 * sy,
      )
    }

    const mapLabel = mapData
      ? `${mapData.beatmapset.title} [${mapData.version}]`
      : manualBeatmapTitle.trim() || selectedScore?.filename || 'BEATMAP'
    ctx.fillStyle = 'rgba(167, 139, 250, 0.14)'
    ctx.beginPath()
    ctx.roundRect(leftX - cardW * 0.42, leftY + 182 * sy, cardW * 0.84, 52 * sy, 12 * sx)
    ctx.fill()

    ctx.fillStyle = '#e2e8f0'
    ctx.font = `700 ${Math.round(15 * sx)}px Inter, system-ui, sans-serif`
    ctx.fillText(fitText(ctx, mapLabel, cardW * 0.76), leftX, leftY + 199 * sy)
    ctx.restore()

    const rightStartX = width * 0.41
    const rightW = width * 0.51

    ctx.save()
    ctx.globalAlpha = s3Alpha

    const gradeProg = segmentProgress(tr, 11.1, 11.95)
    drawGradeBadge(
      ctx,
      rightStartX + 110 * sx,
      height * 0.30,
      92 * sx,
      displayMarkCached(selectedScore),
      gradeProg,
    )

    const heroProg = easeOutCubic(segmentProgress(tr, 11.25, 12.1))
    const heroX = rightStartX + 255 * sx + (1 - heroProg) * 35 * sx
    ctx.save()
    ctx.globalAlpha = s3Alpha * heroProg
    ctx.textAlign = 'left'
    ctx.textBaseline = 'top'

    ctx.fillStyle = accentB
    ctx.font = `800 ${Math.round(16 * sx)}px Inter, system-ui, sans-serif`
    ctx.fillText('PERFORMANCE RESULT', heroX, height * 0.20)

    const countProg = easeOutQuart(segmentProgress(tr, 11.3, 12.8))
    const rawScore = selectedScore?.score ?? 0
    const shownScore = Math.round(rawScore * countProg)
    ctx.fillStyle = '#ffffff'
    ctx.font = `900 ${Math.round(64 * sx)}px Inter, system-ui, sans-serif`
    ctx.fillText(selectedScore ? formatInt(shownScore) : 'NO SCORE SELECTED', heroX, height * 0.235)

    const modText = selectedScore ? `MODS: ${formatScoreModsCached(selectedScore.mods)}` : 'MODS: —'
    ctx.fillStyle = accentA
    ctx.font = `800 ${Math.round(20 * sx)}px Inter, system-ui, sans-serif`
    ctx.fillText(modText, heroX, height * 0.32)
    ctx.restore()

    const metrics = [
      {
        label: 'PERFORMANCE',
        value: selectedScore ? `${Number(selectedScore.pp || 0).toFixed(2)} PP` : '—',
        accent: accentA,
      },
      {
        label: 'ACCURACY',
        value: selectedScore ? `${normalizeScoreAccuracy(selectedScore).toFixed(2)}%` : '—',
        accent: accentB,
      },
      {
        label: 'COMBO',
        value: selectedScore?.combo != null
          ? `${formatInt(Math.round(selectedScore.combo * countProg))}x${mapData?.max_combo ? ` / ${formatInt(mapData.max_combo)}x` : ''}`
          : '—',
        accent: accentB,
      },
      {
        label: 'MISSES',
        value: selectedScore?.miss != null ? formatOptionalCount(selectedScore.miss) : '—',
        accent: selectedScore && selectedScore.miss === 0 ? '#4ade80' : '#f87171',
      },
      {
        label: '300 / 100 / 50',
        value: selectedScore
          ? `${formatOptionalCount(selectedScore.perfect)} / ${formatOptionalCount(selectedScore.good)} / ${formatOptionalCount(selectedScore.bad)}`
          : '—',
        accent: '#c4b5fd',
      },
      {
        label: 'SLIDER HEAD / TICK',
        value: selectedScore ? `${formatOptionalCount(selectedScore.sliderHeadHit)} / ${formatOptionalCount(selectedScore.sliderTickHit)}` : '—',
        accent: '#94a3b8',
      },
      {
        label: 'SLIDER REPEAT / END',
        value: selectedScore ? `${formatOptionalCount(selectedScore.sliderRepeatHit)} / ${formatOptionalCount(selectedScore.sliderEndHit)}` : '—',
        accent: '#94a3b8',
      },
      {
        label: 'PLAYED ON',
        value: selectedScore ? formatScoreDate(selectedScore.date) : '—',
        accent: '#94a3b8',
      },
    ]

    const cols = 4
    const cellGapX = 12 * sx
    const cellGapY = 14 * sy
    const cellW = (rightW - cellGapX * (cols - 1)) / cols
    const cellH = 116 * sy
    const gridTop = height * 0.47

    metrics.forEach((m, i) => {
      const mProg = easeOutCubic(segmentProgress(tr, 11.45 + i * 0.14, 12.15 + i * 0.14))
      if (mProg <= 0.01) return
      const col = i % cols
      const row = Math.floor(i / cols)
      const x = rightStartX + col * (cellW + cellGapX)
      const y = gridTop + row * (cellH + cellGapY) + (1 - mProg) * 18 * sy

      ctx.save()
      ctx.globalAlpha = s3Alpha * mProg
      ctx.fillStyle = materialYou ? 'rgba(52, 46, 73, 0.88)' : 'rgba(15, 20, 38, 0.78)'
      ctx.strokeStyle = 'rgba(160, 174, 210, 0.18)'
      ctx.lineWidth = Math.max(1, 1.5 * sx)
      ctx.beginPath()
      ctx.roundRect(x, y, cellW, cellH, 16 * sx)
      ctx.fill()
      ctx.stroke()

      ctx.fillStyle = m.accent
      ctx.beginPath()
      ctx.roundRect(x + 14 * sx, y + 22 * sy, Math.max(4, 5 * sx), cellH - 44 * sy, 3 * sx)
      ctx.fill()

      ctx.fillStyle = '#9aa5c4'
      ctx.font = `800 ${Math.round(13 * sx)}px Inter, system-ui, sans-serif`
      ctx.textAlign = 'left'
      ctx.textBaseline = 'top'
      ctx.fillText(fitText(ctx, m.label, cellW - 44 * sx), x + 32 * sx, y + 24 * sy)

      ctx.fillStyle = '#ffffff'
      // Shrink long values (e.g. "1,850x / 1,900x") to fit before resorting to an ellipsis.
      let valueSize = Math.round(30 * sx)
      const minSize = Math.round(19 * sx)
      ctx.font = `900 ${valueSize}px Inter, system-ui, sans-serif`
      while (valueSize > minSize && textWidth(ctx, m.value) > cellW - 44 * sx) {
        valueSize -= 1
        ctx.font = `900 ${valueSize}px Inter, system-ui, sans-serif`
      }
      ctx.fillText(fitText(ctx, m.value, cellW - 44 * sx), x + 32 * sx, y + 58 * sy)
      ctx.restore()
    })

    ctx.restore()
  }

  // The recording dissolves into black, the screen stays black for REPLAY_BLACK_HOLD seconds and then
  // the black lifts off the results slide. This overlay is deliberately drawn last.
  if (tl.hasReplay) {
    const blackIn = easeInOutSine(segmentProgress(t, tl.fadeStart, tl.replayVisibleEnd))
    const liftStart = tl.replayVisibleEnd + REPLAY_BLACK_HOLD
    const blackOut = easeInOutCubic(segmentProgress(t, liftStart, liftStart + REPLAY_BLACK_LIFT))
    const blackAlpha = clamp(blackIn * (1 - blackOut))
    if (blackAlpha > 0.001) {
      ctx.save()
      ctx.globalAlpha = blackAlpha
      ctx.fillStyle = '#000000'
      ctx.fillRect(0, 0, width, height)
      ctx.restore()
    }
  }
}
