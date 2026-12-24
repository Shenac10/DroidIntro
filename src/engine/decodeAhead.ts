/**
 * Decodificación por adelantado del replay (WebCodecs).
 *
 * El <video> normal decodifica "justo a tiempo": si el decodificador tarda en un fotograma (típicamente un
 * fotograma clave), el reloj del vídeo se para o se repite un fotograma. Aquí el vídeo se decodifica con
 * unos 0,5 s de adelanto, cada fotograma se guarda como ImageBitmap y la app elige el que corresponde a SU
 * propio reloj. Así un retraso puntual del decodificador queda absorbido por la cola y no se ve.
 */

import { parseMp4, type Mp4Sample, type Mp4VideoTrack } from './mp4Demux'
import { replayOptions, type ReplayFrame } from './replayFrames'

/** Segundos de vídeo decodificados por delante del instante actual. */
const AHEAD = 0.5
/** Trabajos pendientes como máximo dentro del decodificador. */
const MAX_QUEUE = 6
/** Un fotograma con más retraso que esto (ms) cuenta como "sin dar abasto"; tantos seguidos y se abandona el modo. */
const STARVED_LATE_MS = 120
const STARVED_FRAMES = 45
/** Por encima de este tamaño el archivo no se carga en memoria (móviles justos). */
const MAX_FILE_BYTES = 160 * 1024 * 1024

export interface DecodeAheadStats {
  /** Fotogramas pedidos con éxito. */
  shown: number
  /** Veces que el fotograma disponible llevaba más de 1,6 intervalos de retraso (se repitió uno). */
  late: number
  /** Veces que no había ningún fotograma listo. */
  empty: number
  /** Mayor retraso (ms) del fotograma mostrado. */
  maxLateMs: number
  /** Reinicios de la decodificación (arranque y saltos). */
  restarts: number
  /** Fotogramas ya decodificados y esperando, ahora mismo. */
  buffered: number
}

interface Decoded {
  pts: number
  bitmap: ImageBitmap
}

export class DecodeAheadReplay {
  readonly width: number
  readonly height: number
  /** true si el decodificador falló: hay que volver al <video>. */
  failed = false
  /** Segundos de vídeo decodificados por delante (la exportación necesita muy poco). */
  ahead = AHEAD
  /** Exportación: no se abandona el modo por ir "con retraso" (se espera a cada fotograma). */
  exporting = false

  private readonly track: Mp4VideoTrack
  private readonly data: ArrayBuffer
  private readonly samples: Mp4Sample[]
  /** Índices (orden de decodificación) de los fotogramas clave. */
  private readonly keyIndices: number[]
  private readonly meanInterval: number
  private firstPts: number
  private decoder: VideoDecoder | null = null
  private generation = 0
  private feedIndex = 0
  private lastFedPts = -Infinity
  private runStart = 0
  private flushed = false
  private frames: Decoded[] = []
  private disposed = false
  /** Fotogramas seguidos con un retraso grande: si el decodificador no da abasto, se abandona este modo. */
  private starvedStreak = 0
  private counters = { shown: 0, late: 0, empty: 0, maxLateMs: 0, restarts: 0 }

  private constructor(track: Mp4VideoTrack, data: ArrayBuffer) {
    this.track = track
    this.data = data
    this.samples = track.samples
    this.width = track.width
    this.height = track.height
    this.keyIndices = []
    track.samples.forEach((s, i) => { if (s.key) this.keyIndices.push(i) })
    const pts = track.samples.map((s) => s.pts).sort((a, b) => a - b)
    this.firstPts = pts.length ? pts[0] : 0
    this.meanInterval = pts.length > 1 ? (pts[pts.length - 1] - pts[0]) / (pts.length - 1) : 1 / 30
  }

  /** `null` si el archivo no se puede decodificar así (otro formato, sin WebCodecs, demasiado grande…). */
  static async create(file: Blob): Promise<DecodeAheadReplay | null> {
    if (typeof VideoDecoder === 'undefined' || typeof EncodedVideoChunk === 'undefined' || typeof createImageBitmap !== 'function') return null
    if (file.size > MAX_FILE_BYTES) return null
    const data = await file.arrayBuffer()
    const track = parseMp4(data)
    if (!track) return null
    try {
      const support = await VideoDecoder.isConfigSupported({ codec: track.codec, description: track.description, optimizeForLatency: true })
      if (!support.supported) return null
    } catch {
      return null
    }
    return new DecodeAheadReplay(track, data)
  }

  get stats(): DecodeAheadStats {
    return { ...this.counters, buffered: this.frames.length }
  }

