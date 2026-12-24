/**
 * Fotogramas del replay para el lienzo.
 *
 *  - Vista previa (`LiveReplayFrames`): el <video> se dibuja directamente en el lienzo, sin copias por
 *    fotograma (copiar cada fotograma hacía que el decodificador perdiera ~20 % de ellos = tirones).
 *    Solo se guarda una copia justo antes de un seek, para no enseñar negro mientras el vídeo busca,
 *    y se mezclan fotogramas únicamente cuando la proporción de FPS vídeo/pantalla no es entera.
 *  - Exportación (`ExactReplayFrames`): fotograma exacto por tiempo (con seek), con mezcla opcional.
 *  - Franjas sobrantes (vídeo no 16:9): negro puro, sin fondo desenfocado.
 */

import { parseMp4 } from './mp4Demux'

export interface ReplayFrame {
  /** Fotograma "anterior" (o el único). */
  a: CanvasImageSource
  /** Fotograma siguiente; solo si hay interpolación. */
  b?: CanvasImageSource | null
  /** Peso de `b` sobre `a` (0..1). */
  mix: number
  width: number
  height: number
  /** Cambia a ~12 Hz con el vídeo; sirve para no redibujar el fondo desenfocado en cada fotograma. */
  key: number
}

/** Opciones del replay elegidas por el usuario. `blend`: interpolar fotogramas. */
export const replayOptions = { blend: true }

type VideoWithFrameCallback = HTMLVideoElement & {
  requestVideoFrameCallback?: (cb: (now: number, meta: { mediaTime: number }) => void) => number
  cancelVideoFrameCallback?: (handle: number) => void
}

export function supportsVideoFrameCallback(video: HTMLVideoElement): boolean {
  return typeof (video as VideoWithFrameCallback).requestVideoFrameCallback === 'function'
}

function makeCanvas(w = 2, h = 2): HTMLCanvasElement {
  const c = document.createElement('canvas')
  c.width = w
  c.height = h
  return c
}

/** Copia el fotograma actual del vídeo a `target` (lo redimensiona si hace falta). */
function snapshot(video: HTMLVideoElement, target: HTMLCanvasElement): boolean {
  const vw = video.videoWidth
  const vh = video.videoHeight
  if (!vw || !vh || video.readyState < 2) return false
  if (target.width !== vw || target.height !== vh) {
    target.width = vw
    target.height = vh
  }
  const ctx = target.getContext('2d')
  if (!ctx) return false
  ctx.drawImage(video, 0, 0, vw, vh)
  return true
}

// ─── Vista previa ─────────────────────────────────────────────────────────────

/** El fondo desenfocado se redibuja como mucho 12 veces por segundo de vídeo: no hace falta más. */
const BACKDROP_RATE = 12

/** Holgura (s) al buscar un fotograma por tiempo: supera el redondeo a ms de los contenedores y es ínfima frente a un fotograma. */
const SEEK_ROUNDING_SLACK = 0.0015

/** Frecuencias de pantalla habituales (Hz). */
const STANDARD_REFRESH_HZ = [30, 48, 50, 60, 72, 75, 90, 100, 120, 144, 165, 240]
/** Tras cambiar de modo de mezcla no se vuelve a cambiar durante este tiempo (ms): evita oscilaciones. */
const BLEND_HOLD_MS = 3000

/**
 * Estima la frecuencia NOMINAL de la pantalla a partir de los intervalos entre fotogramas de rAF.
 *
 * La media de los intervalos no sirve: con la CPU saturada el rAF baja de 60 Hz, la proporción entre
 * FPS del vídeo y de la pantalla deja de ser entera y se activaba la mezcla de fotogramas, que añade
 * todavía más carga (medido: 30 fps con CPU ×4 → copias de lienzo y ~50 % de fotogramas descartados).
 * Aquí se usa un percentil bajo de los últimos intervalos, ajustado a una frecuencia estándar, y además
 * se informa de si el dispositivo va justo (`overloaded`) para no mezclar nunca en ese caso.
 */
export class RefreshEstimator {
  private readonly window = new Float32Array(120)
  private count = 0
  private cursor = 0
  private sinceRecompute = 0
  private nominalValue = 1 / 60
  private actualValue = 1 / 60

