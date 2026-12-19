/**
 * Fotogramas del replay para el lienzo.
 *
 * Problemas que resuelve:
 *  - Tirones: antes el lienzo dibujaba el <video> directamente. Durante un seek el vídeo no tiene
 *    imagen y el lienzo se quedaba en negro un instante. Aquí cada fotograma se copia a un lienzo
 *    propio y, si el vídeo no tiene imagen, se sigue mostrando el último fotograma bueno.
 *  - Interpolación de fotogramas: si el vídeo tiene menos FPS que el destino (p. ej. 30 fps en un
 *    vídeo de 60), se mezclan los dos fotogramas vecinos según el instante exacto.
 *  - Fondo con blur real: copia diminuta del vídeo, desenfocada de verdad y ampliada.
 */

export interface ReplayFrame {
  /** Fotograma "anterior" (o el único). */
  a: CanvasImageSource
  /** Fotograma siguiente; solo si hay interpolación. */
  b?: CanvasImageSource | null
  /** Peso de `b` sobre `a` (0..1). */
  mix: number
  width: number
  height: number
  /** Identifica el contenido de `a` (cambia cuando cambia el fotograma); sirve de caché. */
  key: number
}

/** Si es false, no se interpolan fotogramas (se muestra el más cercano). */
export const REPLAY_FRAME_BLEND = true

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

// ─── Vista previa: fotogramas que llegan con requestVideoFrameCallback ────────

/**
 * Guarda los dos últimos fotogramas presentados por el vídeo. Se muestra el instante pedido con un
 * fotograma de retraso, así siempre hay un fotograma antes y otro después para interpolar.
 */
export class LiveReplayFrames {
  private readonly video: VideoWithFrameCallback
  private slots: Array<{ canvas: HTMLCanvasElement; time: number }> = [
    { canvas: makeCanvas(), time: -1 },
    { canvas: makeCanvas(), time: -1 },
    { canvas: makeCanvas(), time: -1 },
  ]
  /** Índices de `slots` de más antiguo a más reciente. */
  private order = [0, 1, 2]
  private handle = 0
  private running = false
  private interval = 0
  private frame: ReplayFrame

  constructor(video: HTMLVideoElement) {
    this.video = video as VideoWithFrameCallback
    this.frame = { a: this.slots[0].canvas, b: null, mix: 0, width: 2, height: 2, key: -1 }
  }

  start(): void {
    if (this.running || !supportsVideoFrameCallback(this.video)) return
    this.running = true
    const onFrame = (_now: number, meta: { mediaTime: number }) => {
      if (!this.running) return
      this.push(meta.mediaTime)
      this.handle = this.video.requestVideoFrameCallback!(onFrame)
    }
    this.handle = this.video.requestVideoFrameCallback!(onFrame)
  }

  stop(): void {
    this.running = false
    if (this.handle && this.video.cancelVideoFrameCallback) this.video.cancelVideoFrameCallback(this.handle)
    this.handle = 0
  }

  /** Olvida lo guardado (tras un salto grande en el tiempo). */
  reset(): void {
    for (const slot of this.slots) slot.time = -1
    this.interval = 0
  }

  private push(mediaTime: number): void {
    const newest = this.slots[this.order[2]]
    if (newest.time >= 0 && mediaTime < newest.time - 0.0005) this.reset() // el vídeo ha saltado hacia atrás
    const oldestIdx = this.order[0]
    const slot = this.slots[oldestIdx]
    if (!snapshot(this.video, slot.canvas)) return
    const prevNewest = this.slots[this.order[2]]
    if (prevNewest.time >= 0 && mediaTime > prevNewest.time) {
      const delta = mediaTime - prevNewest.time
      // Mediana móvil sencilla: ignora saltos (seeks) y se queda con el intervalo habitual.
      if (delta < 0.2) this.interval = this.interval === 0 ? delta : this.interval * 0.8 + delta * 0.2
    }
    slot.time = mediaTime
    this.order = [this.order[1], this.order[2], oldestIdx]
  }

  hasFrames(): boolean {
    return this.slots[this.order[2]].time >= 0
  }

