/**
 * Lector mínimo de MP4/MOV (H.264) para la decodificación por adelantado del replay.
 * Solo lee la pista de vídeo: tablas de muestras (stts, ctts, stsc, stsz, stco/co64, stss) y la
 * lista de edición (elst), para que los tiempos coincidan con los que muestra el reproductor.
 */

export interface Mp4Sample {
  offset: number
  size: number
  /** Instante de presentación en segundos (ya con la lista de edición aplicada). */
  pts: number
  key: boolean
}

export interface Mp4VideoTrack {
  /** Cadena de códec para WebCodecs, p. ej. `avc1.42c01f`. */
  codec: string
  /** Registro `avcC` (SPS/PPS), necesario para que el decodificador entienda las muestras. */
  description: Uint8Array
  width: number
  height: number
  /** Muestras en orden de decodificación. */
  samples: Mp4Sample[]
}

interface Box {
  type: string
  /** Primer byte del contenido. */
  body: number
  end: number
}

function fourcc(view: DataView, at: number): string {
  return String.fromCharCode(view.getUint8(at), view.getUint8(at + 1), view.getUint8(at + 2), view.getUint8(at + 3))
}

function* boxesIn(view: DataView, start: number, end: number): Generator<Box> {
  let p = start
  while (p + 8 <= end) {
    let size = view.getUint32(p)
    const type = fourcc(view, p + 4)
    let body = p + 8
    if (size === 1) {
      if (p + 16 > end) return
      size = Number(view.getBigUint64(p + 8))
      body = p + 16
    } else if (size === 0) {
      size = end - p
    }
    if (size < body - p || p + size > end) return
    yield { type, body, end: p + size }
    p += size
  }
}

function child(view: DataView, parent: Box, type: string, from = parent.body): Box | null {
  for (const box of boxesIn(view, from, parent.end)) if (box.type === type) return box
  return null
}

/** Devuelve la pista de vídeo H.264 del archivo, o `null` si no es un MP4 compatible. */
export function parseMp4(buffer: ArrayBuffer): Mp4VideoTrack | null {
  try {
    return parse(buffer)
  } catch {
    return null
  }
}

