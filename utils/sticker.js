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

/**
 * Converts static images to sharp 512x512 WebP via Sharp
 */
export async function imageToWebp(mediaBuffer) {
  return await sharp(mediaBuffer)
    .resize(512, 512, {
      fit: 'contain',
      background: { r: 0, g: 0, b: 0, alpha: 0 }
    })
    .webp({ quality: 80 })
    .toBuffer()
}

/**
 * Encodes a WhatsApp-compliant 512x512 animated WebP using full-frame libwebp + yuva420p alpha.
 * Full-canvas 512x512 ANMF frames avoid libwebp_anim sub-rectangle delta seams/block artifacts,
 * while adaptive duration/fps passes keep output safely under WhatsApp's 950 KB sticker limit.
 */
export async function videoToWebp(mediaBuffer, options = {}) {
  const uniqueId = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}`
  const tmpIn = path.join(os.tmpdir(), `stick_in_${uniqueId}.mp4`)
  const tmpOut = path.join(os.tmpdir(), `stick_out_${uniqueId}.webp`)

  fs.writeFileSync(tmpIn, mediaBuffer)

  try {
    // Unlimited original-quality mode (used by audio stickers, matching upstream elaina-baileys:
    // no duration cap, no FPS downgrade, no size-budget compression pass).
    if (options.unlimited) {
      const quality = options.quality ?? 100
      const videoFilter =
        'scale=512:512:force_original_aspect_ratio=decrease:flags=lanczos,format=yuva420p,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000'

      await execFileAsync(FFMPEG_BIN, [
        '-y',
        '-i', tmpIn,
        '-vf', videoFilter,
        '-c:v', 'libwebp',
        '-lossless', '0',
        '-compression_level', '4',
        '-quality', String(quality),
        '-q:v', String(quality),
        '-loop', '0',
        '-preset', 'default',
        '-an',
        '-vsync', '0',
        '-f', 'webp',
        tmpOut
      ])

      return fs.readFileSync(tmpOut)
    }

    // Standard sticker mode: 950 KB ceiling for regular WhatsApp animated stickers
    const TARGET_MAX_BYTES = options.maxBytes || 950 * 1024
    const maxSeconds = options.maxSeconds || 8
    const baseQuality = options.quality ?? 75

    // Keep full 512x512 frames and target quality (e.g. q:v 100 for audio stickers);
    // step down loop duration/fps first if a complex video exceeds the 950 KB ceiling.
    const passes = baseQuality >= 95
      ? [
          { fps: 15, quality: 100, seconds: maxSeconds },
          { fps: 12, quality: 100, seconds: Math.min(maxSeconds, 6) },
          { fps: 10, quality: 100, seconds: Math.min(maxSeconds, 5) },
          { fps: 10, quality: 85, seconds: Math.min(maxSeconds, 4) }
        ]
      : [
          { fps: 15, quality: baseQuality, seconds: maxSeconds },
          { fps: 14, quality: Math.max(baseQuality - 10, 55), seconds: maxSeconds },
          { fps: 12, quality: Math.max(baseQuality - 20, 48), seconds: Math.min(maxSeconds, 6) },
          { fps: 10, quality: 45, seconds: Math.min(maxSeconds, 5) }
        ]

    const runEncode = async ({ fps, quality, seconds }) => {
      const videoFilter =
        `scale=512:512:force_original_aspect_ratio=decrease:flags=lanczos,fps=${fps},format=yuva420p,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000`

      await execFileAsync(FFMPEG_BIN, [
        '-y',
        '-i', tmpIn,
        '-t', String(seconds),
        '-vf', videoFilter,
        '-c:v', 'libwebp',
        '-lossless', '0',
        '-compression_level', '4',
        '-q:v', String(quality),
        '-loop', '0',
        '-preset', 'default',
        '-an',
        '-vsync', '0',
        '-f', 'webp',
        tmpOut
      ])

      return fs.statSync(tmpOut).size
    }

    let currentSize = 0
    for (const pass of passes) {
      currentSize = await runEncode(pass)
      if (currentSize <= TARGET_MAX_BYTES) break
    }

    return fs.readFileSync(tmpOut)
  } catch (err) {
    throw new Error(`Animated sticker conversion failed: ${err.message}`)
  } finally {
    fs.rmSync(tmpIn, { force: true })
    fs.rmSync(tmpOut, { force: true })
  }
}

function buildExifPayload(packname, author) {
  const json = {
    'sticker-pack-id': crypto.randomBytes(16).toString('hex'),
    'sticker-pack-name': packname,
    'sticker-pack-publisher': author,
    'emojis': ['']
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
        chunkSlice[8] |= 0x08 // Set EXIF flag while preserving 0x10 Alpha & 0x02 Animation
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

export async function addExif(webpBuffer, packname, author) {
  const exif = buildExifPayload(packname, author)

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

  return await addExif(rawWebp, packname, author)
}

export default {
  createSticker,
  imageToWebp,
  videoToWebp,
  addExif
}
