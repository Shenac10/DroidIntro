import { ExactReplayFrames, REPLAY_FRAME_BLEND, alignFrameTimes, detectFrameGrid, loadFrameTimes, measureFirstFrameTime } from './replayFrames'
import { DecodeAheadReplay } from './decodeAhead'
import { getTimeline, renderFrame, type RenderInput, type ReplayInput, type Timeline } from './cinematicRenderer'
import type { ReplayFrame } from './replayFrames'
import { ArrayBufferTarget, Muxer } from 'mp4-muxer'
import { buildTimelineCues, scheduleSoundCue, MAP_PREVIEW_VOLUME, SFX_GAIN } from './audioCues'

export interface ExportPreset {
  id: string
  label: string
  width: number
  height: number
  fps: number
  bitrate: number
}

export const EXPORT_RESOLUTIONS = [
  { id: '720p', label: 'HD · 1280 × 720', width: 1280, height: 720 },
  { id: '1080p', label: 'Full HD · 1920 × 1080', width: 1920, height: 1080 },
  { id: '1440p', label: 'QHD · 2560 × 1440', width: 2560, height: 1440 },
  { id: '2160p', label: '4K · 3840 × 2160', width: 3840, height: 2160 },
] as const

export const EXPORT_FRAME_RATES = [30, 60, 90, 120] as const

// Bitrate scales with pixel throughput. The cap keeps extreme combinations
// (such as 4K/120 FPS) from requesting impractical recorder bitrates.
export const EXPORT_PRESETS: ExportPreset[] = EXPORT_RESOLUTIONS.flatMap((resolution) =>
  EXPORT_FRAME_RATES.map((fps) => {
    const bitrate = Math.min(
      45_000_000,
      Math.round(5_500_000 * (resolution.width * resolution.height) / (1280 * 720) * (fps / 30)),
    )
    return {
      id: `${resolution.id}-${fps}`,
      label: `${resolution.label} · ${fps} FPS`,
      width: resolution.width,
      height: resolution.height,
      fps,
      bitrate,
    }
  }),
)

export interface ExportResult {
  blob: Blob
  extension: 'mp4' | 'webm'
  mimeType: string
  /** 'exact' = every frame rendered and timestamped at the chosen FPS (WebCodecs).
   *  'realtime' = MediaRecorder fallback; real FPS depends on how fast the device renders. */
  mode: 'exact' | 'realtime'
  /** Things the person should know about, e.g. the replay's own sound could not be read. */
  notes: string[]
}

interface ExportAudioMix {
  stream: MediaStream
  start: () => number
  getCurrentTime: () => number
  close: () => Promise<void>
  /** True when a replay was attached but its soundtrack could not be decoded. */
  replayAudioMissing: boolean
}

const MAP_AUDIO_START = 5.35
const MAP_AUDIO_FADE_START = 10.2
const MAP_AUDIO_FADE_END = 10.95
const MAP_AUDIO_VOLUME = MAP_PREVIEW_VOLUME

/** The recording's own sound (music + hit sounds) is the main audio while it is on screen. */
const REPLAY_AUDIO_VOLUME = 0.9
const REPLAY_AUDIO_FADE_IN = 0.4
const REPLAY_AUDIO_FADE_OUT = 0.5

async function decodeAudioFrom(ctx: BaseAudioContext, url: string | undefined): Promise<AudioBuffer | null> {
  if (!url) return null
  try {
    const response = await fetch(url, { mode: 'cors' })
    if (!response.ok) return null
    return await ctx.decodeAudioData(await response.arrayBuffer())
  } catch {
    return null
  }
}

function createCompressor(ctx: BaseAudioContext): DynamicsCompressorNode {
  const compressor = ctx.createDynamicsCompressor()
  compressor.threshold.value = -18
  compressor.knee.value = 16
  compressor.ratio.value = 3.5
  compressor.attack.value = 0.006
  compressor.release.value = 0.18
  return compressor
}

/**
 * Cadena de salida común: música y replay pasan por el compresor; los efectos entran después
 * (con su ganancia) para que se oigan igual que en la vista previa; un limitador evita recortes.
 */
function createOutputChain(ctx: BaseAudioContext, finalDestination: AudioNode): { music: AudioNode; sfx: AudioNode } {
  const compressor = createCompressor(ctx)
  const master = ctx.createGain()
  master.gain.value = 1.0
  const sfx = ctx.createGain()
  sfx.gain.value = SFX_GAIN
  const limiter = ctx.createDynamicsCompressor()
  limiter.threshold.value = -2
  limiter.knee.value = 0
  limiter.ratio.value = 20
  limiter.attack.value = 0.002
  limiter.release.value = 0.12
  compressor.connect(master)
  sfx.connect(master)
  master.connect(limiter)
  limiter.connect(finalDestination)
  return { music: compressor, sfx }
}