  push(dt: number): void {
    if (!(dt > 0.002 && dt < 0.1)) return
    this.actualValue = this.actualValue * 0.92 + dt * 0.08
    this.window[this.cursor] = dt
    this.cursor = (this.cursor + 1) % this.window.length
    this.count = Math.min(this.window.length, this.count + 1)
    if (++this.sinceRecompute < 20 || this.count < 40) return
    this.sinceRecompute = 0
    const sorted = Array.from(this.window.subarray(0, this.count)).sort((a, b) => a - b)
    const low = sorted[Math.floor(sorted.length * 0.3)]
    let best = this.nominalValue
    let bestError = Infinity
    for (const hz of STANDARD_REFRESH_HZ) {
      const error = Math.abs(Math.log(low * hz))
      if (error < bestError) {
        bestError = error
        best = 1 / hz
      }
    }
    this.nominalValue = best
  }

  /** Duración de un fotograma de pantalla (s) a la frecuencia nominal. */
  get nominal(): number {
    return this.nominalValue
  }

  /** El dispositivo no llega a la frecuencia nominal (la mitad de los fotogramas llegan >25 % tarde). */
  get overloaded(): boolean {
    return this.actualValue > this.nominalValue * 1.25
  }
}

/**
 * ¿Hace falta mezclar fotogramas? Siempre que el vídeo tenga menos FPS que la pantalla (o que la
 * exportación): 30 fps en 60 Hz, 24 en 60, 60 en 120… Discord y otros servicios recodifican los vídeos a
 * pocos FPS, y repetir el mismo fotograma se ve a saltos; mezclar con el siguiente reparte el movimiento.
 */
export function needsFrameBlend(videoInterval: number, outputInterval: number): boolean {
  if (!replayOptions.blend || videoInterval <= 0 || outputInterval <= 0) return false
  return videoInterval / outputInterval >= 1.2
}

/**
 * Fotogramas del replay para la vista previa.
 *
 * Regla de oro: **el vídeo se dibuja directamente en el lienzo**. El navegador ya elige él solo el
 * fotograma correcto para cada refresco de pantalla (con su propio algoritmo de cadencia). Copiar cada
 * fotograma a un lienzo intermedio (lo que se hacía antes) obliga al decodificador a esperar y
 * provocaba que cayera ~20 % de los fotogramas: eso eran los tirones.
 *
 * Tampoco se usa `requestVideoFrameCallback` salvo para mezclar fotogramas: solo registrar esa callback
 * (aunque no haga nada) ya cambia cómo el navegador presenta el vídeo y hacía perder fotogramas.
 * Los FPS del vídeo se miden con `getVideoPlaybackQuality()`, que es gratis.
 *
 * Solo se copia un fotograma cuando de verdad hace falta:
 *  - `hold()`: justo antes de un seek, para seguir mostrando el último fotograma bueno mientras el
 *    vídeo busca (así nunca se ve negro). Son unas pocas copias por reproducción.
 *  - mezcla de fotogramas, únicamente con proporciones de FPS no enteras (ver `needsFrameBlend`).
 */
export class LiveReplayFrames {
  private readonly video: VideoWithFrameCallback
  private active = false
  private capturing = false
  private handle = 0
  /** Intervalo medio entre fotogramas del vídeo (s). */
  private interval = 0
  private sampleWall = 0
  private sample: { frames: number; time: number } | null = null
  private lastMedia = -1
  private lastNow = 0
  private blendOn = false
  private blendHoldUntil = 0
  private readonly refresh = new RefreshEstimator()
  private slots: Array<{ canvas: HTMLCanvasElement; time: number }> | null = null
  /** Índices de `slots` de más antiguo a más reciente. */
  private order = [0, 1, 2]
  private fallback: HTMLCanvasElement | null = null
  private hasFallback = false
  private frame: ReplayFrame

  constructor(video: HTMLVideoElement) {
    this.video = video as VideoWithFrameCallback
    this.frame = { a: video, b: null, mix: 0, width: 2, height: 2, key: -1 }
  }

  start(): void {
    this.active = true
  }

  stop(): void {
    this.active = false
    this.stopCapture()
  }

  /** Captura de fotogramas con callback del vídeo: solo para mezclar fotogramas. */
  private startCapture(): void {
    if (this.capturing || !supportsVideoFrameCallback(this.video)) return
    this.capturing = true
    const onFrame = (now: number, meta: { mediaTime: number }) => {
      if (!this.capturing) return
      this.note(now, meta.mediaTime)
      this.handle = this.video.requestVideoFrameCallback!(onFrame)
    }
    this.handle = this.video.requestVideoFrameCallback!(onFrame)
  }

