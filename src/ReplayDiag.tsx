import { useEffect, useRef, useState, type RefObject } from 'react'
import type { DecodeAheadReplay } from './engine/decodeAhead'

/**
 * Diagnóstico opcional del replay (solo con `?diag` en la dirección). No cambia la reproducción:
 * muestrea el reloj del vídeo y el hilo principal sin `requestVideoFrameCallback` y, al terminar el
 * replay, resume DÓNDE se producen las pausas: si el vídeo se detiene (decodificador), si hay
 * tareas largas del hilo principal (JavaScript) o si el navegador descarta fotogramas.
 */

interface Stall { wall: number; media: number; ms: number }
interface Drop { wall: number; media: number; n: number }
interface LongTask { wall: number; media: number; ms: number }

function median(values: number[]): number {
  if (!values.length) return 0
  const s = [...values].sort((a, b) => a - b)
  return s[Math.floor(s.length / 2)]
}

export function ReplayDiag({ videoRef, decodeRef }: { videoRef: RefObject<HTMLVideoElement | null>; decodeRef?: RefObject<DecodeAheadReplay | null> }) {
  const [report, setReport] = useState('Diagnóstico activo: reproduce la intro completa.')
  const data = useRef({ stalls: [] as Stall[], drops: [] as Drop[], longTasks: [] as LongTask[], rafGaps: [] as number[], samples: 0 })

  useEffect(() => {
    const d = data.current
    let raf = 0
    let lastNow = 0
    let lastCt = -1
    let lastCtWall = 0
    let lastDropped = 0
    let observer: PerformanceObserver | null = null
    let running = false
    let lastReport = 0

    const write = () => {
      const stalls = d.stalls
      const gaps = stalls.slice(1).map((s, i) => s.media - stalls[i].media).filter((g) => g > 0.3)
      const dec = decodeRef?.current?.stats
      const lines = [
        dec
          ? `DECODIFICACIÓN POR ADELANTADO · mostrados ${dec.shown} · repetidos por retraso ${dec.late} (máx ${dec.maxLateMs.toFixed(0)} ms) · sin imagen ${dec.empty} · reinicios ${dec.restarts} · en cola ${dec.buffered}`
          : 'reproducción normal del <video>',
        `muestras ${d.samples} · reloj del vídeo parado ≥50 ms: ${stalls.length} · saltos de fotogramas descartados: ${d.drops.length} (${d.drops.reduce((a, b) => a + b.n, 0)} fotogramas)`,
        `tareas largas del hilo principal (≥50 ms): ${d.longTasks.length} · frames de pantalla >40 ms: ${d.rafGaps.filter((g) => g > 40).length}`,
        `separación mediana entre paradas del vídeo: ${median(gaps).toFixed(2)} s`,
        '--- paradas del reloj del vídeo (segundo del vídeo · duración) ---',
        ...stalls.slice(0, 24).map((s) => `v=${s.media.toFixed(2)}s  ${s.ms.toFixed(0)} ms`),
        '--- tareas largas (segundo del vídeo · duración) ---',
        ...d.longTasks.slice(0, 12).map((s) => `v=${s.media.toFixed(2)}s  ${s.ms.toFixed(0)} ms`),
        '--- descartes (segundo del vídeo · nº) ---',
        ...d.drops.slice(0, 12).map((s) => `v=${s.media.toFixed(2)}s  +${s.n}`),
      ]
      setReport(lines.join('\n'))
    }

    try {
      observer = new PerformanceObserver((list) => {
        const v = videoRef.current
        for (const e of list.getEntries()) {
          if (running && v) d.longTasks.push({ wall: e.startTime, media: decodeRef?.current ? e.startTime / 1000 : v.currentTime, ms: e.duration })
        }
      })
      observer.observe({ entryTypes: ['longtask'] })
    } catch { /* longtask no disponible */ }

    const loop = (now: number) => {
      const v = videoRef.current
      if (decodeRef?.current && !decodeRef.current.failed) {
        // Modo de decodificación por adelantado: el <video> está parado; se mide la pantalla y el hilo principal.
        running = true
        d.samples++
        if (lastNow) d.rafGaps.push(now - lastNow)
        if (now - lastReport > 1000) { lastReport = now; write() }
      } else if (v && !v.paused && !v.seeking && v.currentTime > 0.5) {
        if (!running) { running = true; lastCt = v.currentTime; lastCtWall = now; lastDropped = v.getVideoPlaybackQuality().droppedVideoFrames }
        d.samples++
        if (lastNow) d.rafGaps.push(now - lastNow)
        if (v.currentTime !== lastCt) {
          const waited = now - lastCtWall
          // A 60 Hz un avance normal llega cada 16–33 ms; ≥50 ms sin avanzar es una parada real.
          if (waited >= 50) d.stalls.push({ wall: now, media: lastCt, ms: waited })
          lastCt = v.currentTime
          lastCtWall = now
        }
        const dropped = v.getVideoPlaybackQuality().droppedVideoFrames
        if (dropped > lastDropped) { d.drops.push({ wall: now, media: v.currentTime, n: dropped - lastDropped }); lastDropped = dropped }
        if (now - lastReport > 1000) { lastReport = now; write() }
      } else if (running && v && (v.ended || v.paused)) {
        running = false
        write()
      }
      lastNow = now
      raf = requestAnimationFrame(loop)
    }
    raf = requestAnimationFrame(loop)
    return () => { cancelAnimationFrame(raf); observer?.disconnect() }
  }, [videoRef, decodeRef])

  return (
    <pre
      style={{
        position: 'fixed', left: 8, bottom: 8, zIndex: 99999, maxHeight: '45vh', maxWidth: 'calc(100vw - 16px)',
        overflow: 'auto', margin: 0, padding: 10, borderRadius: 8, background: 'rgba(0,0,0,0.82)', color: '#9ef',
        font: '11px/1.35 ui-monospace, monospace', whiteSpace: 'pre-wrap', userSelect: 'text',
      }}
    >
      {report}
    </pre>
  )
}