/** Beatmap preview song under the beatmap stats; `origin` is where timeline 0 sits on the context clock. */
function scheduleSongClip(ctx: BaseAudioContext, destination: AudioNode, songBuffer: AudioBuffer, origin: number) {
  // Past its fade-out the song is silent, so there is no need to keep it playing through a long replay.
  const clipDuration = Math.max(0, Math.min(songBuffer.duration, MAP_AUDIO_FADE_END - MAP_AUDIO_START + 0.05))
  if (clipDuration <= 0) return
  const source = ctx.createBufferSource()
  const volume = ctx.createGain()
  const clipStart = origin + MAP_AUDIO_START
  const clipEnd = clipStart + clipDuration
  const fadeStart = origin + MAP_AUDIO_FADE_START
  source.buffer = songBuffer
  volume.gain.setValueAtTime(0.0001, clipStart)
  volume.gain.linearRampToValueAtTime(MAP_AUDIO_VOLUME, clipStart + Math.min(0.45, clipDuration * 0.5))
  if (clipEnd > fadeStart) {
    const fadeEnd = Math.min(clipEnd, origin + MAP_AUDIO_FADE_END)
    if (fadeEnd > fadeStart) {
      volume.gain.setValueAtTime(MAP_AUDIO_VOLUME, Math.max(clipStart + 0.46, fadeStart))
      volume.gain.linearRampToValueAtTime(0.0001, fadeEnd)
    }
  }
  source.connect(volume)
  volume.connect(destination)
  source.start(clipStart, 0, clipDuration)
}

/** The soundtrack of the recording, from the moment the card opens to its last frame. */
function scheduleReplayClip(ctx: BaseAudioContext, destination: AudioNode, replayBuffer: AudioBuffer, origin: number, timeline: Timeline) {
  const clipDuration = Math.min(replayBuffer.duration, timeline.replayEnd - timeline.replayStart)
  if (clipDuration <= 0) return
  const source = ctx.createBufferSource()
  const volume = ctx.createGain()
  const clipStart = origin + timeline.replayStart
  const clipEnd = clipStart + clipDuration
  const fadeOutStart = Math.max(clipStart + REPLAY_AUDIO_FADE_IN, clipEnd - REPLAY_AUDIO_FADE_OUT)
  source.buffer = replayBuffer
  volume.gain.setValueAtTime(0.0001, clipStart)
  volume.gain.linearRampToValueAtTime(REPLAY_AUDIO_VOLUME, clipStart + Math.min(REPLAY_AUDIO_FADE_IN, clipDuration * 0.5))
  volume.gain.setValueAtTime(REPLAY_AUDIO_VOLUME, fadeOutStart)
  volume.gain.linearRampToValueAtTime(0.0001, clipEnd)
  source.connect(volume)
  volume.connect(destination)
  source.start(clipStart, 0, clipDuration)
}

async function createExportAudioMix(
  audioUrl: string | undefined,
  finalScore: number | null | undefined,
  timeline: Timeline,
  replayUrl: string | undefined,
): Promise<ExportAudioMix | null> {
  if (typeof window.AudioContext === 'undefined') return null

  let audioContext: AudioContext
  try {
    audioContext = new AudioContext()
    await audioContext.resume()
  } catch {
    return null
  }

  const destination = audioContext.createMediaStreamDestination()
  const { music: compressor, sfx: sfxBus } = createOutputChain(audioContext, destination)

  // The synthesized cues remain available when the preview host blocks CORS audio.
  const songBuffer = await decodeAudioFrom(audioContext, audioUrl)
  const replayBuffer = timeline.hasReplay ? await decodeAudioFrom(audioContext, replayUrl) : null

  const cues = buildTimelineCues(finalScore, timeline)
  const start = () => {
    const origin = audioContext.currentTime + 0.08
    if (songBuffer) scheduleSongClip(audioContext, compressor, songBuffer, origin)
    if (replayBuffer) scheduleReplayClip(audioContext, compressor, replayBuffer, origin, timeline)
    for (const cue of cues) scheduleSoundCue(audioContext, sfxBus, cue, origin + cue.at)
    return origin
  }

  return {
    stream: destination.stream,
    start,
    getCurrentTime: () => audioContext.currentTime,
    close: async () => {
      destination.stream.getTracks().forEach((track) => track.stop())
      if (audioContext.state !== 'closed') await audioContext.close()
    },
    replayAudioMissing: timeline.hasReplay && Boolean(replayUrl) && !replayBuffer,
  }
}