  private stopCapture(): void {
    this.capturing = false
    if (this.handle && this.video.cancelVideoFrameCallback) this.video.cancelVideoFrameCallback(this.handle)
    this.handle = 0
  }

  /** Mide los FPS del vídeo (2 veces por segundo) sin ninguna callback por fotograma. */
  private measure(nowMs: number): void {
    if (nowMs - this.sampleWall < 500) return
    this.sampleWall = nowMs
    const video = this.video
    if (video.paused || video.seeking || typeof video.getVideoPlaybackQuality !== 'function') {
      this.sample = null
      return
    }
    const frames = video.getVideoPlaybackQuality().totalVideoFrames
    const time = video.currentTime
    const prev = this.sample
    this.sample = { frames, time }
    if (!prev || time < prev.time + 0.3 || frames <= prev.frames) return
    const interval = (time - prev.time) / (frames - prev.frames)
    if (interval > 0.004 && interval < 0.2) this.interval = this.interval === 0 ? interval : this.interval * 0.7 + interval * 0.3
  }

  /** Olvida lo medido y lo copiado (tras un salto grande en el tiempo). */
  reset(): void {
    this.lastMedia = -1
    this.sample = null
    if (this.slots) for (const slot of this.slots) slot.time = -1
  }

  /** Alimenta la estimación de la frecuencia de pantalla con el tiempo entre dos fotogramas de rAF (s). */
  pushFrameTime(dt: number): void {
    this.refresh.push(dt)
  }

  /** Guarda el fotograma actual: se seguirá mostrando mientras el vídeo busca (seek). Llamar justo antes de un seek. */
  hold(): void {
    const video = this.video
    if (video.readyState < 2 || video.videoWidth <= 0 || video.seeking) return
    if (!this.fallback) this.fallback = makeCanvas()
    this.hasFallback = snapshot(video, this.fallback)
  }

  /** Solo cuenta (barato). Si la mezcla está activa, además copia el fotograma. */
  private note(now: number, mediaTime: number): void {
    if (this.lastMedia >= 0 && mediaTime < this.lastMedia - 0.0005) this.reset() // el vídeo ha saltado hacia atrás
    if (this.lastMedia >= 0 && mediaTime > this.lastMedia) {
      const delta = mediaTime - this.lastMedia
      // Ignora saltos (seeks) y se queda con el intervalo habitual.
      if (delta < 0.2) this.interval = this.interval === 0 ? delta : this.interval * 0.85 + delta * 0.15
    }
    this.lastMedia = mediaTime
    this.lastNow = now
    if (!this.blendOn || !this.slots) return
    const oldestIdx = this.order[0]
    const slot = this.slots[oldestIdx]
    if (!snapshot(this.video, slot.canvas)) return
    slot.time = mediaTime
    this.order = [this.order[1], this.order[2], oldestIdx]
  }

  hasFrames(): boolean {
    return this.video.readyState >= 2 || this.hasFallback
  }

  /** Duración estimada de un fotograma de pantalla (s). */
  get screenInterval(): number {
    return this.refresh.nominal
  }

  /** El dispositivo no da abasto: mejor no mezclar fotogramas. */
  get overloaded(): boolean {
    return this.refresh.overloaded
  }

  /** Duración medida de un fotograma del vídeo (0 si aún no se sabe). */
  get videoInterval(): number {
    return this.interval
  }

