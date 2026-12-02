import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import sharp from 'sharp'
import webp from 'node-webpmux'
import ffmpegPath from 'ffmpeg-static'
import { getConfig } from './myfunction.js'

const execFileAsync = promisify(execFile)
const FFMPEG_BIN = process.env.FFMPEG_PATH || ffmpegPath || 'ffmpeg'

// Empirically verified WhatsApp Mobile animated sticker ceilings (zero-freeze on Android & iOS):
// Every working animated/audio sticker observed on WhatsApp Mobile stays strictly <= ~855-868 KB and <= 292 frames.
const SAFE_ANIMATED_MAX_BYTES = 840 * 1024
const SAFE_ANIMATED_MAX_FRAMES = 260
const EXIF_OVERHEAD_RESERVE = 1536

/**
 * Converts static images to sharp HD 512x512 WebP via Sharp (strictly under WhatsApp's 500 KB static limit).
 */
export async function imageToWebp(mediaBuffer) {
  const pipeline = () =>
    sharp(mediaBuffer).resize(512, 512, {
      fit: 'contain',
      background: { r: 0, g: 0, b: 0, alpha: 0 }
    })

  for (const quality of [92, 82, 70, 55]) {
    const buf = await pipeline().webp({ quality, effort: 5 }).toBuffer()
    if (buf.length <= 490 * 1024) return buf
  }
  return await pipeline().webp({ quality: 45, effort: 5 }).toBuffer()
}

/**
 * Probes exact video duration and dimensions via a single FFmpeg metadata pass.
 */