function pickSupportedMimeType(): { mimeType: string; extension: 'mp4' | 'webm' } {
  const candidates: Array<{ mimeType: string; extension: 'mp4' | 'webm' }> = [
    { mimeType: 'video/mp4;codecs=avc1.42E01E', extension: 'mp4' },
    { mimeType: 'video/mp4;codecs=h264', extension: 'mp4' },
    { mimeType: 'video/mp4', extension: 'mp4' },
    { mimeType: 'video/webm;codecs=vp9', extension: 'webm' },
    { mimeType: 'video/webm;codecs=vp8', extension: 'webm' },
    { mimeType: 'video/webm', extension: 'webm' },
  ]
  for (const item of candidates) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(item.mimeType)) return item
  }
  return { mimeType: '', extension: 'webm' }
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)))
}

/**
 * MediaRecorder WebM files commonly omit the Segment Info/Duration element.
 * Some messaging apps then guess a shorter duration from the first clusters.
 * Add/update Duration (in TimecodeScale units; default scale is 1 ms) so players
 * and WhatsApp can read the complete timeline reliably.
 */
function readEbmlVint(bytes: Uint8Array, offset: number, keepMarker: boolean): { value: number; length: number; unknown: boolean } | null {
  if (offset >= bytes.length) return null
  const first = bytes[offset]
  let mask = 0x80
  let length = 1
  while (length <= 8 && (first & mask) === 0) { mask >>= 1; length++ }
  if (length > 8 || offset + length > bytes.length) return null
  let value = keepMarker ? first : first & (mask - 1)
  for (let i = 1; i < length; i++) value = value * 256 + bytes[offset + i]
  const unknown = !keepMarker && value === Math.pow(2, 7 * length) - 1
  return { value, length, unknown }
}

function encodeEbmlSize(value: number, length: number): Uint8Array {
  const max = Math.pow(2, 7 * length) - 2
  if (value < 0 || value > max) throw new Error('El bloque WebM es demasiado grande para actualizar su duración.')
  let encoded = value + Math.pow(2, 7 * length)
  const out = new Uint8Array(length)
  for (let i = length - 1; i >= 0; i--) { out[i] = encoded & 0xff; encoded = Math.floor(encoded / 256) }
  return out
}

function ebmlElement(bytes: Uint8Array, offset: number): { id: number; start: number; dataStart: number; end: number; sizeLength: number; unknown: boolean } | null {
  const id = readEbmlVint(bytes, offset, true)
  if (!id) return null
  const size = readEbmlVint(bytes, offset + id.length, false)
  if (!size) return null
  const dataStart = offset + id.length + size.length
  const end = size.unknown ? bytes.length : dataStart + size.value
  if (end > bytes.length || end < dataStart) return null
  return { id: id.value, start: offset, dataStart, end, sizeLength: size.length, unknown: size.unknown }
}