  /**
   * Fotograma a dibujar ahora. Es independiente del reloj de la línea de tiempo: usa el estado real
   * del vídeo y la frecuencia de pantalla estimada con `pushFrameTime`.
   */
  get(): ReplayFrame | null {
    const video = this.video
    const vw = video.videoWidth
    const vh = video.videoHeight

    if (this.active) this.measure(performance.now())
    const overloaded = this.refresh.overloaded
    const wanted = this.active && !overloaded && needsFrameBlend(this.interval, this.refresh.nominal)
    const nowMs = performance.now()
    // Histéresis: tras un cambio se mantiene el modo; solo la sobrecarga lo apaga de inmediato.
    if (wanted !== this.blendOn && (nowMs >= this.blendHoldUntil || (!wanted && (overloaded || !replayOptions.blend)))) {
      this.blendOn = wanted
      this.blendHoldUntil = nowMs + BLEND_HOLD_MS
      if (wanted) this.startCapture()
      else this.stopCapture()
      if (wanted && !this.slots) {
        this.slots = [
          { canvas: makeCanvas(), time: -1 },
          { canvas: makeCanvas(), time: -1 },
          { canvas: makeCanvas(), time: -1 },
        ]
      }
      if (this.slots) for (const slot of this.slots) slot.time = -1
    }

    if (this.blendOn && this.slots) {
      const [s0, s1, s2] = this.order.map((i) => this.slots![i])
      if (s2.time >= 0 && s1.time >= 0 && s2.time > s1.time) {
        // Instante estimado del vídeo ahora mismo (sin depender de ningún otro reloj).
        const playing = !video.paused && !video.seeking
        const est = this.lastMedia + (playing ? Math.min((performance.now() - this.lastNow) / 1000, this.interval * 1.5) : 0)
        // Se muestra con un fotograma de retraso para tener siempre uno antes y otro después.
        const t = est - (s2.time - s1.time)
        const [from, to] = t >= s1.time - 1e-4 || s0.time < 0 || s1.time <= s0.time ? [s1, s2] : [s0, s1]
        const mix = Math.min(1, Math.max(0, (t - from.time) / (to.time - from.time)))
        this.frame = {
          a: from.canvas,
          b: mix > 0.01 ? to.canvas : null,
          mix,
          width: s2.canvas.width,
          height: s2.canvas.height,
          key: Math.floor(from.time * BACKDROP_RATE),
        }
        return this.frame
      }
    }

    if (video.readyState >= 2 && !video.seeking && vw > 0 && vh > 0) {
      this.frame = { a: video, b: null, mix: 0, width: vw, height: vh, key: Math.floor(video.currentTime * BACKDROP_RATE) }
      return this.frame
    }
    if (this.hasFallback && this.fallback) {
      this.frame = { a: this.fallback, b: null, mix: 0, width: this.fallback.width, height: this.fallback.height, key: -2 }
      return this.frame
    }
    return null
  }
}

// ─── Exportación: fotograma exacto por tiempo (con seek) ──────────────────────

/** Espera a que el vídeo termine de buscar el instante pedido. */
function seekAndWait(video: HTMLVideoElement, time: number, timeoutMs = 5000): Promise<void> {
  return new Promise((resolve) => {
    if (video.readyState >= 2 && !video.seeking && Math.abs(video.currentTime - time) < 0.0005) {
      resolve()
      return
    }
    const done = () => {
      clearTimeout(timer)
      video.removeEventListener('seeked', done)
      resolve()
    }
    const timer = setTimeout(done, timeoutMs)
    video.addEventListener('seeked', done)
    video.currentTime = time
  })
}

/**
 * Mide el intervalo entre fotogramas del vídeo y el instante del primero.
 * Devuelve null si el navegador no lo permite (no habrá interpolación, solo fotograma exacto).
 */
export async function detectFrameGrid(
  video: HTMLVideoElement,
  sampleSeconds = 1.2,
): Promise<{ interval: number; offset: number } | null> {
  const v = video as VideoWithFrameCallback
  if (!supportsVideoFrameCallback(video)) return null
  const wasMuted = video.muted
  video.muted = true
  try {
    await seekAndWait(video, 0)
    const times: number[] = []
    await new Promise<void>((resolve) => {
      let handle = 0
      const timer = setTimeout(finish, (sampleSeconds + 2) * 1000)
      function finish() {
        clearTimeout(timer)
        if (handle && v.cancelVideoFrameCallback) v.cancelVideoFrameCallback(handle)
        video.pause()
        resolve()
      }
      const onFrame = (_now: number, meta: { mediaTime: number }) => {
        times.push(meta.mediaTime)
        if (meta.mediaTime - times[0] >= sampleSeconds || times.length > 400) finish()
        else handle = v.requestVideoFrameCallback!(onFrame)
      }
      handle = v.requestVideoFrameCallback!(onFrame)
      void video.play().catch(finish)
    })
    video.pause()
    if (times.length < 5) return null
    const deltas: number[] = []
    for (let i = 1; i < times.length; i++) {
      const d = times[i] - times[i - 1]
      if (d > 0.0005) deltas.push(d)
    }
    if (deltas.length < 4) return null
    deltas.sort((x, y) => x - y)
    const interval = deltas[Math.floor(deltas.length / 2)]
    // A median-only grid drifts on VFR recordings: 16/17 ms durations can
    // accumulate into visible timing error over a long replay. Use indexed
    // frame access only when both spread and mean-vs-median drift are negligible.
    const p10 = deltas[Math.floor(deltas.length * 0.1)]
    const p90 = deltas[Math.floor(deltas.length * 0.9)]
    const spread = p90 / Math.max(1e-6, p10)
    const mean = deltas.reduce((sum, delta) => sum + delta, 0) / deltas.length
    const meanDrift = Math.abs(mean - interval) / interval
    if (!Number.isFinite(interval) || interval <= 0 || spread > 1.025 || meanDrift > 0.003) return null
    return { interval, offset: times[0] }
  } finally {
    video.pause()
    video.muted = wasMuted
  }
}