function parse(buffer: ArrayBuffer): Mp4VideoTrack | null {
  const view = new DataView(buffer)
  let moov: Box | null = null
  for (const box of boxesIn(view, 0, buffer.byteLength)) if (box.type === 'moov') moov = box
  if (!moov) return null

  const mvhd = child(view, moov, 'mvhd')
  if (!mvhd) return null
  const movieScale = view.getUint32(mvhd.body + (view.getUint8(mvhd.body) === 1 ? 20 : 12))

  for (const trak of boxesIn(view, moov.body, moov.end)) {
    if (trak.type !== 'trak') continue
    const mdia = child(view, trak, 'mdia')
    const hdlr = mdia && child(view, mdia, 'hdlr')
    if (!mdia || !hdlr || fourcc(view, hdlr.body + 8) !== 'vide') continue
    const mdhd = child(view, mdia, 'mdhd')
    const minf = child(view, mdia, 'minf')
    const stbl = minf && child(view, minf, 'stbl')
    if (!mdhd || !stbl) return null
    const scale = view.getUint32(mdhd.body + (view.getUint8(mdhd.body) === 1 ? 20 : 12))
    if (!scale) return null

    // Descripción del códec.
    const stsd = child(view, stbl, 'stsd')
    if (!stsd) return null
    const entry = stsd.body + 8
    const entryType = fourcc(view, entry + 4)
    if (entryType !== 'avc1' && entryType !== 'avc3') return null
    const width = view.getUint16(entry + 8 + 24)
    const height = view.getUint16(entry + 8 + 26)
    const entryBox: Box = { type: entryType, body: entry + 8 + 78, end: entry + view.getUint32(entry) }
    const avcC = child(view, entryBox, 'avcC')
    if (!avcC || avcC.end - avcC.body < 4) return null
    const description = new Uint8Array(buffer.slice(avcC.body, avcC.end))
    const hex = (n: number) => n.toString(16).padStart(2, '0')
    const codec = `avc1.${hex(description[1])}${hex(description[2])}${hex(description[3])}`

    // Tiempos de decodificación.
    const stts = child(view, stbl, 'stts')
    const stsz = child(view, stbl, 'stsz')
    const stsc = child(view, stbl, 'stsc')
    const stco = child(view, stbl, 'stco')
    const co64 = child(view, stbl, 'co64')
    if (!stts || !stsz || !stsc || (!stco && !co64)) return null

    const fixedSize = view.getUint32(stsz.body + 4)
    const count = view.getUint32(stsz.body + 8)
    const sizes = new Uint32Array(count)
    for (let i = 0; i < count; i++) sizes[i] = fixedSize || view.getUint32(stsz.body + 12 + i * 4)

    const dts = new Float64Array(count)
    {
      let n = 0
      let t = 0
      const entries = view.getUint32(stts.body + 4)
      for (let e = 0; e < entries && n < count; e++) {
        const run = view.getUint32(stts.body + 8 + e * 8)
        const delta = view.getUint32(stts.body + 12 + e * 8)
        for (let k = 0; k < run && n < count; k++) { dts[n++] = t; t += delta }
      }
    }

    const ctts = child(view, stbl, 'ctts')
    const cto = new Float64Array(count)
    if (ctts) {
      const signed = view.getUint8(ctts.body) >= 1
      const entries = view.getUint32(ctts.body + 4)
      let n = 0
      for (let e = 0; e < entries && n < count; e++) {
        const run = view.getUint32(ctts.body + 8 + e * 8)
        const off = signed ? view.getInt32(ctts.body + 12 + e * 8) : view.getUint32(ctts.body + 12 + e * 8)
        for (let k = 0; k < run && n < count; k++) cto[n++] = off
      }
    }

    // Lista de edición: desplazamiento entre el tiempo del medio y el de presentación.
    let editStart = 0
    let emptyDelay = 0
    const elst = (() => { const edts = child(view, trak, 'edts'); return edts && child(view, edts, 'elst') })()
    if (elst) {
      const v1 = view.getUint8(elst.body) === 1
      const entries = view.getUint32(elst.body + 4)
      for (let e = 0; e < entries; e++) {
        const at = elst.body + 8 + e * (v1 ? 20 : 12)
        const segment = v1 ? Number(view.getBigUint64(at)) : view.getUint32(at)
        const mediaTime = v1 ? Number(view.getBigInt64(at + 8)) : view.getInt32(at + 4)
        if (mediaTime < 0) emptyDelay += movieScale ? segment / movieScale : 0
        else { editStart = mediaTime; break }
      }
    }

    // Posiciones de las muestras: trozos (stsc) + desplazamientos de trozo (stco/co64).
    const chunkCount = stco ? view.getUint32(stco.body + 4) : view.getUint32(co64!.body + 4)
    const chunkOffset = (i: number) => (stco
      ? view.getUint32(stco.body + 8 + i * 4)
      : Number(view.getBigUint64(co64!.body + 8 + i * 8)))
    const scEntries = view.getUint32(stsc.body + 4)
    const offsets = new Float64Array(count)
    {
      let n = 0
      for (let e = 0; e < scEntries; e++) {
        const first = view.getUint32(stsc.body + 8 + e * 12) - 1
        const perChunk = view.getUint32(stsc.body + 12 + e * 12)
        const last = e + 1 < scEntries ? view.getUint32(stsc.body + 8 + (e + 1) * 12) - 1 : chunkCount
        for (let c = first; c < last && c < chunkCount; c++) {
          let pos = chunkOffset(c)
          for (let k = 0; k < perChunk && n < count; k++) { offsets[n] = pos; pos += sizes[n]; n++ }
        }
      }
      if (n !== count) return null
    }

    // Fotogramas clave (si no hay `stss`, todos lo son).
    const stss = child(view, stbl, 'stss')
    const keys = new Uint8Array(count)
    if (stss) {
      const entries = view.getUint32(stss.body + 4)
      for (let e = 0; e < entries; e++) {
        const idx = view.getUint32(stss.body + 8 + e * 4) - 1
        if (idx >= 0 && idx < count) keys[idx] = 1
      }
    } else keys.fill(1)

    const samples: Mp4Sample[] = new Array(count)
    for (let i = 0; i < count; i++) {
      samples[i] = {
        offset: offsets[i],
        size: sizes[i],
        pts: (dts[i] + cto[i] - editStart) / scale + emptyDelay,
        key: keys[i] === 1,
      }
    }
    if (!samples.length || !samples[0].key) return null
    return { codec, description, width, height, samples }
  }
  return null
}