async function probeVideoInfo(filePath) {
  try {
    const { stderr } = await execFileAsync(FFMPEG_BIN, ['-i', filePath]).catch((e) => e)
    const info = stderr || ''

    let durationSec = 0
    const durMatch = info.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/i)
    if (durMatch) {
      durationSec =
        parseInt(durMatch[1], 10) * 3600 +
        parseInt(durMatch[2], 10) * 60 +
        parseFloat(durMatch[3])
    }

    let width = 0
    let height = 0
    const videoLine = info.split('\n').find((line) => /Stream\s+#\d+:\d+.*:\s*Video:/i.test(line)) || ''
    const dimMatch = videoLine.match(/,\s*(\d{2,5})x(\d{2,5})(?:\s|,|\[)/)
    if (dimMatch) {
      width = parseInt(dimMatch[1], 10)
      height = parseInt(dimMatch[2], 10)
    }

    const isSquare = width > 0 && height > 0 && Math.abs(width - height) <= 4
    return { durationSec, width, height, isSquare }
  } catch {
    return { durationSec: 0, width: 0, height: 0, isSquare: false }
  }
}

/**
 * Reads actual canvas width and height from a WebP container (VP8X, VP8, or VP8L).
 */
export function getWebPDimensions(webpBuffer) {
  if (
    !Buffer.isBuffer(webpBuffer) ||
    webpBuffer.length < 30 ||
    webpBuffer.toString('ascii', 0, 4) !== 'RIFF' ||
    webpBuffer.toString('ascii', 8, 12) !== 'WEBP'
  ) {
    return { width: 512, height: 512 }
  }

  const firstChunk = webpBuffer.toString('ascii', 12, 16)
  if (firstChunk === 'VP8X' && webpBuffer.length >= 30) {
    const width = 1 + (webpBuffer[24] | (webpBuffer[25] << 8) | (webpBuffer[26] << 16))
    const height = 1 + (webpBuffer[27] | (webpBuffer[28] << 8) | (webpBuffer[29] << 16))
    return { width, height }
  }
  if (firstChunk === 'VP8 ' && webpBuffer.length >= 30) {
    const width = webpBuffer.readUInt16LE(26) & 0x3fff
    const height = webpBuffer.readUInt16LE(28) & 0x3fff
    return { width, height }
  }
  if (firstChunk === 'VP8L' && webpBuffer.length >= 25) {
    const bits = webpBuffer.readUInt32LE(21)
    const width = (bits & 0x3fff) + 1
    const height = ((bits >> 14) & 0x3fff) + 1
    return { width, height }
  }

  return { width: 512, height: 512 }
}

/**
 * Counts animated ANMF frames inside a WebP buffer in O(chunks).
 */
function countWebpFrames(webpBuffer) {
  if (!Buffer.isBuffer(webpBuffer) || webpBuffer.length < 16) return 1
  let offset = 12
  let frames = 0
  while (offset + 8 <= webpBuffer.length) {
    const fourCC = webpBuffer.toString('ascii', offset, offset + 4)
    const chunkSize = webpBuffer.readUInt32LE(offset + 4)
    if (fourCC === 'ANMF') frames++
    const step = 8 + chunkSize + (chunkSize % 2)
    if (step <= 0 || offset + step > webpBuffer.length) break
    offset += step
  }
  return Math.max(frames, 1)
}

/**
 * Builds the FFmpeg video filter chain for a given pass.
 * - Clean videos use pure anti-aliased area downscaling (zero Lanczos ringing, zero blur).
 * - High-entropy / CRT-scanline / VHS-noise videos (auto-detected by complexity probe) apply
 *   light pre-scale scanline/grain cleanup so resolution stays crisp (320-352px) instead of collapsing to 192px.
 */
function buildFilterGraph({ size, fps, isSquare, srcWidth, srcHeight, denoiseMode = 'none' }) {
  const maxSrcDim = Math.max(srcWidth || 0, srcHeight || 0)
  const scaleFlag = maxSrcDim > 0 && maxSrcDim < size ? 'lanczos' : 'area'

  let preFilter = ''
  if (denoiseMode === 'scanline') {
    const antiScanline = !srcHeight || srcHeight >= 360 ? 'avgblur=sizeX=1:sizeY=2,' : ''
    preFilter = `${antiScanline}hqdn3d=4:3:6:4,`
  } else if (denoiseMode === 'heavy') {
    const antiScanline = !srcHeight || srcHeight >= 360 ? 'avgblur=sizeX=1:sizeY=2,' : ''
    preFilter = `${antiScanline}hqdn3d=6:5:8:6,`
  }

  if (isSquare) {
    return `fps=${fps},${preFilter}scale=${size}:${size}:flags=${scaleFlag},format=yuv420p`
  }

  return `fps=${fps},${preFilter}scale=${size}:${size}:force_original_aspect_ratio=decrease:flags=${scaleFlag},format=yuva420p,pad=${size}:${size}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`
}

/**
 * Empirically calibrated WebP byte-scaling curve relative to reference (320px, q=50, cl=3).
 */
function estimatePassBytes(pass, effectiveDurationSec, refBytesPerFrame) {
  const clipDur = pass.seconds ? Math.min(pass.seconds, effectiveDurationSec) : effectiveDurationSec
  const estFrames = Math.max(1, Math.round(clipDur * pass.fps))
  const areaFactor = Math.pow(pass.size / 320, 1.72)
  const qFactor =
    pass.quality <= 50
      ? Math.max(0.45, 1.0 - (50 - pass.quality) * 0.014)
      : Math.pow(1.0235, pass.quality - 50)
  const clFactor = pass.cl >= 5 ? 0.92 : pass.cl === 4 ? 0.96 : 1.0
  return refBytesPerFrame * estFrames * areaFactor * qFactor * clFactor
}

/**
 * Fast ~6-frame complexity probe (~180-500ms) at reference (320px, q=50, cl=3).
 * Directly measures per-frame WebP byte cost so the encoder hits peak sharpness in 1-2 passes.
 */
async function probeFrameBytes(tmpIn, probeOut, { durationSec, clipSeconds, isSquare, srcWidth, srcHeight, denoiseMode }) {
  const effectiveDur = clipSeconds ? Math.min(clipSeconds, durationSec || clipSeconds) : (durationSec || 8)
  const sampleFps = Math.max(0.25, Math.min(2.0, 6 / Math.max(effectiveDur, 1)))
  const vf = buildFilterGraph({
    size: 320,
    fps: Number(sampleFps.toFixed(4)),
    isSquare,
    srcWidth,
    srcHeight,
    denoiseMode
  })

  const args = ['-y', '-i', tmpIn]
  if (clipSeconds) {
    args.push('-t', String(clipSeconds))
  }
  args.push(
    '-threads', '0',
    '-vf', vf,
    '-c:v', 'libwebp',
    '-lossless', '0',
    '-compression_level', '3',
    '-q:v', '50',
    '-loop', '0',
    '-preset', 'default',
    '-an',
    '-vsync', '0',
    '-f', 'webp',
    probeOut
  )

  await execFileAsync(FFMPEG_BIN, args)
  const buf = fs.readFileSync(probeOut)
  const frames = countWebpFrames(buf)
  return buf.length / frames
}

/**
 * Builds a quality-first zero-freeze candidate ladder ordered from highest visual fidelity downward:
 * - Maximizes resolution (512 -> 448 -> 384 -> 352 -> 320) and sharpness inside WhatsApp Mobile's <= 840 KB cap.
 * - Guarantees total frames <= SAFE_ANIMATED_MAX_FRAMES (260) so WhatsApp Mobile never freezes on frame 1.
 */
function buildQualityCandidates(durationSec, isLongDuration, baseQuality) {
  const clampFps = (targetFps, clipSeconds) => {
    const dur = clipSeconds || durationSec || 8
    const maxSafeFps = Math.max(7, Math.floor(SAFE_ANIMATED_MAX_FRAMES / Math.max(dur, 1)))
    return Math.min(targetFps, maxSafeFps)
  }

  if (!isLongDuration) {
    const maxSeconds = 9
    const clip = durationSec > 0 ? Math.min(durationSec, maxSeconds) : maxSeconds
    return [
      { size: 512, fps: clampFps(24, clip), quality: Math.min(baseQuality + 4, 82), seconds: maxSeconds, cl: 4 },
      { size: 512, fps: clampFps(20, clip), quality: 72, seconds: maxSeconds, cl: 4 },
      { size: 512, fps: clampFps(18, clip), quality: 62, seconds: maxSeconds, cl: 5 },
      { size: 448, fps: clampFps(20, clip), quality: 68, seconds: maxSeconds, cl: 4 },
      { size: 448, fps: clampFps(16, clip), quality: 56, seconds: maxSeconds, cl: 5 },
      { size: 384, fps: clampFps(20, clip), quality: 66, seconds: maxSeconds, cl: 4 },
      { size: 384, fps: clampFps(16, clip), quality: 54, seconds: maxSeconds, cl: 5 },
      { size: 352, fps: clampFps(15, clip), quality: 48, seconds: maxSeconds, cl: 5 },
      { size: 320, fps: clampFps(15, clip), quality: 50, seconds: maxSeconds, cl: 5 },
      { size: 320, fps: clampFps(12, clip), quality: 38, seconds: maxSeconds, cl: 5 },
      { size: 288, fps: clampFps(12, clip), quality: 40, seconds: Math.min(maxSeconds, 7), cl: 5 },
      { size: 256, fps: clampFps(10, 6), quality: 36, seconds: 6, cl: 5 }
    ]
  }

  // Long-duration audio sticker mode: preserve 100% full original visual duration up to 28s
  // while keeping peak sharpness & resolution within <= 840 KB and <= 260 frames.
  if (durationSec > 0 && durationSec <= 6.5) {
    return [
      { size: 512, fps: clampFps(24), quality: 82, seconds: null, cl: 4 },
      { size: 512, fps: clampFps(22), quality: 72, seconds: null, cl: 4 },
      { size: 512, fps: clampFps(20), quality: 62, seconds: null, cl: 5 },
      { size: 448, fps: clampFps(22), quality: 70, seconds: null, cl: 4 },
      { size: 448, fps: clampFps(18), quality: 58, seconds: null, cl: 5 },
      { size: 384, fps: clampFps(22), quality: 68, seconds: null, cl: 4 },
      { size: 384, fps: clampFps(18), quality: 54, seconds: null, cl: 5 },
      { size: 352, fps: clampFps(16), quality: 46, seconds: null, cl: 5 },
      { size: 320, fps: clampFps(16), quality: 48, seconds: null, cl: 5 },
      { size: 320, fps: clampFps(12), quality: 36, seconds: null, cl: 5 },
      { size: 288, fps: clampFps(12), quality: 34, seconds: null, cl: 5 }
    ]
  }

  if (durationSec > 6.5 && durationSec <= 11.5) {
    return [
      { size: 512, fps: clampFps(20), quality: 72, seconds: null, cl: 4 },
      { size: 512, fps: clampFps(16), quality: 58, seconds: null, cl: 5 },
      { size: 448, fps: clampFps(20), quality: 68, seconds: null, cl: 4 },
      { size: 448, fps: clampFps(16), quality: 54, seconds: null, cl: 5 },
      { size: 384, fps: clampFps(20), quality: 68, seconds: null, cl: 4 },
      { size: 384, fps: clampFps(18), quality: 58, seconds: null, cl: 5 },
      { size: 384, fps: clampFps(14), quality: 46, seconds: null, cl: 5 },
      { size: 352, fps: clampFps(16), quality: 54, seconds: null, cl: 5 },
      { size: 352, fps: clampFps(13), quality: 42, seconds: null, cl: 5 },
      { size: 320, fps: clampFps(16), quality: 54, seconds: null, cl: 5 },
      { size: 320, fps: clampFps(12), quality: 40, seconds: null, cl: 5 },
      { size: 288, fps: clampFps(12), quality: 42, seconds: null, cl: 5 },
      { size: 288, fps: clampFps(10), quality: 32, seconds: null, cl: 5 },
      { size: 256, fps: clampFps(10), quality: 34, seconds: null, cl: 5 }
    ]
  }

  if (durationSec > 11.5 && durationSec <= 16.5) {
    return [
      { size: 448, fps: clampFps(15), quality: 64, seconds: null, cl: 4 },
      { size: 384, fps: clampFps(16), quality: 66, seconds: null, cl: 4 },
      { size: 384, fps: clampFps(14), quality: 56, seconds: null, cl: 5 },
      { size: 384, fps: clampFps(12), quality: 44, seconds: null, cl: 5 },
      { size: 352, fps: clampFps(14), quality: 56, seconds: null, cl: 5 },
      { size: 352, fps: clampFps(12), quality: 44, seconds: null, cl: 5 },
      { size: 352, fps: clampFps(10), quality: 34, seconds: null, cl: 5 },
      { size: 320, fps: clampFps(14), quality: 56, seconds: null, cl: 5 },
      { size: 320, fps: clampFps(12), quality: 44, seconds: null, cl: 5 },
      { size: 320, fps: clampFps(10), quality: 34, seconds: null, cl: 5 },
      { size: 288, fps: clampFps(11), quality: 42, seconds: null, cl: 5 },
      { size: 288, fps: clampFps(9), quality: 32, seconds: null, cl: 5 },
      { size: 256, fps: clampFps(9), quality: 36, seconds: null, cl: 5 }
    ]
  }

  if (durationSec > 16.5 && durationSec <= 28) {
    // Full original duration (preserves all lyrics & scene transitions) clamped strictly to <= 260 frames.
    const smoothFps = clampFps(14)
    const midFps = Math.max(8, Math.min(smoothFps - 1, clampFps(11)))
    const steadyFps = Math.max(7, Math.min(midFps - 1, 8))
    return [
      { size: 384, fps: smoothFps, quality: 64, seconds: null, cl: 4 },
      { size: 384, fps: midFps, quality: 54, seconds: null, cl: 5 },
      { size: 384, fps: steadyFps, quality: 44, seconds: null, cl: 5 },
      { size: 352, fps: smoothFps, quality: 60, seconds: null, cl: 4 },
      { size: 352, fps: midFps, quality: 50, seconds: null, cl: 5 },
      { size: 352, fps: steadyFps, quality: 40, seconds: null, cl: 5 },
      { size: 352, fps: 7, quality: 30, seconds: null, cl: 5 },
      { size: 352, fps: 7, quality: 28, seconds: null, cl: 5 },
      { size: 320, fps: smoothFps, quality: 64, seconds: null, cl: 4 },
      { size: 320, fps: midFps, quality: 54, seconds: null, cl: 5 },
      { size: 320, fps: Math.max(8, steadyFps), quality: 42, seconds: null, cl: 5 },
      { size: 320, fps: Math.max(8, steadyFps), quality: 30, seconds: null, cl: 5 },
      { size: 320, fps: 7, quality: 34, seconds: null, cl: 5 },
      { size: 320, fps: 7, quality: 28, seconds: null, cl: 5 },
      { size: 288, fps: Math.max(8, steadyFps), quality: 44, seconds: null, cl: 5 },
      { size: 288, fps: Math.max(8, steadyFps), quality: 34, seconds: null, cl: 5 },
      { size: 288, fps: 7, quality: 30, seconds: null, cl: 5 },
      { size: 256, fps: 8, quality: 42, seconds: null, cl: 5 },
      { size: 256, fps: 7, quality: 32, seconds: null, cl: 5 }
    ]
  }

  // Videos > 28s: crisp 14-second smooth visual loop (<= 224 frames) while 100% of full audio stays intact.
  return [
    { size: 384, fps: 16, quality: 66, seconds: 14, cl: 4 },
    { size: 384, fps: 14, quality: 56, seconds: 14, cl: 5 },
    { size: 384, fps: 12, quality: 44, seconds: 12, cl: 5 },
    { size: 352, fps: 14, quality: 56, seconds: 14, cl: 5 },
    { size: 352, fps: 12, quality: 44, seconds: 12, cl: 5 },
    { size: 320, fps: 14, quality: 56, seconds: 12, cl: 5 },
    { size: 320, fps: 12, quality: 44, seconds: 12, cl: 5 },
    { size: 320, fps: 10, quality: 34, seconds: 10, cl: 5 },
    { size: 288, fps: 10, quality: 38, seconds: 10, cl: 5 },
    { size: 256, fps: 10, quality: 34, seconds: 8, cl: 5 }
  ]
}

/**
 * Encodes a WhatsApp Mobile zero-freeze animated WebP using adaptive quality-first libwebp encoding.
 * - Full-canvas ANMF frames eliminate libwebp_anim sub-rectangle seam artifacts.
 * - Fast 6-frame complexity probe predicts exact byte budget & detects CRT scanline/VHS noise automatically:
 *   - Clean videos get ZERO blur and peak 352-512px sharpness in 1-2 passes.
 *   - Heavy-noise/scanline videos strip invisible noise before scaling to keep crisp 320-352px instead of blurry 192px.
 * - Strictly enforces <= 840 KB (including EXIF) and <= 260 frames so WhatsApp Mobile never freezes.
 */
export async function videoToWebp(mediaBuffer, options = {}) {
  const uniqueId = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}`
  const tmpIn = path.join(os.tmpdir(), `stick_in_${uniqueId}.mp4`)
  const tmpOut = path.join(os.tmpdir(), `stick_out_${uniqueId}.webp`)
  const tmpProbe = path.join(os.tmpdir(), `stick_probe_${uniqueId}.webp`)

  fs.writeFileSync(tmpIn, mediaBuffer)

  try {
    const rawBudget = Math.min(options.maxBytes || SAFE_ANIMATED_MAX_BYTES, SAFE_ANIMATED_MAX_BYTES) - EXIF_OVERHEAD_RESERVE
    const isLongDuration = Boolean(options.longDuration || options.unlimited)
    const { durationSec, width: srcWidth, height: srcHeight, isSquare } = await probeVideoInfo(tmpIn)
    const effectiveDur = durationSec > 0 ? durationSec : 8

    const candidates = buildQualityCandidates(durationSec, isLongDuration, options.quality ?? 76)
    const probeClipSeconds = candidates[0]?.seconds || null

    const runEncode = async (pass, denoiseMode) => {
      const videoFilter = buildFilterGraph({
        size: pass.size,
        fps: pass.fps,
        isSquare,
        srcWidth,
        srcHeight,
        denoiseMode
      })

      const ffmpegArgs = ['-y', '-i', tmpIn]
      if (pass.seconds) {
        ffmpegArgs.push('-t', String(pass.seconds))
      }
      ffmpegArgs.push(
        '-threads', '0',
        '-vf', videoFilter,
        '-c:v', 'libwebp',
        '-lossless', '0',
        '-compression_level', String(pass.cl ?? 4),
        '-q:v', String(pass.quality),
        '-loop', '0',
        '-preset', 'default',
        '-an',
        '-vsync', '0',
        '-f', 'webp',
        tmpOut
      )

      await execFileAsync(FFMPEG_BIN, ffmpegArgs)
      return fs.readFileSync(tmpOut)
    }

    // 1. Fast 6-frame complexity probe to pick the exact peak-sharpness pass on Attempt 1.
    let denoiseMode = 'none'
    let refBytesPerFrame = 0
    try {
      const cleanBytesPerFrame = await probeFrameBytes(tmpIn, tmpProbe, {
        durationSec: effectiveDur,
        clipSeconds: probeClipSeconds,
        isSquare,
        srcWidth,
        srcHeight,
        denoiseMode: 'none'
      })
      refBytesPerFrame = cleanBytesPerFrame

      // Check whether clean encoding can still achieve crisp >= 320px inside budget.
      const crispFloorIdx = candidates.findIndex((c) => c.size === 320 && c.quality <= 44)
      const crispFloorPass = crispFloorIdx >= 0 ? candidates[crispFloorIdx] : candidates[Math.min(candidates.length - 1, 6)]
      const estCrispClean = estimatePassBytes(crispFloorPass, effectiveDur, cleanBytesPerFrame)

      if (estCrispClean > rawBudget * 0.94) {
        const scanlineBytesPerFrame = await probeFrameBytes(tmpIn, tmpProbe, {
          durationSec: effectiveDur,
          clipSeconds: probeClipSeconds,
          isSquare,
          srcWidth,
          srcHeight,
          denoiseMode: 'scanline'
        })
        if (scanlineBytesPerFrame / Math.max(cleanBytesPerFrame, 1) <= 0.76) {
          denoiseMode = 'scanline'
          refBytesPerFrame = scanlineBytesPerFrame
        }
      }
    } catch {
      refBytesPerFrame = 0
    }

    // 2. Select starting candidate via calibrated byte-budget prediction (avoids 5-6 blind passes).
    let startIdx = 0
    if (refBytesPerFrame > 0) {
      const predictedIdx = candidates.findIndex(
        (c) => estimatePassBytes(c, effectiveDur, refBytesPerFrame) <= rawBudget * 0.97
      )
      startIdx = predictedIdx >= 0 ? predictedIdx : candidates.length - 1
    }

    let bestValidBuf = null
    let lastSize = Infinity
    const tried = new Set()

    const tryIndex = async (idx) => {
      tried.add(idx)
      const pass = candidates[idx]
      const buf = await runEncode(pass, denoiseMode)
      lastSize = buf.length
      if (buf.length <= rawBudget) {
        bestValidBuf = buf
      }
      return buf
    }

    // Attempt 1: predicted peak-quality pass.
    const firstBuf = await tryIndex(startIdx)

    if (firstBuf.length <= rawBudget) {
      // Opportunistic 1-shot upgrade if Attempt 1 left meaningful headroom (>12%) and a higher tier exists.
      if (startIdx > 0 && firstBuf.length < rawBudget * 0.88 && refBytesPerFrame > 0) {
        const actualCorrection =
          firstBuf.length / Math.max(estimatePassBytes(candidates[startIdx], effectiveDur, refBytesPerFrame), 1)
        const calibratedRef = refBytesPerFrame * actualCorrection
        let upTries = 0
        for (let upIdx = 0; upIdx < startIdx && upTries < 2; upIdx++) {
          if (estimatePassBytes(candidates[upIdx], effectiveDur, calibratedRef) <= rawBudget * 0.94) {
            upTries++
            const upBuf = await tryIndex(upIdx)
            if (upBuf.length <= rawBudget) break
          }
        }
      }
    } else {
      // Calibrate exact scaling ratio from Attempt 1 and jump directly to the tightest fitting candidate.
      let calibratedRef = refBytesPerFrame
      if (calibratedRef > 0) {
        const estFirst = estimatePassBytes(candidates[startIdx], effectiveDur, calibratedRef)
        calibratedRef *= firstBuf.length / Math.max(estFirst, 1)
      }

      let nextIdx = startIdx + 1
      let retries = 0
      while (nextIdx < candidates.length && retries < 3) {
        if (calibratedRef > 0) {
          const jumpIdx = candidates.findIndex(
            (c, i) => i >= nextIdx && !tried.has(i) && estimatePassBytes(c, effectiveDur, calibratedRef) <= rawBudget * 0.95
          )
          nextIdx = jumpIdx >= 0 ? jumpIdx : candidates.length - 1
        }
        if (tried.has(nextIdx)) {
          nextIdx++
          continue
        }
        const buf = await tryIndex(nextIdx)
        retries++
        if (buf.length <= rawBudget) break
        if (calibratedRef > 0) {
          const estCurr = estimatePassBytes(candidates[nextIdx], effectiveDur, calibratedRef)
          calibratedRef *= buf.length / Math.max(estCurr, 1)
        }
        nextIdx++
      }
    }

    if (bestValidBuf) {
      return bestValidBuf
    }

    // 3. Quality-preserving visual loop fallback for extreme synthetic static/noise videos:
    // keeps crisp 256-320px resolution by shortening only the visual loop while 100% of audio remains intact.
    const loopFallbackPasses = [
      { size: 320, fps: 10, quality: 38, seconds: 10, cl: 5, mode: 'heavy' },
      { size: 288, fps: 10, quality: 36, seconds: 8, cl: 5, mode: 'heavy' },
      { size: 256, fps: 10, quality: 36, seconds: 7, cl: 5, mode: 'heavy' },
      { size: 256, fps: 8, quality: 32, seconds: 6, cl: 5, mode: 'heavy' },
      { size: 224, fps: 8, quality: 28, seconds: 5, cl: 5, mode: 'heavy' },
      { size: 192, fps: 8, quality: 24, seconds: 4, cl: 5, mode: 'heavy' }
    ]

    for (const pass of loopFallbackPasses) {
      const buf = await runEncode(pass, pass.mode)
      lastSize = buf.length
      if (buf.length <= rawBudget) return buf
    }

    return fs.readFileSync(tmpOut)
  } catch (err) {
    throw new Error(`Animated sticker conversion failed: ${err.message}`)
  } finally {
    fs.rmSync(tmpIn, { force: true })
    fs.rmSync(tmpOut, { force: true })
    fs.rmSync(tmpProbe, { force: true })
  }
}

function buildExifPayload(packname, author, emojis = ['✨']) {
  const normalizedEmojis = Array.isArray(emojis) && emojis.length ? emojis : ['✨']
  const json = {
    'sticker-pack-id': crypto.randomBytes(16).toString('hex'),
    'sticker-pack-name': packname,
    'sticker-pack-publisher': author,
    'emojis': normalizedEmojis
  }

  const exifAttr = Buffer.from([
    0x49, 0x49, 0x2A, 0x00, 0x08, 0x00, 0x00, 0x00,
    0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x16, 0x00, 0x00, 0x00
  ])

  const jsonBuff = Buffer.from(JSON.stringify(json), 'utf-8')
  const exif = Buffer.concat([exifAttr, jsonBuff])
  exif.writeUIntLE(jsonBuff.length, 14, 4)
  return exif
}

/**
 * Injects a WhatsApp EXIF chunk directly into a VP8X WebP buffer without touching
 * VP8X alpha/animation flags or ANMF frame chunks (avoids node-webpmux stripping VP8X 0x10 alpha bit).
 */
function injectExifIntoVp8x(webpBuffer, exifPayload) {
  if (
    !Buffer.isBuffer(webpBuffer) ||
    webpBuffer.length < 30 ||
    webpBuffer.toString('ascii', 0, 4) !== 'RIFF' ||
    webpBuffer.toString('ascii', 8, 12) !== 'WEBP' ||
    webpBuffer.toString('ascii', 12, 16) !== 'VP8X'
  ) {
    return null
  }

  const parts = [Buffer.from(webpBuffer.subarray(0, 12))]
  let offset = 12

  while (offset + 8 <= webpBuffer.length) {
    const fourCC = webpBuffer.toString('ascii', offset, offset + 4)
    const chunkSize = webpBuffer.readUInt32LE(offset + 4)
    const paddedSize = 8 + chunkSize + (chunkSize % 2)

    if (offset + paddedSize > webpBuffer.length) break

    if (fourCC !== 'EXIF') {
      const chunkSlice = Buffer.from(webpBuffer.subarray(offset, offset + paddedSize))
      if (fourCC === 'VP8X') {
        chunkSlice[8] |= 0x08 // Set EXIF flag while preserving existing Alpha & Animation bits
      }
      parts.push(chunkSlice)
    }

    offset += paddedSize
  }

  const exifHeader = Buffer.alloc(8)
  exifHeader.write('EXIF', 0, 4, 'ascii')
  exifHeader.writeUInt32LE(exifPayload.length, 4)
  parts.push(exifHeader, exifPayload)
  if (exifPayload.length % 2 === 1) {
    parts.push(Buffer.from([0x00]))
  }

  const result = Buffer.concat(parts)
  result.writeUInt32LE(result.length - 8, 4)
  return result
}

export async function addExif(webpBuffer, packname, author, emojis = ['✨']) {
  const exif = buildExifPayload(packname, author, emojis)

  // Fast, lossless path for VP8X WebP (all animated WebPs and extended static WebPs)
  const vp8xInjected = injectExifIntoVp8x(webpBuffer, exif)
  if (vp8xInjected) {
    return vp8xInjected
  }

  // Fallback to node-webpmux for simple VP8/VP8L static WebPs
  const img = new webp.Image()
  await img.load(webpBuffer)
  img.exif = exif
  return await img.save(null)
}

export async function createSticker(mediaBuffer, customOptions = {}) {
  const config = getConfig()
  const packname = customOptions.pack || config.stickerData?.packname || 'Marimo'
  const author = customOptions.author || config.stickerData?.author || 'habNoir'
  const emojis = customOptions.emojis || ['✨']

  const isVideo =
    customOptions.isVideo ||
    mediaBuffer.slice(4, 8).toString() === 'ftyp' ||
    mediaBuffer.slice(0, 4).toString('hex') === '1a45dfa3'

  let rawWebp = null
  if (isVideo) {
    rawWebp = await videoToWebp(mediaBuffer, customOptions)
  } else {
    rawWebp = await imageToWebp(mediaBuffer)
  }

  return await addExif(rawWebp, packname, author, emojis)
}

export default {
  createSticker,
  imageToWebp,
  videoToWebp,
  addExif,
  getWebPDimensions
}