/**
 * Entrega, para cada instante de salida, el fotograma exacto del vídeo y, si hay interpolación,
 * el siguiente. Reutiliza los fotogramas ya decodificados: cada fotograma del vídeo se busca una vez.
 */
export class ExactReplayFrames {
  private readonly video: HTMLVideoElement
  private readonly grid: { interval: number; offset: number } | null
  private readonly cache = new Map<number, HTMLCanvasElement>()
  private readonly pool: HTMLCanvasElement[] = []
  private frame: ReplayFrame
  readonly duration: number
  /** Instantes exactos de cada fotograma del vídeo (MP4 de FPS variable), de menor a mayor. */
  private readonly times: number[] | null
  /** Fotograma de origen que se mostró en la salida anterior (para detectar los que se repiten). */
  private lastIndex = -1

  constructor(video: HTMLVideoElement, duration: number, grid: { interval: number; offset: number } | null, times: number[] | null = null) {
    this.video = video
    this.duration = duration
    this.grid = grid
    this.times = times && times.length > 1 ? times : null
    this.frame = { a: makeCanvas(), b: null, mix: 0, width: 2, height: 2, key: -1 }
  }

  private async load(index: number): Promise<HTMLCanvasElement | null> {
    const hit = this.cache.get(index)
    if (hit) return hit
    const grid = this.grid
    const length = Number.isFinite(this.video.duration) && this.video.duration > 0 ? this.video.duration : this.duration
    // Se busca en mitad del tiempo de exposición del fotograma para no caer en el anterior por redondeo.
    const times = this.times
    const time = times && !grid
      ? Math.min(length - 0.001, Math.max(0, times[Math.min(index, times.length - 1)] + SEEK_ROUNDING_SLACK))
      : grid
        ? Math.min(length - 0.001, Math.max(0, grid.offset + (index + 0.3) * grid.interval))
        : Math.min(length - 0.001, Math.max(0, index))
    await seekAndWait(this.video, time)
    const canvas = this.pool.pop() ?? makeCanvas()
    if (!snapshot(this.video, canvas)) {
      this.pool.push(canvas)
      return null
    }
    this.cache.set(index, canvas)
    // Solo se necesitan unos pocos fotogramas vecinos.
    if (this.cache.size > 4) {
      const oldest = Math.min(...this.cache.keys())
      const old = this.cache.get(oldest)
      this.cache.delete(oldest)
      if (old) this.pool.push(old)
    }
    return canvas
  }

  /** Prepara el fotograma para `videoTime` (segundos desde el inicio del replay). */
  async prepare(videoTime: number, outputInterval: number): Promise<ReplayFrame | null> {
    const t = Math.min(Math.max(0, videoTime), Math.max(0, this.duration - 0.001))
    const grid = this.grid
    const times = this.times
    if (!grid && times) {
      // FPS variable con tiempos exactos: se muestra cada fotograma en su instante. Cuando a 60 FPS un mismo
      // fotograma tendría que repetirse (porque el original tardó 33 ms en el siguiente), la repetición se
      // sustituye por la mezcla temporal real con el siguiente fotograma, y el movimiento no se queda parado.
      let lo = 0
      let hi = times.length - 1
      const key = t + SEEK_ROUNDING_SLACK
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1
        if (times[mid] <= key) lo = mid
        else hi = mid - 1
      }
      const index = lo
      const a = await this.load(index)
      if (!a) return null
      const repeated = index === this.lastIndex
      this.lastIndex = index
      let b: HTMLCanvasElement | null = null
      let mix = 0
      if (replayOptions.blend && repeated && index + 1 < times.length) {
        const span = times[index + 1] - times[index]
        const m = span > 0 ? (t - times[index]) / span : 0
        if (m > 0.05 && m < 0.98) {
          b = await this.load(index + 1)
          if (b) mix = m
        }
      }
      this.frame = { a, b, mix, width: a.width, height: a.height, key: Math.floor(t * BACKDROP_RATE) }
      return this.frame
    }
    if (!grid) {
      // Sin rejilla conocida: fotograma exacto por seek, como antes.
      const length = Number.isFinite(this.video.duration) && this.video.duration > 0 ? this.video.duration : this.duration
      // Los contenedores (WebM/MKV…) guardan los tiempos en milisegundos redondeados: cuando el tiempo de
      // exportación coincide justo con un fotograma del vídeo (60→30 o 60→60 fps, lo habitual), un seek al
      // instante exacto caía a veces en el fotograma ANTERIOR (medido: 1 de cada 3 fotogramas exportados
      // desplazado = judder en el vídeo final). Una holgura de 1,5 ms cubre el redondeo sin deriva y sin
      // suposiciones sobre la rejilla (válido también para vídeos de FPS variable).
      await seekAndWait(this.video, Math.min(t + SEEK_ROUNDING_SLACK, length - 0.001))
      const canvas = this.pool[0] ?? (this.pool[0] = makeCanvas())
      if (!snapshot(this.video, canvas)) return null
      this.frame = { a: canvas, b: null, mix: 0, width: canvas.width, height: canvas.height, key: Math.floor(t * BACKDROP_RATE) }
      return this.frame
    }