async function addWebmDuration(blob: Blob, durationSeconds: number): Promise<Blob> {
  if (!blob.type.includes('webm') || !Number.isFinite(durationSeconds) || durationSeconds <= 0) return blob
  const bytes = new Uint8Array(await blob.arrayBuffer())
  let segment: ReturnType<typeof ebmlElement> = null
  for (let offset = 0; offset < bytes.length;) {
    const element = ebmlElement(bytes, offset)
    if (!element) break
    if (element.id === 0x18538067) { segment = element; break }
    if (element.end <= offset) break
    offset = element.end
  }
  if (!segment) return blob

  let info: ReturnType<typeof ebmlElement> = null
  for (let offset = segment.dataStart; offset < segment.end;) {
    const element = ebmlElement(bytes, offset)
    if (!element) break
    if (element.id === 0x1549a966) { info = element; break }
    if (element.end <= offset) break
    offset = element.end
  }
  if (!info) return blob

  const durationBytes = new Uint8Array(8)
  new DataView(durationBytes.buffer).setFloat64(0, durationSeconds * 1000, false)
  const durationElement = new Uint8Array(11)
  durationElement.set([0x44, 0x89, 0x88], 0)
  durationElement.set(durationBytes, 3)

  let oldDuration: ReturnType<typeof ebmlElement> = null
  for (let offset = info.dataStart; offset < info.end;) {
    const element = ebmlElement(bytes, offset)
    if (!element) break
    if (element.id === 0x4489) { oldDuration = element; break }
    if (element.end <= offset) break
    offset = element.end
  }

  let updatedInfo: Uint8Array
  let sizeDelta: number
  if (oldDuration) {
    const replacement = durationElement
    sizeDelta = replacement.length - (oldDuration.end - oldDuration.start)
    updatedInfo = new Uint8Array((info.end - info.start) + sizeDelta)
    updatedInfo.set(bytes.subarray(info.start, oldDuration.start), 0)
    updatedInfo.set(replacement, oldDuration.start - info.start)
    updatedInfo.set(bytes.subarray(oldDuration.end, info.end), oldDuration.start - info.start + replacement.length)
  } else {
    sizeDelta = durationElement.length
    updatedInfo = new Uint8Array((info.end - info.start) + sizeDelta)
    updatedInfo.set(bytes.subarray(info.start, info.end))
    updatedInfo.set(durationElement, info.end - info.start)
  }

  const infoSizeOffset = info.start + (info.dataStart - info.start) - info.sizeLength
  updatedInfo.set(encodeEbmlSize(updatedInfo.length - (info.dataStart - info.start), info.sizeLength), infoSizeOffset - info.start)
  const output = new Uint8Array(bytes.length + sizeDelta)
  output.set(bytes.subarray(0, info.start), 0)
  output.set(updatedInfo, info.start)
  output.set(bytes.subarray(info.end), info.start + updatedInfo.length)

  // A finite Segment size must grow with the inserted Duration element. Most
  // MediaRecorder WebM streams use an unknown Segment size, which stays intact.
  if (!segment.unknown) {
    const segmentSizeOffset = segment.dataStart - segment.sizeLength
    const oldSize = segment.end - segment.dataStart
    output.set(encodeEbmlSize(oldSize + sizeDelta, segment.sizeLength), segmentSizeOffset)
  }
  return new Blob([output], { type: blob.type || 'video/webm' })
}

/** Real-time fallback: the recording plays on its own clock and is nudged back when it drifts. */
function syncReplayRealtime(replay: ReplayInput | null | undefined, timeline: Timeline, t: number): void {
  const video = replay?.video
  if (!replay || !video || !timeline.hasReplay) return
  const target = t - timeline.replayStart
  if (target < 0 || target >= replay.duration) {
    if (!video.paused) video.pause()
    if (target < 0 && video.currentTime > 0.05) video.currentTime = 0
    return
  }
  video.muted = true
  if (video.paused) {
    video.currentTime = target
    void video.play().catch(() => undefined)
  } else if (Math.abs(video.currentTime - target) > 0.3) {
    video.currentTime = target
  }
}