  /**
   * Alinea los tiempos del archivo con los del <video>: `measured` es el instante del primer fotograma según el
   * navegador. Hay que llamarlo antes de empezar a decodificar. Corrige los desfases (retraso inicial,
   * listas de edición, B-frames) de los vídeos de FPS variable.
   */
  alignFirstFrame(measured: number): void {
    const shift = measured - this.firstPts
    if (!Number.isFinite(shift) || Math.abs(shift) < 0.0005 || Math.abs(shift) > 2) return
    for (const sample of this.samples) sample.pts += shift
    this.firstPts += shift
  }

  /** Debe llamarse en cada fotograma de pantalla con el instante del replay (s). */
  update(time: number): void {
    if (this.failed || this.disposed) return
    // Antes del primer fotograma (pre-roll de la intro) se prepara el primero.
    const t = Math.max(time, this.firstPts)
    const hasRun = this.decoder && this.decoder.state === 'configured'
    if (!hasRun) this.startAt(t)
    else if (
      t < this.runStart - 0.05 ||
      // Se retrocedió por detrás de lo que queda en cola (bucle de la intro o salto atrás).
      (this.frames.length > 0 && t < this.frames[0].pts - 0.05) ||
      // Se saltó muy por delante de lo decodificado.
      (this.feedIndex < this.samples.length && t > this.lastFedPts + 1)
    ) this.startAt(t)
    this.trim(t)
    this.pump(t)
  }

  /** Fotograma que corresponde al instante `t`: el último con presentación ≤ t. `null` si aún no hay ninguno. */
  frameAt(time: number): ImageBitmap | null {
    const t = Math.max(time, this.firstPts)
    let best: Decoded | null = null
    for (const f of this.frames) {
      if (f.pts <= t + 0.0005) best = f
      else break
    }
    if (!best) { this.counters.empty++; return null }
    this.counters.shown++
    const lateMs = (t - best.pts) * 1000
    const ended = t >= this.samples[this.samples.length - 1].pts
    if (!ended && lateMs > STARVED_LATE_MS) {
      // Con un dispositivo que no puede decodificar a tiempo, el <video> normal degrada mejor: se vuelve a él.
      if (!this.exporting && ++this.starvedStreak >= STARVED_FRAMES) this.failed = true
    } else if (lateMs < STARVED_LATE_MS / 2) this.starvedStreak = 0
    // Se ignora el final del vídeo (no hay más fotogramas que mostrar).
    if (lateMs > this.meanInterval * 1600 && t < this.samples[this.samples.length - 1].pts) {
      this.counters.late++
      if (lateMs > this.counters.maxLateMs) this.counters.maxLateMs = lateMs
    }
    return best.bitmap
  }

  /**
   * Como `frameAt`, pero si el vídeo tiene menos FPS que la pantalla devuelve también el fotograma
   * siguiente y su peso (interpolación). `screenInterval`: duración de un fotograma de pantalla (s).
   * Los fotogramas ya están decodificados por adelantado, así que mezclar no cuesta decodificación extra.
   */
  framePairAt(time: number, screenInterval: number, blend = true): { a: ImageBitmap; b: ImageBitmap | null; mix: number } | null {
    const a = this.frameAt(time)
    if (!a) return null
    if (!blend || !replayOptions.blend) return { a, b: null, mix: 0 }
    const t = Math.max(time, this.firstPts)
    let prev: Decoded | null = null
    let next: Decoded | null = null
    for (const f of this.frames) {
      if (f.pts <= t + 0.0005) prev = f
      else { next = f; break }
    }
    if (!prev || !next || prev.bitmap !== a) return { a, b: null, mix: 0 }
    const span = next.pts - prev.pts
    if (span < screenInterval * 1.2 || span > 0.25) return { a, b: null, mix: 0 }
    const mix = (t - prev.pts) / span
    if (mix < 0.02) return { a, b: null, mix: 0 }
    return { a, b: next.bitmap, mix: Math.min(1, mix) }
  }