    const position = (t - grid.offset) / grid.interval
    const index = Math.max(0, Math.floor(position + 1e-6))
    const phase = position - index
    const a = await this.load(index)
    if (!a) return null

    const blend = replayOptions.blend && grid.interval > outputInterval * 1.2 && phase > 0.02
    let b: HTMLCanvasElement | null = null
    if (blend && (index + 1) * grid.interval + grid.offset < this.duration) b = await this.load(index + 1)
    this.frame = { a, b, mix: b ? phase : 0, width: a.width, height: a.height, key: Math.floor(t * BACKDROP_RATE) }
    return this.frame
  }

  reset(): void {
    for (const canvas of this.cache.values()) this.pool.push(canvas)
    this.cache.clear()
    this.lastIndex = -1
  }
}

/**
 * Instante (s) del primer fotograma tal y como lo presenta el navegador, o `null` si no se puede saber.
 *
 * Los MP4 de FPS variable (Discord, grabaciones de pantalla…) suelen empezar con un retraso, una lista de
 * edición o B-frames, y cada reproductor lo normaliza a su manera. Comparar este valor con el primer
 * instante leído del archivo da el desfase real y permite alinear los tiempos del archivo con los del <video>.
 */
export async function measureFirstFrameTime(video: HTMLVideoElement, timeoutMs = 4000): Promise<number | null> {
  const v = video as VideoWithFrameCallback
  if (!supportsVideoFrameCallback(video)) return null
  const deadline = performance.now() + timeoutMs
  if (video.readyState < 2) {
    await new Promise<void>((resolve) => {
      const done = () => { clearTimeout(timer); video.removeEventListener('loadeddata', done); resolve() }
      const timer = setTimeout(done, timeoutMs)
      video.addEventListener('loadeddata', done)
    })
  }
  if (video.readyState < 2) return null
  const remaining = Math.max(500, deadline - performance.now())
  return new Promise<number | null>((resolve) => {
    let handle = 0
    const timer = setTimeout(() => {
      if (handle && v.cancelVideoFrameCallback) v.cancelVideoFrameCallback(handle)
      resolve(null)
    }, remaining)
    handle = v.requestVideoFrameCallback!((_now, meta) => {
      clearTimeout(timer)
      resolve(Number.isFinite(meta.mediaTime) ? meta.mediaTime : null)
    })
    // El seek obliga al navegador a presentar el primer fotograma, aunque ya estuviera en pantalla.
    video.currentTime = 0
  })
}

/** Desplaza los instantes leídos del archivo para que el primero coincida con `measured`. Sin cambios si es dudoso. */
export function alignFrameTimes(times: number[], measured: number | null): number[] {
  if (measured === null || times.length === 0) return times
  const shift = measured - times[0]
  if (Math.abs(shift) < 0.0005 || Math.abs(shift) > 2) return times
  return times.map((time) => time + shift)
}

/** Instantes de presentación de todos los fotogramas del vídeo, o `null` si no es un MP4 H.264 legible. */
export async function loadFrameTimes(url: string | undefined): Promise<number[] | null> {
  if (!url) return null
  try {
    const response = await fetch(url)
    const track = parseMp4(await response.arrayBuffer())
    if (!track) return null
    const times = track.samples.map((sample) => sample.pts).sort((x, y) => x - y)
    return times.filter((time, i) => i === 0 || time - times[i - 1] > 0.0005)
  } catch {
    return null
  }
}
