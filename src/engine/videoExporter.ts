import { renderFrame, TOTAL_DURATION, type RenderInput } from './cinematicRenderer'
import { ArrayBufferTarget, Muxer } from 'mp4-muxer'
import { buildTimelineCues, scheduleSoundCue } from './audioCues'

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
}

interface ExportAudioMix {
  stream: MediaStream
  start: () => number
  getCurrentTime: () => number
  close: () => Promise<void>
}

const MAP_AUDIO_START = 5.35
const MAP_AUDIO_FADE_START = 10.2
const MAP_AUDIO_FADE_END = 10.95

async function createExportAudioMix(audioUrl?: string, finalScore?: number | null): Promise<ExportAudioMix | null> {
  if (typeof window.AudioContext === 'undefined') return null

  let audioContext: AudioContext
  try {
    audioContext = new AudioContext()
    await audioContext.resume()
  } catch {
    return null
  }

  const destination = audioContext.createMediaStreamDestination()
  const compressor = audioContext.createDynamicsCompressor()
  compressor.threshold.value = -18
  compressor.knee.value = 16
  compressor.ratio.value = 3.5
  compressor.attack.value = 0.006
  compressor.release.value = 0.18
  const master = audioContext.createGain()
  master.gain.value = 1.0
  compressor.connect(master)
  master.connect(destination)

  let songBuffer: AudioBuffer | null = null
  if (audioUrl) {
    try {
      const response = await fetch(audioUrl, { mode: 'cors' })
      if (response.ok) songBuffer = await audioContext.decodeAudioData(await response.arrayBuffer())
    } catch {
      // The synthesized cues remain available when the preview host blocks CORS audio.
    }
  }

  const cues = buildTimelineCues(finalScore)
  const start = () => {
    const origin = audioContext.currentTime + 0.08

    if (songBuffer) {
      const source = audioContext.createBufferSource()
      const volume = audioContext.createGain()
      const clipDuration = Math.max(0, Math.min(songBuffer.duration, TOTAL_DURATION - MAP_AUDIO_START))
      if (clipDuration > 0) {
        const clipStart = origin + MAP_AUDIO_START
        const clipEnd = clipStart + clipDuration
        const fadeStart = origin + MAP_AUDIO_FADE_START
        source.buffer = songBuffer
        volume.gain.setValueAtTime(0.0001, clipStart)
        volume.gain.linearRampToValueAtTime(0.20, clipStart + Math.min(0.45, clipDuration * 0.5))
        if (clipEnd > fadeStart) {
          const fadeEnd = Math.min(clipEnd, origin + MAP_AUDIO_FADE_END)
          if (fadeEnd > fadeStart) {
            volume.gain.setValueAtTime(0.20, Math.max(clipStart + 0.46, fadeStart))
            volume.gain.linearRampToValueAtTime(0.0001, fadeEnd)
          }
        }
        source.connect(volume)
        volume.connect(compressor)
        source.start(clipStart, 0, clipDuration)
      }
    }

    for (const cue of cues) scheduleSoundCue(audioContext, compressor, cue, origin + cue.at)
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
  let sizeDelta = 0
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

  const audioMix = await createExportAudioMix(input.audioUrl, input.selectedScore?.score)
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

  const totalFrames = Math.max(1, Math.round(TOTAL_DURATION * preset.fps))
  const frameDuration = 1 / preset.fps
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

      const visualTime = Math.min(TOTAL_DURATION - frameDuration, Math.max(target, now))
      renderFrame(ctx, input, visualTime, preset.width, preset.height)
      if (videoTrack?.requestFrame) videoTrack.requestFrame()
      frame++
      onProgress(frame / totalFrames)
    }

    // Keep the recorder alive beyond the final requested frame. The extra
    // quarter-second gives MediaRecorder time to timestamp and flush the last
    // frame/audio packet; it prevents high-FPS exports ending on an early
    // cluster boundary in some browsers.
    const minimumEnd = TOTAL_DURATION + 0.25
    let tail = minimumEnd - elapsed()
    while (tail > 0.002) {
      await wait(Math.min(25, Math.max(1, tail * 1000)))
      if (signal?.aborted) throw new Error('Exportación cancelada.')
      tail = minimumEnd - elapsed()
    }
  } catch (error) {
    if (recorder.state !== 'inactive') recorder.stop()
    await stopped
    recordingStream.getTracks().forEach((track) => track.stop())
    await audioMix?.close()
    throw error
  } finally {
    if (recorder.state !== 'inactive') recorder.stop()
  }

  await stopped
  recordingStream.getTracks().forEach((track) => track.stop())
  await audioMix?.close()
  onProgress(1)

  const finalType = mimeType || (extension === 'mp4' ? 'video/mp4' : 'video/webm')
  const recordedBlob = new Blob(chunks, { type: finalType })
  const finalizedBlob = extension === 'webm'
    ? await addWebmDuration(recordedBlob, TOTAL_DURATION)
    : recordedBlob
  return { blob: finalizedBlob, extension, mimeType: finalType, mode: 'realtime' }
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

