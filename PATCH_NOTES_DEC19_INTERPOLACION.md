# DroidIntro – interpolación de fotogramas y reloj más fluido

- El problema de los tirones venía de la conversión de Discord (pocos FPS en el replay), no del código.
- **Interpolación de fotogramas del replay, de nuevo activa siempre** que el vídeo tenga menos FPS que la pantalla o la exportación, también con proporciones enteras (30→60, 60→120…). Antes solo se mezclaba con proporciones no enteras.
- **Vista previa con decodificación por adelantado**: ahora también mezcla cada fotograma con el siguiente (`DecodeAheadReplay.framePairAt`). Se desactiva sola si el dispositivo va justo.
- **Exportación**: ya mezclaba con el siguiente fotograma; sigue igual (cuadrícula fija y FPS variable).
- **Reloj de la vista previa** suavizado (menos jitter del rAF) para que las animaciones y transiciones vayan más parejas.

## Compatibilidad con los vídeos que entrega Discord

- El lector de MP4 (`mp4Demux.ts`) ya no se limita a H.264 en MP4 clásico. Ahora entiende **H.264, HEVC (H.265), AV1 y VP9** y también **MP4 fragmentado** (`moof/traf/trun`), además de FPS variable, B-frames, `moov` al final y listas de edición.
- Esos vídeos pasan por la decodificación por adelantado (sin tirones) y la exportación usa sus tiempos exactos, así que la interpolación también se aplica a ellos. Antes, cualquier archivo que no fuera H.264 en MP4 clásico caía al `<video>` normal.
- Probado con ffmpeg: H.264 (CFR, VFR, faststart, fragmentado), HEVC (normal y fragmentado), AV1 y VP9 en MP4. Número de fotogramas, tamaños y tiempos coinciden con los de ffmpeg.
- Si el navegador no puede decodificar el códec (p. ej. HEVC sin decodificador), se vuelve al `<video>` como antes. **WebM/MKV no se lee con este lector** y también usa el `<video>`.

## FPS variable (VFR)

- Los vídeos de FPS variable pueden empezar con un retraso, una lista de edición o B-frames, y cada reproductor lo normaliza a su manera. Antes los tiempos leídos del archivo podían quedar desfasados (hasta 100 ms en una prueba) respecto a los del `<video>`.
- Ahora, al cargar el replay, se mide con `requestVideoFrameCallback` en qué instante presenta el navegador el primer fotograma (`measureFirstFrameTime`) y se alinean con eso los tiempos del archivo: en la vista previa (`DecodeAheadReplay.alignFirstFrame`) y en la exportación de vídeos VFR (`alignFrameTimes`). Si el navegador no puede medirlo, todo queda como antes.
- En MP4 fragmentado sin lista de edición los tiempos ya se normalizan al primer fotograma, igual que ffmpeg.

Archivos: `src/engine/replayFrames.ts`, `src/engine/decodeAhead.ts`, `src/engine/mp4Demux.ts`, `src/engine/videoExporter.ts`, `src/App.tsx`.
Verificación: `tsc -b` y `vite build` pasan.
