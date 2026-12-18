# DroidIntro – estado del mapa y replay

## Estado del mapa (ranked, loved, graveyard…)
- En la escena del mapa aparece, justo debajo de la información (artista, título, dificultad, objetos), una cápsula con el **estado del mapa** y su **ícono**: Ranked, Approved, Qualified, Loved, Pending, Work in progress y Graveyard.
- Se lee `status` de la dificultad (Hinai); si no viene, `ranked` (numérico: -2…4) y por último el estado del set. Si no hay dato, no se dibuja nada.
- Los íconos se dibujan con el propio canvas (sin imágenes externas), así que salen igual en la vista previa y en el vídeo exportado.

## Replay opcional
- Nueva sección **REPLAY VIDEO (OPCIONAL)** en el panel de configuración, con el aviso de que **en ningún momento debe aparecer el panel de ranking en la grabación**.
- Sin replay, la intro es la de siempre (18 s).
- Con replay: Jugador → Mapa → **Replay** → **Resultados**. Los resultados pasan al final.
  - Mapa → Replay: la grabación se abre como una tarjeta redondeada sobre las estadísticas del mapa (que se desvanecen) y crece hasta llenar el cuadro.
  - Replay → Resultados: la grabación se encoge y se oscurece mientras entra la tarjeta del jugador y las métricas.
  - Si el vídeo no es 16:9 se ve completo sobre una copia atenuada de sí mismo.
- La duración total se ajusta sola: `17,13 s + duración del vídeo`.
- Audio: suena el sonido original de la grabación (con fundidos de entrada y salida); la música del mapa se desvanece antes, como siempre. Los sonidos de transición y de resultados se mueven con la escena de resultados.
- Exportación (WebCodecs): cada fotograma del vídeo se busca por su tiempo exacto, así que los FPS elegidos se mantienen. El audio del replay se decodifica y se mezcla offline. Si el navegador no puede leer su audio, la app lo avisa.
- Exportación en tiempo real (navegadores sin WebCodecs): el vídeo se reproduce y se corrige si se desfasa.

## Archivos
`src/engine/cinematicRenderer.ts`, `src/engine/audioCues.ts`, `src/engine/videoExporter.ts`, `src/App.tsx`, `src/App.css`.

Verificación: `tsc -b` y `vite build` pasan. `eslint` mantiene el único error que ya existía (`sizeDelta` en `addWebmDuration`).

## Replay: tirones, transiciones, fondo y volumen (segunda tanda)

- **Tirones del replay (vista previa).** El vídeo ya no se corrige con *seeks* cuando se desfasa: se ajusta su velocidad (±8 %) hasta alinearlo con la línea de tiempo, y solo se hace un seek si la diferencia pasa de 1 s. Los fotogramas se capturan con `requestVideoFrameCallback` en lienzos propios (`src/engine/replayFrames.ts`), así que mientras el vídeo busca un fotograma el lienzo sigue mostrando el último bueno en vez de quedarse en negro.
- **Interpolación de fotogramas.** Si el vídeo tiene menos FPS que la pantalla (o que la exportación), se mezclan los dos fotogramas vecinos según el instante exacto. En la vista previa se muestra con un fotograma de retraso para tener siempre uno antes y otro después. Si el vídeo ya tiene los FPS del destino, no se mezcla nada. Se desactiva con `REPLAY_FRAME_BLEND = false` en `replayFrames.ts`.
- **Exportación.** Se mide la rejilla de fotogramas del vídeo (con `requestVideoFrameCallback`) y cada fotograma se busca una sola vez y se reutiliza. Si el vídeo es de FPS variable o el navegador no puede medirlo, se vuelve al fotograma exacto por tiempo, sin mezcla.
- **Transiciones.** La tarjeta del replay entra y sale con curvas ease-in-out más largas (aparece en 0,7 s, se abre en 1,1 s, se disuelve en 1,05 s), parte de un 78 % de tamaño en vez de un 60 %, y el vídeo entra desde el fondo oscuro de la tarjeta. Los resultados empiezan a entrar 0,55 s antes del final del replay (antes 0,35 s), de modo que se cruzan con la disolución. La duración total baja 0,2 s con replay.
- **Fondo del replay.** Si el vídeo no es 16:9, el fondo ya no es una copia sin desenfocar del propio vídeo (que se veía "doble"): ahora es una copia pequeña desenfocada de verdad (blur gaussiano en 192×108, casi sin coste) ampliada a todo el cuadro. Sin soporte de `ctx.filter` se usa un desenfoque por reducciones sucesivas.
- **Volumen.** Efectos de sonido ×2 (`SFX_GAIN = 2.0` en `audioCues.ts`), iguales en vista previa y exportación (en la exportación ahora entran después del compresor, igual que en la vista previa, y hay un limitador final para evitar recortes). La música de preview del mapa baja de 0,20 a 0,14 (`MAP_PREVIEW_VOLUME`).

Archivos: `src/engine/replayFrames.ts` (nuevo), `src/engine/cinematicRenderer.ts`, `src/engine/videoExporter.ts`, `src/engine/audioCues.ts`, `src/App.tsx`.

Verificación: `tsc -b` y `vite build` pasan; `eslint` mantiene el único error previo (`sizeDelta`). No se ha probado visualmente en un navegador.