  /**
   * Fotograma a dibujar para el instante `videoTime` del vídeo.
   * `outputInterval` es la duración de un fotograma de salida (1/fps de pantalla).
   */
  get(videoTime: number, outputInterval: number): ReplayFrame | null {
    const [s0, s1, s2] = this.order.map((i) => this.slots[i])
    if (s2.time < 0) return null
    const width = s2.canvas.width
    const height = s2.canvas.height

    const canBlend =
      REPLAY_FRAME_BLEND &&
      this.interval > 0 &&
      this.interval > outputInterval * 1.2 && // vídeo más lento que la pantalla
      s1.time >= 0 &&
      s2.time > s1.time

    if (!canBlend) {
      this.frame = { a: s2.canvas, b: null, mix: 0, width, height, key: s2.time }
      return this.frame
    }

    // Mostramos el instante pedido con un fotograma de retraso para tener ambos lados.
    // El tiempo se recorta dentro de la pareja, así un pequeño retraso o adelanto del reloj no
    // produce un salto de fotograma.
    const step = s2.time - s1.time
    const t = videoTime - step
    const [from, to] = t >= s1.time - 1e-4 || s0.time < 0 || s1.time <= s0.time ? [s1, s2] : [s0, s1]
    const mix = Math.min(1, Math.max(0, (t - from.time) / (to.time - from.time)))
    this.frame = { a: from.canvas, b: mix > 0.01 ? to.canvas : null, mix, width, height, key: from.time }
    return this.frame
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

  constructor(video: HTMLVideoElement, duration: number, grid: { interval: number; offset: number } | null) {
    this.video = video
    this.duration = duration
    this.grid = grid
    this.frame = { a: makeCanvas(), b: null, mix: 0, width: 2, height: 2, key: -1 }
  }

  private async load(index: number): Promise<HTMLCanvasElement | null> {
    const hit = this.cache.get(index)
    if (hit) return hit
    const grid = this.grid
    const length = Number.isFinite(this.video.duration) && this.video.duration > 0 ? this.video.duration : this.duration
    // Se busca en mitad del tiempo de exposición del fotograma para no caer en el anterior por redondeo.
    const time = grid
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
    if (!grid) {
      // Sin rejilla conocida: fotograma exacto por seek, como antes.
      const length = Number.isFinite(this.video.duration) && this.video.duration > 0 ? this.video.duration : this.duration
      await seekAndWait(this.video, Math.min(t, length - 0.001))
      const canvas = this.pool[0] ?? (this.pool[0] = makeCanvas())
      if (!snapshot(this.video, canvas)) return null
      this.frame = { a: canvas, b: null, mix: 0, width: canvas.width, height: canvas.height, key: t }
      return this.frame
    }

    const position = (t - grid.offset) / grid.interval
    const index = Math.max(0, Math.floor(position + 1e-6))
    const phase = position - index
    const a = await this.load(index)
    if (!a) return null

    const blend = REPLAY_FRAME_BLEND && grid.interval > outputInterval * 1.2 && phase > 0.02
    let b: HTMLCanvasElement | null = null
    if (blend && (index + 1) * grid.interval + grid.offset < this.duration) b = await this.load(index + 1)
    this.frame = { a, b, mix: b ? phase : 0, width: a.width, height: a.height, key: index }
    return this.frame
  }

  reset(): void {
    for (const canvas of this.cache.values()) this.pool.push(canvas)
    this.cache.clear()
  }
}

// ─── Fondo desenfocado de verdad ──────────────────────────────────────────────

const BLUR_W = 192
const BLUR_H = 108

/**
 * Copia pequeña del fotograma, desenfocada de verdad y lista para ampliarse sobre todo el lienzo.
 * Trabaja en 192×108, así que cuesta muy poco por fotograma.
 */
export class BlurredBackdrop {
  private readonly small = makeCanvas(BLUR_W, BLUR_H)
  private readonly blurred = makeCanvas(BLUR_W, BLUR_H)
  private readonly canFilter: boolean
  private lastKey: unknown = null

  constructor() {
    const probe = this.blurred.getContext('2d')
    this.canFilter = !!probe && 'filter' in probe
  }

  get canvas(): HTMLCanvasElement {
    return this.blurred
  }

  /** Redibuja solo si el fotograma ha cambiado (`key` identifica el fotograma). */
  update(source: CanvasImageSource, sw: number, sh: number, key: unknown): void {
    if (key === this.lastKey) return
    this.lastKey = key
    const sctx = this.small.getContext('2d')
    const bctx = this.blurred.getContext('2d')
    if (!sctx || !bctx || !sw || !sh) return

    // 1) cover en tamaño diminuto, ya ampliado un poco para que el desenfoque no deje bordes.
    const scale = Math.max(BLUR_W / sw, BLUR_H / sh) * 1.12
    const dw = sw * scale
    const dh = sh * scale
    sctx.imageSmoothingEnabled = true
    sctx.imageSmoothingQuality = 'high'
    sctx.drawImage(source, (BLUR_W - dw) * 0.5, (BLUR_H - dh) * 0.5, dw, dh)

    // 2) desenfoque gaussiano real sobre el lienzo pequeño (con margen para los bordes).
    const radius = 7
    const pad = radius * 3
    bctx.save()
    bctx.clearRect(0, 0, BLUR_W, BLUR_H)
    if (this.canFilter) {
      bctx.filter = `blur(${radius}px)`
      bctx.drawImage(this.small, -pad, -pad, BLUR_W + pad * 2, BLUR_H + pad * 2)
    } else {
      // Navegadores sin ctx.filter: reducir varias veces a la mitad y volver a ampliar da un
      // desenfoque suave (no es gaussiano exacto, pero no deja ver una segunda copia).
      let w = BLUR_W
      let h = BLUR_H
      let from: CanvasImageSource = this.small
      const step = makeCanvas(1, 1)
      for (let i = 0; i < 3; i++) {
        w = Math.max(8, Math.round(w / 2))
        h = Math.max(5, Math.round(h / 2))
        step.width = w
        step.height = h
        const c = step.getContext('2d')
        if (!c) break
        c.imageSmoothingEnabled = true
        c.drawImage(from, 0, 0, w, h)
        from = step
      }
      bctx.imageSmoothingEnabled = true
      bctx.imageSmoothingQuality = 'high'
      bctx.drawImage(from, -pad, -pad, BLUR_W + pad * 2, BLUR_H + pad * 2)
    }
    bctx.restore()
  }
}