/** Renders the whole soundtrack (song + cues) faster than real time. */
async function renderOfflineAudio(audioUrl: string | undefined, finalScore: number | null | undefined): Promise<AudioBuffer> {
  const length = Math.ceil(TOTAL_DURATION * AUDIO_SAMPLE_RATE)
  const ctx = new OfflineAudioContext(2, length, AUDIO_SAMPLE_RATE)

  const compressor = ctx.createDynamicsCompressor()
  compressor.threshold.value = -18
  compressor.knee.value = 16
  compressor.ratio.value = 3.5
  compressor.attack.value = 0.006
  compressor.release.value = 0.18
  const master = ctx.createGain()
  master.gain.value = 1.0
  compressor.connect(master)
  master.connect(ctx.destination)

  if (audioUrl) {
    try {
      const response = await fetch(audioUrl, { mode: 'cors' })
      if (response.ok) {
        const songBuffer = await ctx.decodeAudioData(await response.arrayBuffer())
        const clipDuration = Math.max(0, Math.min(songBuffer.duration, TOTAL_DURATION - MAP_AUDIO_START))
        if (clipDuration > 0) {
          const source = ctx.createBufferSource()
          const volume = ctx.createGain()
          source.buffer = songBuffer
          const clipStart = MAP_AUDIO_START
          const clipEnd = clipStart + clipDuration
          volume.gain.setValueAtTime(0.0001, clipStart)
          volume.gain.linearRampToValueAtTime(0.20, clipStart + Math.min(0.45, clipDuration * 0.5))
          if (clipEnd > MAP_AUDIO_FADE_START) {
            const fadeEnd = Math.min(clipEnd, MAP_AUDIO_FADE_END)
            if (fadeEnd > MAP_AUDIO_FADE_START) {
              volume.gain.setValueAtTime(0.20, Math.max(clipStart + 0.46, MAP_AUDIO_FADE_START))
              volume.gain.linearRampToValueAtTime(0.0001, fadeEnd)
            }
          }
          source.connect(volume)
          volume.connect(compressor)
          source.start(clipStart, 0, clipDuration)
        }
      }
    } catch {
      // The synthesized cues remain available when the host blocks CORS audio.
    }
  }

  for (const cue of buildTimelineCues(finalScore)) scheduleSoundCue(ctx, compressor, cue, cue.at)
  return ctx.startRendering()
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
    const audioBuffer = await renderOfflineAudio(input.audioUrl, input.selectedScore?.score)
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
    const totalFrames = Math.max(1, Math.round(TOTAL_DURATION * preset.fps))
    const frameDurationUs = 1_000_000 / preset.fps
    let lastYield = performance.now()
    for (let frame = 0; frame < totalFrames; frame++) {
      checkAbort()
      renderFrame(ctx, input, frame / preset.fps, preset.width, preset.height)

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
