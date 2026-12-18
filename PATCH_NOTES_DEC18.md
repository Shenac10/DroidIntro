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
