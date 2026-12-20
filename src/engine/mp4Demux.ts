/**
 * Lector mínimo de MP4/MOV para la decodificación por adelantado del replay.
 * Solo lee la pista de vídeo: tablas de muestras (stts, ctts, stsc, stsz, stco/co64, stss) y la
 * lista de edición (elst), para que los tiempos coincidan con los que muestra el reproductor.
 *
 * Códecs: H.264 (avc1/avc3), HEVC (hvc1/hev1), AV1 (av01) y VP9 (vp09).
 * Contenedor: MP4 normal y MP4 fragmentado (moof/traf/trun), que es lo que suelen entregar los
 * servicios que recodifican (Discord, redes sociales…). Admite FPS variable, B-frames y `moov` al final.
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
  /** Registro `avcC`/`hvcC` (parámetros del códec), necesario para H.264/HEVC. Vacío en AV1 y VP9. */
  description?: Uint8Array
  width: number
  height: number
  /** Muestras en orden de decodificación. */
  samples: Mp4Sample[]
}

interface Box {
  type: string
  /** Primer byte de la caja (cabecera incluida). */
  start: number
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
    yield { type, start: p, body, end: p + size }
    p += size
  }
}

function child(view: DataView, parent: Box, type: string, from = parent.body): Box | null {
  for (const box of boxesIn(view, from, parent.end)) if (box.type === type) return box
  return null
}

/** Códec (cadena de WebCodecs) y descripción a partir de la entrada de muestra de `stsd`. */
function codecInfo(view: DataView, buffer: ArrayBuffer, entry: Box, type: string): { codec: string; description?: Uint8Array } | null {
  const hex = (n: number) => n.toString(16).padStart(2, '0')
  if (type === 'avc1' || type === 'avc3') {
    const avcC = child(view, entry, 'avcC')
    if (!avcC || avcC.end - avcC.body < 4) return null
    const description = new Uint8Array(buffer.slice(avcC.body, avcC.end))
    return { codec: `avc1.${hex(description[1])}${hex(description[2])}${hex(description[3])}`, description }
  }
  if (type === 'hvc1' || type === 'hev1') {
    const hvcC = child(view, entry, 'hvcC')
    if (!hvcC || hvcC.end - hvcC.body < 13) return null
    const description = new Uint8Array(buffer.slice(hvcC.body, hvcC.end))
    const space = description[1] >> 6
    const tier = (description[1] >> 5) & 1
    const profile = description[1] & 31
    let compat = ((description[2] << 24) | (description[3] << 16) | (description[4] << 8) | description[5]) >>> 0
    let reversed = 0
    for (let i = 0; i < 32; i++) { reversed = ((reversed << 1) | (compat & 1)) >>> 0; compat >>>= 1 }
    const constraints = Array.from(description.subarray(6, 12))
    while (constraints.length && constraints[constraints.length - 1] === 0) constraints.pop()
    const codec = `${type}.${['', 'A', 'B', 'C'][space]}${profile}.${reversed.toString(16).toUpperCase()}.${tier ? 'H' : 'L'}${description[12]}` +
      constraints.map((c) => `.${c.toString(16).toUpperCase()}`).join('')
    return { codec, description }
  }
  if (type === 'av01') {
    const av1C = child(view, entry, 'av1C')
    if (!av1C || av1C.end - av1C.body < 4) return null
    const b1 = view.getUint8(av1C.body + 1)
    const b2 = view.getUint8(av1C.body + 2)
    const profile = b1 >> 5
    const level = b1 & 31
    const tier = (b2 >> 7) & 1
    const depth = (b2 >> 6) & 1 ? ((b2 >> 5) & 1 ? 12 : 10) : 8
    return { codec: `av01.${profile}.${String(level).padStart(2, '0')}${tier ? 'H' : 'M'}.${String(depth).padStart(2, '0')}` }
  }
  if (type === 'vp09') {
    const vpcC = child(view, entry, 'vpcC')
    if (!vpcC || vpcC.end - vpcC.body < 8) return null
    const profile = view.getUint8(vpcC.body + 4)
    const level = view.getUint8(vpcC.body + 5)
    const depth = view.getUint8(vpcC.body + 6) >> 4
    const two = (n: number) => String(n).padStart(2, '0')
    return { codec: `vp09.${two(profile)}.${two(level)}.${two(depth)}` }
  }
  return null
}