async function exportRealtime(
  input: RenderInput,
  preset: ExportPreset,
  onProgress: (ratio: number) => void,
  signal?: AbortSignal,
): Promise<ExportResult> {
  if (typeof MediaRecorder === 'undefined') throw new Error('Este navegador no soporta MediaRecorder para exportar vídeo.')

  const canvas = document.createElement('canvas')
  canvas.width = preset.width
  canvas.height = preset.height
  const ctx = canvas.getContext('2d', { alpha: false })
  if (!ctx) throw new Error('No se pudo inicializar el lienzo de exportación.')

  const { mimeType, extension } = pickSupportedMimeType()
  let stream = canvas.captureStream(0)
  let videoTrack = stream.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack | undefined
  if (!videoTrack || typeof videoTrack.requestFrame !== 'function') {
    stream.getTracks().forEach((track) => track.stop())
    stream = canvas.captureStream(preset.fps)
    videoTrack = stream.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack | undefined
  }

  const timeline = getTimeline(input.replay?.duration)
  const audioMix = await createExportAudioMix(input.audioUrl, input.selectedScore?.score, timeline, input.replay?.url)
  const recordingStream = audioMix
    ? new MediaStream([...stream.getTracks(), ...audioMix.stream.getAudioTracks()])
    : stream
  const recorder = mimeType
    ? new MediaRecorder(recordingStream, { mimeType, videoBitsPerSecond: preset.bitrate })
    : new MediaRecorder(recordingStream, { videoBitsPerSecond: preset.bitrate })

  const chunks: BlobPart[] = []
  recorder.ondataavailable = (event) => { if (event.data?.size) chunks.push(event.data) }
  const stopped = new Promise<void>((resolve, reject) => {
    recorder.onstop = () => resolve()
    recorder.onerror = () => reject(new Error('Error durante la codificación de vídeo.'))
  })

  const totalFrames = Math.max(1, Math.round(timeline.total * preset.fps))
  const frameDuration = 1 / preset.fps
  const replayVideo = input.replay?.video ?? null
  if (replayVideo) {
    // The soundtrack is mixed separately, so the element itself stays silent.
    replayVideo.pause()
    replayVideo.muted = true
  }
  // A single finalized recording avoids fragmented MP4/WebM chunks whose
  // duration metadata can be misread by messaging apps such as WhatsApp.
  recorder.start()
  const audioOrigin = audioMix?.start() ?? null
  const fallbackOrigin = audioOrigin == null ? performance.now() / 1000 + 0.08 : null

  const elapsed = () => audioMix && audioOrigin != null
    ? audioMix.getCurrentTime() - audioOrigin
    : performance.now() / 1000 - (fallbackOrigin ?? 0)

  try {
    // Drive rendering from the real recording clock. If a frame misses its
    // deadline, drop the stale frame(s) and render the newest timeline position
    // instead of rapidly rendering an obsolete backlog. This keeps capture
    // real-time and avoids bursty frames/stutter on slower devices.
    let frame = 0
    while (frame < totalFrames) {
      if (signal?.aborted) throw new Error('Exportación cancelada.')

      const target = frame * frameDuration
      let remaining = target - elapsed()
      while (remaining > 0.002) {
        await wait(Math.min(12, Math.max(1, remaining * 1000)))
        if (signal?.aborted) throw new Error('Exportación cancelada.')
        remaining = target - elapsed()
      }

      const now = Math.max(0, elapsed())
      const newestDueFrame = Math.min(totalFrames - 1, Math.floor(now / frameDuration))
      if (newestDueFrame > frame) frame = newestDueFrame

      const visualTime = Math.min(timeline.total - frameDuration, Math.max(target, now))
      syncReplayRealtime(input.replay, timeline, visualTime)
      renderFrame(ctx, input, visualTime, preset.width, preset.height)
      if (videoTrack?.requestFrame) videoTrack.requestFrame()
      frame++
      onProgress(frame / totalFrames)
    }

    // Keep the recorder alive beyond the final requested frame. The extra
    // quarter-second gives MediaRecorder time to timestamp and flush the last
    // frame/audio packet; it prevents high-FPS exports ending on an early
    // cluster boundary in some browsers.
    const minimumEnd = timeline.total + 0.25
    let tail = minimumEnd - elapsed()
    while (tail > 0.002) {
      await wait(Math.min(25, Math.max(1, tail * 1000)))
      if (signal?.aborted) throw new Error('Exportación cancelada.')
      tail = minimumEnd - elapsed()
    }
  } catch (error) {
    replayVideo?.pause()
    if (recorder.state !== 'inactive') recorder.stop()
    await stopped
    recordingStream.getTracks().forEach((track) => track.stop())
    await audioMix?.close()
    throw error
  } finally {
    replayVideo?.pause()
    if (recorder.state !== 'inactive') recorder.stop()
  }

  await stopped
  recordingStream.getTracks().forEach((track) => track.stop())
  await audioMix?.close()
  onProgress(1)

  const finalType = mimeType || (extension === 'mp4' ? 'video/mp4' : 'video/webm')
  const recordedBlob = new Blob(chunks, { type: finalType })
  const finalizedBlob = extension === 'webm'
    ? await addWebmDuration(recordedBlob, timeline.total)
    : recordedBlob
  const notes: string[] = []
  if (audioMix?.replayAudioMissing) notes.push(REPLAY_AUDIO_NOTE)
  return { blob: finalizedBlob, extension, mimeType: finalType, mode: 'realtime', notes }
}


// ---------------------------------------------------------------------------
// Exact-FPS export (WebCodecs + MP4 muxer)
//
// MediaRecorder timestamps frames with the wall clock, so when a frame takes
// longer to draw than 1/fps the output silently drops to a lower frame rate no
// matter which FPS was selected. Here the timeline is *offline*: frame N is
// always drawn at t = N / fps and written with that exact timestamp, so the
// file really has the chosen FPS even when rendering is slower than real time.
// The audio is rendered offline too, so it always stays in sync.
// ---------------------------------------------------------------------------

const AUDIO_SAMPLE_RATE = 48_000

const REPLAY_AUDIO_NOTE = 'No se pudo leer el audio del replay en este navegador, así que esa parte del vídeo sale sin su sonido original. Prueba con un MP4 (H.264 + AAC).'