  /**
   * Exportación: espera a que el fotograma de `time` (y el siguiente, para mezclar) estén decodificados y los
   * devuelve. Sin seeks del <video>: el decodificador recibe los fotogramas por su tiempo exacto, así que no
   * hay fotogramas repetidos ni saltos dobles por culpa de un seek que cae en el fotograma anterior.
   * `null` si el decodificador falló (hay que volver al método con <video>).
   */
  async frameForExport(time: number, outputInterval: number, blend: boolean): Promise<ReplayFrame | null> {
    this.exporting = true
    this.ahead = 0.15
    const lastPts = this.samples.reduce((m, s) => (s.pts > m ? s.pts : m), this.firstPts)
    const startedAt = performance.now()
    for (;;) {
      this.update(time)
      if (this.failed) return null
      const newest = this.frames.length ? this.frames[this.frames.length - 1].pts : -Infinity
      // Listo cuando ya hay un fotograma posterior (para mezclar) o no queda más vídeo.
      if (newest > time + 0.0005 || (newest >= lastPts - 1e-6) || (this.feedIndex >= this.samples.length && time >= lastPts)) break
      const waited = performance.now() - startedAt
      // Un decodificador con reordenación (B-frames) no suelta fotogramas hasta recibir varios más: se le da más adelanto.
      if (waited > 20) this.ahead = Math.min(1.5, Math.max(this.ahead, 0.15 + Math.floor(waited / 20) * 0.1))
      if (waited > 4000) {
        // No avanza: se abandona este modo y la exportación sigue con el método por <video>.
        this.failed = true
        return null
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 1))
    }
    const pair = this.framePairAt(time, outputInterval, blend)
    if (!pair) return null
    return { a: pair.a, b: pair.b, mix: pair.mix, width: this.width, height: this.height, key: Math.floor(time * 12) }
  }

  dispose(): void {
    this.disposed = true
    this.generation++
    try { if (this.decoder && this.decoder.state !== 'closed') this.decoder.close() } catch { /* ya cerrado */ }
    this.decoder = null
    for (const f of this.frames) f.bitmap.close()
    this.frames = []
  }

  private startAt(t: number): void {
    this.counters.restarts++
    this.generation++
    for (const f of this.frames) f.bitmap.close()
    this.frames = []
    try {
      if (this.decoder && this.decoder.state !== 'closed') this.decoder.close()
    } catch { /* ya cerrado */ }
    const generation = this.generation
    const decoder = new VideoDecoder({
      output: (frame) => this.onOutput(frame, generation),
      error: () => { if (generation === this.generation) this.failed = true },
    })
    try {
      decoder.configure({ codec: this.track.codec, description: this.track.description, optimizeForLatency: true })
    } catch {
      this.failed = true
      return
    }
    this.decoder = decoder
    // Último fotograma clave cuya presentación es ≤ t (o el primero).
    let start = this.keyIndices[0]
    for (const k of this.keyIndices) {
      if (this.samples[k].pts <= t + 0.0005) start = k
      else break
    }
    this.feedIndex = start
    this.runStart = this.samples[start].pts
    this.lastFedPts = -Infinity
    this.flushed = false
  }

  private pump(t: number): void {
    const decoder = this.decoder
    if (!decoder || decoder.state !== 'configured') return
    try {
      while (this.feedIndex < this.samples.length && decoder.decodeQueueSize < MAX_QUEUE && this.lastFedPts < t + this.ahead) {
        const s = this.samples[this.feedIndex++]
        decoder.decode(new EncodedVideoChunk({
          type: s.key ? 'key' : 'delta',
          timestamp: Math.round(s.pts * 1e6),
          data: new Uint8Array(this.data, s.offset, s.size),
        }))
        if (s.pts > this.lastFedPts) this.lastFedPts = s.pts
      }
      if (this.feedIndex >= this.samples.length && !this.flushed) {
        // Sin esto, un decodificador con reordenación se queda con los últimos fotogramas.
        this.flushed = true
        decoder.flush().catch(() => undefined)
      }
    } catch {
      this.failed = true
    }
  }

  private onOutput(frame: VideoFrame, generation: number): void {
    const pts = frame.timestamp / 1e6
    createImageBitmap(frame).then(
      (bitmap) => {
        frame.close()
        if (generation !== this.generation || this.disposed) { bitmap.close(); return }
        // Inserción ordenada por presentación (los fotogramas llegan casi siempre en orden).
        let i = this.frames.length
        while (i > 0 && this.frames[i - 1].pts > pts) i--
        this.frames.splice(i, 0, { pts, bitmap })
      },
      () => { frame.close() },
    )
  }

  /** Libera lo que ya quedó por detrás del fotograma actual (se conserva el último ≤ t). */
  private trim(t: number): void {
    let keep = -1
    for (let i = 0; i < this.frames.length; i++) {
      if (this.frames[i].pts <= t + 0.0005) keep = i
      else break
    }
    if (keep > 0) {
      for (const f of this.frames.splice(0, keep)) f.bitmap.close()
    }
  }
}