/** Muestras de un MP4 fragmentado (cajas `moof` de nivel superior), en orden de decodificación. */
function readFragments(
  view: DataView,
  buffer: ArrayBuffer,
  moov: Box,
  trackId: number,
  scale: number,
  editStart: number,
  emptyDelay: number,
): Mp4Sample[] | null {
  let defaultDuration = 0
  let defaultSize = 0
  let defaultFlags = 0
  const mvex = child(view, moov, 'mvex')
  if (mvex) {
    for (const box of boxesIn(view, mvex.body, mvex.end)) {
      if (box.type === 'trex' && view.getUint32(box.body + 4) === trackId) {
        defaultDuration = view.getUint32(box.body + 12)
        defaultSize = view.getUint32(box.body + 16)
        defaultFlags = view.getUint32(box.body + 20)
      }
    }
  }
  const samples: Mp4Sample[] = []
  let dts = 0
  for (const moof of boxesIn(view, 0, buffer.byteLength)) {
    if (moof.type !== 'moof') continue
    for (const traf of boxesIn(view, moof.body, moof.end)) {
      if (traf.type !== 'traf') continue
      const tfhd = child(view, traf, 'tfhd')
      if (!tfhd || view.getUint32(tfhd.body + 4) !== trackId) continue
      const tfFlags = view.getUint32(tfhd.body) & 0xffffff
      let p = tfhd.body + 8
      let base = moof.start
      if (tfFlags & 0x1) { base = Number(view.getBigUint64(p)); p += 8 }
      if (tfFlags & 0x2) p += 4
      let trafDuration = defaultDuration
      let trafSize = defaultSize
      let trafFlags = defaultFlags
      if (tfFlags & 0x8) { trafDuration = view.getUint32(p); p += 4 }
      if (tfFlags & 0x10) { trafSize = view.getUint32(p); p += 4 }
      if (tfFlags & 0x20) { trafFlags = view.getUint32(p); }
      const tfdt = child(view, traf, 'tfdt')
      if (tfdt) dts = view.getUint8(tfdt.body) === 1 ? Number(view.getBigUint64(tfdt.body + 4)) : view.getUint32(tfdt.body + 4)
      let next = base
      for (const trun of boxesIn(view, traf.body, traf.end)) {
        if (trun.type !== 'trun') continue
        const versionFlags = view.getUint32(trun.body)
        const version = versionFlags >>> 24
        const fl = versionFlags & 0xffffff
        const count = view.getUint32(trun.body + 4)
        let q = trun.body + 8
        let pos = next
        if (fl & 0x1) { pos = base + view.getInt32(q); q += 4 }
        let firstFlags: number | null = null
        if (fl & 0x4) { firstFlags = view.getUint32(q); q += 4 }
        for (let i = 0; i < count; i++) {
          let duration = trafDuration
          let size = trafSize
          let flags = i === 0 && firstFlags !== null ? firstFlags : trafFlags
          let offset = 0
          if (fl & 0x100) { duration = view.getUint32(q); q += 4 }
          if (fl & 0x200) { size = view.getUint32(q); q += 4 }
          if (fl & 0x400) { flags = view.getUint32(q); q += 4 }
          if (fl & 0x800) { offset = version >= 1 ? view.getInt32(q) : view.getUint32(q); q += 4 }
          samples.push({ offset: pos, size, pts: (dts + offset - editStart) / scale + emptyDelay, key: (flags & 0x10000) === 0 })
          pos += size
          dts += duration
        }
        next = pos
      }
    }
  }
  return samples
}

/** Devuelve la pista de vídeo del archivo, o `null` si no es un MP4 compatible. */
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
    const width = view.getUint16(entry + 8 + 24)
    const height = view.getUint16(entry + 8 + 26)
    const entryBox: Box = { type: entryType, start: entry, body: entry + 8 + 78, end: entry + view.getUint32(entry) }
    const info = codecInfo(view, buffer, entryBox, entryType)
    if (!info) return null
    const { codec, description } = info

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

    // MP4 fragmentado: las muestras están en las cajas moof/traf/trun, no en las tablas de `stbl`.
    if (child(view, moov, 'mvex')) {
      const tkhd = child(view, trak, 'tkhd')
      if (!tkhd) return null
      const trackId = view.getUint32(tkhd.body + (view.getUint8(tkhd.body) === 1 ? 20 : 12))
      const samples = readFragments(view, buffer, moov, trackId, scale, editStart, emptyDelay)
      if (!samples || !samples.length || !samples[0].key) return null
      // Sin lista de edición, los reproductores empiezan en el primer fotograma presentado (los B-frames
      // dejan un retraso de 1-3 fotogramas al principio): se alinea para que los tiempos coincidan.
      if (!elst) {
        let first = Infinity
        for (const sample of samples) if (sample.pts < first) first = sample.pts
        if (first > 0 && Number.isFinite(first)) for (const sample of samples) sample.pts -= first
      }
      return { codec, description, width, height, samples }
    }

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
