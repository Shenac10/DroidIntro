import { useSyncExternalStore } from 'react'

/**
 * El cabezal de la línea de tiempo se actualiza ~5 veces por segundo mientras suena la vista previa.
 * Si lo guardáramos en el estado de <App>, cada actualización volvería a renderizar toda la página
 * (listas, paneles…) en mitad de la animación y se notaría como un pequeño tirón periódico.
 * Con este almacén solo se vuelven a renderizar los pocos componentes que muestran el tiempo.
 */
export interface PlayheadStore {
  get: () => number
  set: (time: number) => void
  subscribe: (listener: () => void) => () => void
}

export function createPlayheadStore(): PlayheadStore {
  let value = 0
  const listeners = new Set<() => void>()
  return {
    get: () => value,
    set: (time) => {
      if (time === value) return
      value = time
      listeners.forEach((listener) => listener())
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

export function usePlayhead(store: PlayheadStore): number {
  return useSyncExternalStore(store.subscribe, store.get)
}

export type Stage = 'PLAYER' | 'BEATMAP' | 'REPLAY' | 'RESULTS'

export interface TimelineLike {
  total: number
  hasReplay: boolean
  replayStart: number
  resultsShift: number
}

/** En qué escena está la línea de tiempo. */
export function stageAt(time: number, timeline: TimelineLike): Stage {
  const resultsStart = 11 + timeline.resultsShift
  if (time < 5) return 'PLAYER'
  if (time < (timeline.hasReplay ? timeline.replayStart : 11)) return 'BEATMAP'
  if (timeline.hasReplay && time < resultsStart) return 'REPLAY'
  return 'RESULTS'
}
