# DroidIntro – visual polish update

- Fixed `createBlurredTexture`: the blur radius is now an explicit parameter, and blurred textures are generated once when assets load rather than during each animation frame.
- Increased profile-banner and beatmap-background texture resolution for clean full-frame blurred backdrops.
- Removed animated canvas shadow glow from stat bars and stabilized the outer frame opacity to prevent brightness shimmer.
- Reduced React timeline UI synchronization frequency while keeping the canvas animation on requestAnimationFrame.
- Replaced the beatmap top statistics strip with an expanding Dynamic-Island-inspired capsule that reveals beatmap stats smoothly.

Build verification: not completed in this environment because the dependency installation was incomplete/timed out. Run `npm ci` and `npm run build` locally before exporting a final video.

## Audio and opening cleanup

- Removed the opening profile light-reflection sweep.
- Transition cues now combine a three-layer tonal chime with a short filtered whoosh in both preview playback and exported audio.
- Score ticks now use the exact inverse timing of the canvas `easeOutQuart` score counter, rather than a separate delayed animation window.
- The live score scheduler follows the animation-frame clock instead of the throttled React timeline state.
- The beatmap preview now resolves through Hinai's difficulty-specific preview endpoint (`/v3/osu/beatmaps/b/{beatmap_id}/preview`).
- The music continues beneath the results slide and fades gradually from the start of that slide to silence at the end of the 18-second video, in both preview and export.

Build verification: TypeScript syntax parsing passed for the three modified files. A full `npm run build` could not run because this archive does not include installed `vite/client` and `@types/node` dependencies; run `npm ci` and `npm run build` in the project directory.


## Shared audio cue timeline and score timing

- Added `src/engine/audioCues.ts` as the single source of sound events for preview and export.
- Added restrained cues for scene transitions, ranking bars, beatmap capsule, result grade, result metric cards and score count.
- Score tick times now invert the exact `Math.round(score * easeOutQuart(progress))` display thresholds; tick density is capped at 18 to avoid excessive sound and CPU use.
- Preview and export use the same cue scheduler and a dynamics-compressed cue bus. Whoosh noise is seeded so the same cue has repeatable texture.
- Preview and export music fade now match (16.4s–17.85s), keeping the beatmap preview under the results scene.
- Export frame scheduling follows the audio clock and skips visual frames if rendering falls behind, rather than accumulating timeline drift.

## Exportación a FPS exactos (WebCodecs)

- Antes el vídeo se grababa con `MediaRecorder` en tiempo real: si un fotograma tardaba más de 1/fps en dibujarse, se descartaba y el archivo salía a menos FPS de los elegidos (60/90/120 se veían igual que <30).
- Ahora `exportIntroVideo` usa `VideoEncoder` + `AudioEncoder` + `mp4-muxer`: el fotograma N siempre se dibuja en t = N/fps y se guarda con ese timestamp exacto. El audio se renderiza offline, así que queda sincronizado. El archivo es MP4 (H.264 + AAC) con los FPS elegidos, aunque el render sea más lento que tiempo real (tarda más, pero no pierde fotogramas).
- Si el navegador no soporta WebCodecs, se usa la grabación en tiempo real anterior y la app avisa de que los FPS pueden ser menores.
- Nueva dependencia: `mp4-muxer`. Ejecuta `npm install` (o `start.bat` / `start.sh`, que hacen `npm install` y arrancan el servidor). No uses `npm ci` hasta que `package-lock.json` se regenere con `npm install`.
