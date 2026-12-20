# Parche 19 dic — replay fluido, transiciones nuevas y exportación exacta

## Qué causaba los tirones (medido en Chrome, mismo vídeo de prueba)

El vídeo de prueba codifica el número de fotograma en el color, así que se puede ver qué fotograma
llega a pantalla y qué descarta el decodificador (`getVideoPlaybackQuality().droppedVideoFrames`).

1. **Copia por fotograma a un lienzo intermedio** (`requestVideoFrameCallback` + `drawImage` a un canvas).
   Solo registrar la callback ya hace que el navegador presente el vídeo peor; la copia obligaba al
   decodificador a esperar. La base descartaba **9,8–16,1 %** de los fotogramas (79 % con CPU ×4).
2. **Reloj de la línea de tiempo atado a `currentTime`** con seeks/`playbackRate` correctivos: provocaba
   saltos al arrancar y retrocesos de fotograma (34 en una ejecución).
3. **Re-render de toda la página cada 240 ms** para actualizar la barra de progreso.
4. **Escenas pintadas bajo el replay** aunque estuvieran tapadas por completo.
5. **Exportación**: con vídeos WebM de 60 fps los tiempos se guardan redondeados a ms; al coincidir el
   tiempo de exportación con un fotograma, 1 de cada 3 fotogramas exportados salía desplazado.
6. **Mezcla de fotogramas inestable bajo carga**: se decidía con la media de intervalos de rAF; con la CPU
   saturada se activaba sola y añadía más trabajo (30 fps con CPU ×4: ~50 % de fotogramas descartados).

## Resultados (decodificador, misma prueba antes/después)

| Caso | Base | Nuevo |
|---|---|---|
| 60 fps, CPU normal | 9,8–16,1 % descartados | **0,0 %** (4/4 ejecuciones) |
| 60 fps, CPU ×4 | 79,3 % | **0,0 %** |
| 30 fps, CPU normal | 2,0 % | 0,0–0,3 % |
| 30 fps, CPU ×4 | 76,8 % | **0,0 %** |
| Operaciones de dibujo/s en el replay | 52 vídeo + 137 canvas | 60 vídeo + 0 canvas |
| Retrocesos de fotograma | 10–34 | 0 |
| Exportación 60→30 fps: pasos entre fotogramas | `{1,2,3}` (55/157 desplazados) | `{2}` (157/157 exactos) |
| Escenas sin replay (10 tiempos) | — | idénticas bit a bit a la base |

## Límite del entorno de pruebas (cuello de botella real)

La medición por captura de píxeles en este contenedor (Chrome headless, sin GPU, CPU compartida) tiene
una variación de ejecución a ejecución del 0,4–28 %, **incluida una página de control mínima sin la app**
(solo `drawImage` del vídeo: 0,8 %–7,1 %). Ahí el 38–43 % de la CPU es el `drawImage` nativo (conversión
YUV→RGB por software); el JavaScript de la app es <1 %. Por eso el objetivo ≤1 % se verifica con la
métrica del decodificador (0,0 %), no con el muestreo de píxeles. En un móvil con GPU ese coste es mucho menor.

## Cambios

- `replayFrames.ts`: el vídeo se dibuja directo; copia solo antes de un seek (`hold()`) y mezcla solo con
  proporción de FPS no entera, con frecuencia de pantalla nominal estimada (`RefreshEstimator`), sin mezclar
  si el dispositivo va justo y con histéresis de 3 s. Fondo desenfocado a 12 Hz. Holgura de 1,5 ms en el seek
  exacto de la exportación.
- `App.tsx`: reloj que sigue al vídeo con ajuste limitado (sin saltos), arranque con correa, sin seeks
  durante la reproducción, cabezal de la barra fuera del render de `<App>` (`playhead.ts`, `PlaybackBar.tsx`).
- `cinematicRenderer.ts`: no pinta lo que el replay tapa por completo.
- Transiciones nuevas: **mapa → replay**: la info del mapa se retira en escalonado (franja arriba, título
  abajo, barras a los lados) mientras el medallón se abre como un iris que llena el cuadro. **replay →
  resultados**: empuje + oscurecimiento y cortinilla diagonal con borde luminoso; los resultados entran
  detrás del borde (sin pantalla negra). Constantes ajustables: `REPLAY_IRIS_DURATION`, `REPLAY_WIPE_LEAD`,
  `REPLAY_WIPE_DURATION`, `REPLAY_RESULTS_GAP` (con replay, la intro dura ~1,85 s menos que antes).
- **Revisión (cortina → fundido):** la cortina diagonal se sustituyó por un fundido a negro, 2 s de negro y
  luego los resultados. Constantes: `REPLAY_FADE_DURATION` (0,9 s), `REPLAY_FADE_LEAD` (0,3 s antes del
  último fotograma), `REPLAY_BLACK_HOLD` (2,0 s), `REPLAY_BLACK_LIFT` (0,78 s). El iris de entrada no cambia.
- `videoExporter.ts`: usa `replayVisibleEnd` y un fix de lint.

## Aplicar desde Termux

```
cd DroidIntro
git apply --check DroidIntro_replay_fluido.patch && git apply DroidIntro_replay_fluido.patch
npm run build
```
