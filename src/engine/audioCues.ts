import { getTimeline, type Timeline } from './cinematicRenderer'

export interface SoundCue {
  at: number
  kind: 'transition' | 'statTick' | 'barRise' | 'capsuleOpen' | 'gradeReveal' | 'scoreTick' | 'scoreFinal'
  intensity: number
  frequency?: number
}

/** Ganancia de los efectos de sonido (transiciones, barras, puntuación…), igual en vista previa y exportación. */
export const SFX_GAIN = 2.0

/** Volumen de la música de preview del mapa (antes 0.20). */
export const MAP_PREVIEW_VOLUME = 0.14

/** Score counter window on the results slide's own clock (a replay shifts it, see Timeline). */
export const SCORE_COUNT_START = 11.3
export const SCORE_COUNT_END = 12.8

/** Same clamped easeOutQuart used by the canvas score counter. `t` is on the results clock. */
export function scoreCountProgressAt(t: number): number {
  if (t <= SCORE_COUNT_START) return 0
  if (t >= SCORE_COUNT_END) return 1
  const p = (t - SCORE_COUNT_START) / (SCORE_COUNT_END - SCORE_COUNT_START)
  return 1 - Math.pow(1 - p, 4)
}

/** Exact inverse of easeOutQuart, mapping a visible progress threshold to the results clock. */
export function timeForScoreProgress(visualProgress: number): number {
  const p = Math.max(0, Math.min(1, visualProgress))
  return SCORE_COUNT_START + (1 - Math.pow(1 - p, 0.25)) * (SCORE_COUNT_END - SCORE_COUNT_START)
}

/**
 * The renderer displays Math.round(score * easeOutQuart(progress)).
 * Therefore the displayed integer n first appears at progress (n - 0.5) / score.
 * We choose at most 18 representative displayed values, then invert those exact
 * rounding thresholds. This keeps the sound count restrained without arbitrary timing.
 */
function buildScoreTicks(finalScore: number | null | undefined, shift: number): SoundCue[] {
  const numericScore = Number(finalScore)
  const rawScore = Number.isFinite(numericScore) ? Math.max(0, numericScore) : 0
  if (rawScore <= 0) return []

  // Sample the actual visual counter at evenly spaced moments. Each cue is
  // emitted only if Math.round(score * easeOutQuart(progress)) has increased.
  // This avoids compressing all ticks near 11.3s for large scores while keeping
  // every sound tied to a value that is visibly on screen at that exact instant.
  const tickCount = 16
  const previousValues = new Set<number>()
  const cues: SoundCue[] = []
  let lastDisplayed = 0

  for (let i = 1; i <= tickCount; i++) {
    const at = SCORE_COUNT_START + ((SCORE_COUNT_END - SCORE_COUNT_START) * i) / (tickCount + 1)
    const progress = scoreCountProgressAt(at)
    const displayed = Math.round(rawScore * progress)
    if (displayed <= lastDisplayed || previousValues.has(displayed)) continue

    previousValues.add(displayed)
    lastDisplayed = displayed
    cues.push({
      at: at + shift,
      kind: 'scoreTick',
      intensity: 0.48 + (i / tickCount) * 0.42,
      frequency: 760 + (i / tickCount) * 520,
    })
  }
  return cues
}

export function buildTimelineCues(finalScore: number | null | undefined, timeline: Timeline = getTimeline()): SoundCue[] {
  // Results-slide cues are written on the slide's own clock and moved to where it really plays.
  const shift = timeline.resultsShift
  const cues: SoundCue[] = [
    // Scene transitions.
    { at: 0.12, kind: 'transition', intensity: 0.66, frequency: 740 },
    { at: 4.75, kind: 'transition', intensity: 0.78, frequency: 680 },
    { at: 10.72 + shift, kind: 'transition', intensity: 0.82, frequency: 590 },

    // Player scene: four ranking/performance bars start at staggered visual thresholds.
    ...Array.from({ length: 4 }, (_, i) => ({
      at: 0.4 + (2.4 * i * 0.14) + 0.025,
      kind: 'barRise' as const,
      intensity: 0.68 + i * 0.075,
      frequency: 490 + i * 48,
    })),
    // Identity chips arrive with the player information block.
    { at: 0.92, kind: 'statTick', intensity: 0.34, frequency: 760 },

    // Beatmap scene: capsule opening and paired CS/AR, OD/HP bars.
    { at: 4.96, kind: 'capsuleOpen', intensity: 0.48, frequency: 620 },
    { at: 5.38, kind: 'capsuleOpen', intensity: 0.54, frequency: 790 },
    ...Array.from({ length: 2 }, (_, i) => ({
      at: 5.2 + i * 0.28 + 0.025,
      kind: 'barRise' as const,
      intensity: 0.40 + i * 0.07,
      frequency: 540 + i * 58,
    })),

    // Results scene: grade, headline, score and eight metric cards.
    { at: 11.12 + shift, kind: 'gradeReveal', intensity: 0.76, frequency: 660 },
    { at: 11.27 + shift, kind: 'statTick', intensity: 0.40, frequency: 880 },
    ...Array.from({ length: 8 }, (_, i) => ({
      at: 11.48 + i * 0.14 + shift,
      kind: 'statTick' as const,
      intensity: 0.34 + (i / 7) * 0.22,
      frequency: 790 + (i % 4) * 48,
    })),
    ...buildScoreTicks(finalScore, shift),
    { at: SCORE_COUNT_END + shift, kind: 'scoreFinal', intensity: 0.82, frequency: 1120 },
  ]

  // The recording opens out of the beatmap stats with its own transition sound.
  if (timeline.hasReplay) {
    cues.push({ at: timeline.replayStart + 0.05, kind: 'transition', intensity: 0.8, frequency: 560 })
  }

  return cues
    .filter((cue) => Number.isFinite(cue.at) && cue.at >= 0 && cue.at <= timeline.total)
    .sort((a, b) => a.at - b.at)
}