// [codec string, max macroblocks/s, max macroblocks/frame] for H.264 High profile.
const AVC_LEVELS: Array<[string, number, number]> = [
  ['avc1.64002A', 522_240, 8_704],     // 4.2 (1080p60)
  ['avc1.640032', 589_824, 22_080],    // 5.0
  ['avc1.640033', 983_040, 36_864],    // 5.1
  ['avc1.640034', 2_073_600, 36_864],  // 5.2
]

function yieldToBrowser(): Promise<void> {
  return new Promise((resolve) => {
    const channel = new MessageChannel()
    channel.port1.onmessage = () => { channel.port1.close(); resolve() }
    channel.port2.postMessage(0)
  })
}

async function pickVideoConfig(preset: ExportPreset): Promise<{ config: VideoEncoderConfig; muxCodec: 'avc' | 'vp9' } | null> {
  const mbPerFrame = Math.ceil(preset.width / 16) * Math.ceil(preset.height / 16)
  const mbPerSecond = mbPerFrame * preset.fps
  const base = { width: preset.width, height: preset.height, bitrate: preset.bitrate, framerate: preset.fps }

  const avcCandidates = AVC_LEVELS
    .filter(([, maxRate, maxFrame]) => mbPerFrame <= maxFrame && mbPerSecond <= maxRate)
    .map(([codec]) => codec)
  // Beyond the nominal level limits (e.g. 4K/120) many encoders still accept the top level.
  avcCandidates.push('avc1.640034')

  for (const codec of [...new Set(avcCandidates)]) {
    for (const avc of [{ format: 'avc' as const }, undefined]) {
      const config: VideoEncoderConfig = { ...base, codec, hardwareAcceleration: 'prefer-hardware', latencyMode: 'quality', ...(avc ? { avc } : {}) }
      try {
        const support = await VideoEncoder.isConfigSupported(config)
        if (support.supported && support.config) return { config: { ...config, ...support.config }, muxCodec: 'avc' }
      } catch { /* try next */ }
    }
  }

  const vp9: VideoEncoderConfig = { ...base, codec: 'vp09.00.51.08', latencyMode: 'quality' }
  try {
    const support = await VideoEncoder.isConfigSupported(vp9)
    if (support.supported) return { config: vp9, muxCodec: 'vp9' }
  } catch { /* unsupported */ }
  return null
}

async function pickAudioConfig(): Promise<{ config: AudioEncoderConfig; muxCodec: 'aac' | 'opus' } | null> {
  const candidates: Array<{ config: AudioEncoderConfig; muxCodec: 'aac' | 'opus' }> = [
    { config: { codec: 'mp4a.40.2', sampleRate: AUDIO_SAMPLE_RATE, numberOfChannels: 2, bitrate: 192_000 }, muxCodec: 'aac' },
    { config: { codec: 'opus', sampleRate: AUDIO_SAMPLE_RATE, numberOfChannels: 2, bitrate: 160_000 }, muxCodec: 'opus' },
  ]
  for (const candidate of candidates) {
    try {
      const support = await AudioEncoder.isConfigSupported(candidate.config)
      if (support.supported) return candidate
    } catch { /* try next */ }
  }
  return null
}

/** Renders the whole soundtrack (song + replay sound + cues) faster than real time. */
async function renderOfflineAudio(
  audioUrl: string | undefined,
  finalScore: number | null | undefined,
  timeline: Timeline,
  replayUrl: string | undefined,
): Promise<{ buffer: AudioBuffer; replayAudioMissing: boolean }> {
  const length = Math.ceil(timeline.total * AUDIO_SAMPLE_RATE)
  const ctx = new OfflineAudioContext(2, length, AUDIO_SAMPLE_RATE)

  const { music: compressor, sfx: sfxBus } = createOutputChain(ctx, ctx.destination)

  // The synthesized cues remain available when the host blocks CORS audio.
  const songBuffer = await decodeAudioFrom(ctx, audioUrl)
  if (songBuffer) scheduleSongClip(ctx, compressor, songBuffer, 0)

  let replayAudioMissing = false
  if (timeline.hasReplay) {
    const replayBuffer = await decodeAudioFrom(ctx, replayUrl)
    if (replayBuffer) scheduleReplayClip(ctx, compressor, replayBuffer, 0, timeline)
    else replayAudioMissing = Boolean(replayUrl)
  }

  for (const cue of buildTimelineCues(finalScore, timeline)) scheduleSoundCue(ctx, sfxBus, cue, cue.at)
  return { buffer: await ctx.startRendering(), replayAudioMissing }
}