function makeNoiseBuffer(ctx: BaseAudioContext, cue: SoundCue, duration: number): AudioBuffer {
  const length = Math.max(1, Math.ceil(ctx.sampleRate * duration))
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate)
  const channel = buffer.getChannelData(0)
  // Seeded noise: the same cue has the same whoosh texture in preview and export.
  let seed = (Math.floor(cue.at * 100000) ^ Math.floor((cue.frequency ?? 680) * 17) ^ 0x6d2b79f5) >>> 0
  for (let i = 0; i < length; i++) {
    seed ^= seed << 13
    seed ^= seed >>> 17
    seed ^= seed << 5
    const random = ((seed >>> 0) / 0xffffffff) * 2 - 1
    channel[i] = random * (1 - i / length)
  }
  return buffer
}

export function scheduleSoundCue(ctx: BaseAudioContext, destination: AudioNode, cue: SoundCue, when: number): void {
  const startAt = Math.max(ctx.currentTime, when)
  const k = Math.max(0.08, Math.min(1, cue.intensity))

  const tone = (frequency: number, type: OscillatorType, peak: number, duration: number, rise = 0.008, endFrequency?: number, offset = 0) => {
    const osc = ctx.createOscillator()
    const env = ctx.createGain()
    const at = startAt + offset
    osc.type = type
    osc.frequency.setValueAtTime(Math.max(30, frequency), at)
    if (endFrequency && endFrequency > 0) osc.frequency.exponentialRampToValueAtTime(endFrequency, at + duration * 0.72)
    env.gain.setValueAtTime(0.0001, at)
    env.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak * k * 1.32), at + rise)
    env.gain.exponentialRampToValueAtTime(0.0001, at + duration)
    osc.connect(env)
    env.connect(destination)
    osc.start(at)
    osc.stop(at + duration + 0.01)
  }

  if (cue.kind === 'transition') {
    const f = cue.frequency ?? 680
    tone(f, 'sine', 0.072, 0.30, 0.025, f * 0.74)
    tone(f * 1.34, 'triangle', 0.034, 0.27, 0.025, f * 1.34 * 0.76, 0.006)
    tone(f * 2.02, 'sine', 0.018, 0.18, 0.02, f * 2.02 * 0.86, 0.012)

    const noise = ctx.createBufferSource()
    const filter = ctx.createBiquadFilter()
    const gain = ctx.createGain()
    noise.buffer = makeNoiseBuffer(ctx, cue, 0.26)
    filter.type = 'lowpass'
    filter.frequency.setValueAtTime(1850, startAt)
    filter.frequency.exponentialRampToValueAtTime(600, startAt + 0.24)
    gain.gain.setValueAtTime(0.0001, startAt)
    gain.gain.linearRampToValueAtTime(0.050 * k, startAt + 0.05)
    gain.gain.exponentialRampToValueAtTime(0.0001, startAt + 0.26)
    noise.connect(filter)
    filter.connect(gain)
    gain.connect(destination)
    noise.start(startAt)
    noise.stop(startAt + 0.27)
    return
  }

  if (cue.kind === 'statTick') {
    const f = cue.frequency ?? 820
    tone(f, 'sine', 0.026, 0.052, 0.004, f * 1.16)
    return
  }

  if (cue.kind === 'barRise') {
    const f = cue.frequency ?? 540
    tone(f * 0.82, 'triangle', 0.052, 0.16, 0.012, f * 1.28)
    tone(f * 1.65, 'sine', 0.016, 0.11, 0.01, f * 1.9, 0.008)
    return
  }

  if (cue.kind === 'capsuleOpen') {
    const f = cue.frequency ?? 680
    tone(f * 0.88, 'sine', 0.038, 0.12, 0.01, f * 1.28)
    tone(f * 1.8, 'sine', 0.012, 0.085, 0.008, f * 2.05, 0.012)
    return
  }

  if (cue.kind === 'gradeReveal') {
    const f = cue.frequency ?? 660
    tone(f, 'triangle', 0.062, 0.22, 0.012, f * 1.04)
    tone(f * 1.25, 'sine', 0.038, 0.23, 0.014, undefined, 0.022)
    tone(f * 1.5, 'sine', 0.026, 0.22, 0.016, undefined, 0.045)
    return
  }

  if (cue.kind === 'scoreTick') {
    const f = 900 + k * 260
    tone(f, 'triangle', 0.043, 0.068, 0.004, 690)
    tone(f * 1.58, 'sine', 0.015, 0.048, 0.004, undefined, 0.002)
    return
  }

  if (cue.kind === 'scoreFinal') {
    const f = cue.frequency ?? 1120
    tone(f, 'sine', 0.072, 0.24, 0.01, f * 1.015)
    tone(f * 1.25, 'sine', 0.043, 0.25, 0.012, undefined, 0.028)
    tone(f * 1.5, 'triangle', 0.018, 0.20, 0.012, undefined, 0.055)
  }
}