async function exportExact(
  input: RenderInput,
  preset: ExportPreset,
  onProgress: (ratio: number) => void,
  signal?: AbortSignal,
): Promise<ExportResult | null> {
  if (
    typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined' ||
    typeof AudioEncoder === 'undefined' || typeof AudioData === 'undefined' ||
    typeof OfflineAudioContext === 'undefined'
  ) return null

  const video = await pickVideoConfig(preset)
  const audio = await pickAudioConfig()
  if (!video || !audio) return null

  const timeline = getTimeline(input.replay?.duration)
  const replayVideo = input.replay?.video ?? null
  const notes: string[] = []

  const canvas = document.createElement('canvas')
  canvas.width = preset.width
  canvas.height = preset.height
  const ctx = canvas.getContext('2d', { alpha: false })
  if (!ctx) throw new Error('No se pudo inicializar el lienzo de exportación.')

  const target = new ArrayBufferTarget()
  const muxer = new Muxer({
    target,
    video: { codec: video.muxCodec, width: preset.width, height: preset.height, frameRate: preset.fps },
    audio: { codec: audio.muxCodec, numberOfChannels: 2, sampleRate: AUDIO_SAMPLE_RATE },
    fastStart: 'in-memory',
    firstTimestampBehavior: 'offset',
  })

  let encodeError: Error | null = null
  const videoEncoder = new VideoEncoder({
    output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
    error: (e) => { encodeError = new Error(`Error del codificador de vídeo: ${e.message}`) },
  })
  const audioEncoder = new AudioEncoder({
    output: (chunk, meta) => muxer.addAudioChunk(chunk, meta),
    error: (e) => { encodeError = new Error(`Error del codificador de audio: ${e.message}`) },
  })
  videoEncoder.configure(video.config)
  audioEncoder.configure(audio.config)

  const closeEncoders = () => {
    if (videoEncoder.state !== 'closed') videoEncoder.close()
    if (audioEncoder.state !== 'closed') audioEncoder.close()
  }
  const checkAbort = () => {
    if (signal?.aborted) throw new Error('Exportación cancelada.')
    if (encodeError) throw encodeError
  }

  try {
    // 1) Audio: rendered offline, then encoded in small chunks.
    onProgress(0)
    const rendered = await renderOfflineAudio(input.audioUrl, input.selectedScore?.score, timeline, input.replay?.url)
    const audioBuffer = rendered.buffer
    if (rendered.replayAudioMissing) notes.push(REPLAY_AUDIO_NOTE)
    checkAbort()
    const channels = [audioBuffer.getChannelData(0), audioBuffer.getChannelData(audioBuffer.numberOfChannels > 1 ? 1 : 0)]
    const chunkFrames = 4800
    for (let offset = 0; offset < audioBuffer.length; offset += chunkFrames) {
      const frames = Math.min(chunkFrames, audioBuffer.length - offset)
      const planar = new Float32Array(frames * 2)
      planar.set(channels[0].subarray(offset, offset + frames), 0)
      planar.set(channels[1].subarray(offset, offset + frames), frames)
      const data = new AudioData({
        format: 'f32-planar',
        sampleRate: AUDIO_SAMPLE_RATE,
        numberOfFrames: frames,
        numberOfChannels: 2,
        timestamp: Math.round((offset / AUDIO_SAMPLE_RATE) * 1_000_000),
        data: planar,
      })
      audioEncoder.encode(data)
      data.close()
    }

    // 2) Video: frame N is always drawn at t = N / fps, whatever the render speed.
    const totalFrames = Math.max(1, Math.round(timeline.total * preset.fps))
    const frameDurationUs = 1_000_000 / preset.fps
    let lastYield = performance.now()
    // Fotogramas del replay: exactos por tiempo y, si el vídeo tiene menos FPS que la exportación,
    // mezclados con el siguiente (interpolación) para que el movimiento no vaya a saltos.
    let replayFrames: ExactReplayFrames | null = null
    let decoded: DecodeAheadReplay | null = null
    const frameInput: RenderInput = { ...input, replay: input.replay ? { ...input.replay, frame: null } : null }
    // Método por <video> con seeks (respaldo): exacto por tiempo, pero un seek puede caer en el fotograma anterior.
    const initSeekFrames = async () => {
      if (!replayVideo || !input.replay) return
      const grid = await detectFrameGrid(replayVideo).catch(() => null)
      checkAbort()
      // En vídeos de FPS variable (sin rejilla) se leen los tiempos exactos de cada fotograma del contenedor.
      let times = grid ? null : await loadFrameTimes(input.replay.url)
      if (times) {
        // Alinea los tiempos leídos del archivo con los que usa el <video> al hacer seek.
        times = alignFrameTimes(times, await measureFirstFrameTime(replayVideo).catch(() => null))
      }
      checkAbort()
      replayFrames = new ExactReplayFrames(replayVideo, input.replay.duration, grid, times)
    }
    if (replayVideo && input.replay && timeline.hasReplay) {
      // The soundtrack is mixed separately; the element is only a source of frames here.
      replayVideo.pause()
      replayVideo.muted = true
      // Preferido: decodificar el vídeo con WebCodecs y pedir cada fotograma por su tiempo exacto (sin seeks).
      if (input.replay.url) {
        try {
          const blob = await (await fetch(input.replay.url)).blob()
          decoded = await DecodeAheadReplay.create(blob)
          if (decoded) {
            const measured = await measureFirstFrameTime(replayVideo).catch(() => null)
            if (measured !== null) decoded.alignFirstFrame(measured)
          }
        } catch {
          decoded = null
        }
      }
      checkAbort()
      if (!decoded) await initSeekFrames()
    }
    const outputInterval = 1 / preset.fps
    for (let frame = 0; frame < totalFrames; frame++) {
      checkAbort()
      const frameTime = frame / preset.fps
      if ((decoded || replayFrames) && frameInput.replay) {
        const visible = frameTime >= timeline.replayStart && frameTime <= timeline.replayVisibleEnd + 0.05
        let prepared: ReplayFrame | null = null
        if (visible && decoded) {
          prepared = await decoded.frameForExport(frameTime - timeline.replayStart, outputInterval, REPLAY_FRAME_BLEND)
          if (!prepared && decoded.failed) {
            // El decodificador falló a mitad: se sigue con el método por <video>.
            decoded.dispose()
            decoded = null
            await initSeekFrames()
          }
        }
        if (visible && !decoded && replayFrames) prepared = await (replayFrames as ExactReplayFrames).prepare(frameTime - timeline.replayStart, outputInterval)
        frameInput.replay.frame = visible ? prepared : null
      }
      checkAbort()
      renderFrame(ctx, frameInput, frameTime, preset.width, preset.height)

      const videoFrame = new VideoFrame(canvas, {
        timestamp: Math.round(frame * frameDurationUs),
        duration: Math.round(frameDurationUs),
      })
      videoEncoder.encode(videoFrame, { keyFrame: frame % preset.fps === 0 })
      videoFrame.close()

      // Backpressure: never let the encoder queue (raw frames in memory) grow unbounded.
      while (videoEncoder.encodeQueueSize > 6) {
        checkAbort()
        await new Promise((resolve) => setTimeout(resolve, 2))
      }

      onProgress(Math.min(0.97, ((frame + 1) / totalFrames) * 0.97))
      if (performance.now() - lastYield > 40) {
        await yieldToBrowser()
        lastYield = performance.now()
      }
    }

    (decoded as DecodeAheadReplay | null)?.dispose()

    const stall = <T,>(p: Promise<T>) => Promise.race([
      p,
      new Promise<T>((_, reject) => setTimeout(() => reject(new Error('El codificador no respondió.')), 30_000)),
    ])
    await stall(videoEncoder.flush())
    await stall(audioEncoder.flush())
    checkAbort()
    muxer.finalize()
  } finally {
    closeEncoders()
    canvas.width = 0
    canvas.height = 0
  }
  await new Promise((resolve) => setTimeout(resolve, 150))
  onProgress(1)

  return {
    blob: new Blob([target.buffer], { type: 'video/mp4' }),
    extension: 'mp4',
    mimeType: 'video/mp4',
    mode: 'exact',
    notes,
  }
}

export async function exportIntroVideo(
  input: RenderInput,
  preset: ExportPreset,
  onProgress: (ratio: number) => void,
  signal?: AbortSignal,
): Promise<ExportResult> {
  // Preferred: frame-exact export, so the chosen FPS is the FPS of the file.
  try {
    const exact = await exportExact(input, preset, onProgress, signal)
    if (exact) return exact
  } catch (error) {
    if (signal?.aborted || (error instanceof Error && error.message === 'Exportación cancelada.')) throw error
    console.warn('Exportación exacta no disponible, usando grabación en tiempo real:', error)
  }
  return exportRealtime(input, preset, onProgress, signal)
}
