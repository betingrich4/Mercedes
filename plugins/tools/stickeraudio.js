import {
  prepareWAMessageMedia,
  generateWAMessageFromContent
} from '@rexxhayanasi/elaina-baileys'
import {
  downloadMedia,
  fetchBuffer,
  convertBufferToPtt,
  hasAudioStream
} from '../../utils/myfunction.js'
import { createSticker } from '../../utils/sticker.js'

const SESSION_TTL_MS = 5 * 60 * 1000
const MAX_PENDING_SESSIONS = 200
const MAX_VIDEO_SECONDS = 10
const MAX_AUDIO_SECONDS = 30
const URL_REGEX = /^https?:\/\/\S+$/i

// Short-lived in-memory pairing store for two-step visual + audio composition.
const pendingSessions = new Map()

function getSessionKey(m) {
  return `${m.chat}:${m.sender}`
}

function pruneExpiredSessions() {
  const now = Date.now()
  for (const [key, entry] of pendingSessions.entries()) {
    if (now - entry.createdAt > SESSION_TTL_MS) {
      pendingSessions.delete(key)
    }
  }
  while (pendingSessions.size >= MAX_PENDING_SESSIONS) {
    const oldestKey = pendingSessions.keys().next().value
    pendingSessions.delete(oldestKey)
  }
}

function getPendingSession(m) {
  pruneExpiredSessions()
  return pendingSessions.get(getSessionKey(m)) || null
}

function savePendingSession(m, payload) {
  pruneExpiredSessions()
  pendingSessions.set(getSessionKey(m), { ...payload, createdAt: Date.now() })
}

function clearPendingSession(m) {
  pendingSessions.delete(getSessionKey(m))
}

// Check RIFF/WEBP container header bytes.
function isWebPBuffer(buffer) {
  return (
    Buffer.isBuffer(buffer) &&
    buffer.length >= 12 &&
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  )
}

// Inspect WebP chunks (VP8X animation bit, ANIM, ANMF) to detect animated stickers.
function isAnimatedWebP(buffer) {
  if (!isWebPBuffer(buffer)) return false

  let offset = 12
  while (offset + 8 <= buffer.length) {
    const fourCC = buffer.toString('ascii', offset, offset + 4)
    const chunkSize = buffer.readUInt32LE(offset + 4)

    if (fourCC === 'VP8X') {
      if (offset + 8 < buffer.length && (buffer[offset + 8] & 0x02)) {
        return true
      }
    } else if (fourCC === 'ANIM' || fourCC === 'ANMF') {
      return true
    }

    offset += 8 + chunkSize + (chunkSize % 2)
  }

  return false
}

// Extract visual media info (sticker, image, video, or video note) from a message node.
function extractVisualSource(msgNode) {
  if (!msgNode) return null
  if (msgNode.stickerMessage) {
    return { kind: 'sticker', msg: msgNode, node: msgNode.stickerMessage }
  }
  if (msgNode.imageMessage) {
    return { kind: 'image', msg: msgNode, node: msgNode.imageMessage }
  }
  if (msgNode.videoMessage) {
    return { kind: 'video', msg: msgNode, node: msgNode.videoMessage }
  }
  if (msgNode.ptvMessage) {
    return { kind: 'ptv', msg: msgNode, node: msgNode.ptvMessage }
  }
  return null
}

// Convert any visual source into a sticker buffer with accurate animation and mimetype metadata.
async function prepareVisualSticker(visualSource) {
  const downloadType = visualSource.kind === 'ptv' ? 'video' : visualSource.kind
  const rawBuffer = visualSource.buffer || (await downloadMedia(visualSource.msg, downloadType))
  const node = visualSource.node || {}

  if (visualSource.kind === 'sticker') {
    const isLottie = Boolean(node.isLottie) || node.mimetype === 'application/was'
    if (isLottie) {
      return {
        stickerBuffer: rawBuffer,
        isAnimated: true,
        mimetype: node.mimetype || 'application/was',
        width: node.width || 512,
        height: node.height || 512
      }
    }

    const stickerBuffer = isWebPBuffer(rawBuffer) ? rawBuffer : await createSticker(rawBuffer)
    const isAnimated = Boolean(node.isAnimated) || isAnimatedWebP(stickerBuffer)
    return {
      stickerBuffer,
      isAnimated,
      mimetype: 'image/webp',
      width: node.width || 512,
      height: node.height || 512
    }
  }

  const isVideo = visualSource.kind === 'video' || visualSource.kind === 'ptv'
  const stickerBuffer = await createSticker(rawBuffer, { isVideo })
  return {
    stickerBuffer,
    isAnimated: isVideo || isAnimatedWebP(stickerBuffer),
    mimetype: 'image/webp',
    width: 512,
    height: 512
  }
}

// Dispatch audioStickerMessage using native elaina-baileys sendStAudioMessage (v1.4.12+)
// with an identical proto-level fallback for earlier elaina-baileys builds.
async function dispatchAudioSticker(conn, m, visual, audio) {
  const stickerOptions = {
    isAnimated: visual.isAnimated,
    mimetype: visual.mimetype || 'image/webp',
    width: visual.width || 512,
    height: visual.height || 512
  }
  const audioOptions = {
    mimetype: 'audio/ogg; codecs=opus',
    seconds: audio.seconds || 0
  }

  if (typeof conn.sendStAudioMessage === 'function') {
    return await conn.sendStAudioMessage(
      m.chat,
      {
        sticker: visual.stickerBuffer,
        audio: audio.buffer,
        stickerOptions,
        audioOptions
      },
      { quoted: m }
    )
  }

  const uploadOpts = {
    upload: conn.waUploadToServer,
    jid: m.chat
  }

  const [stickerMedia, audioMedia] = await Promise.all([
    prepareWAMessageMedia(
      {
        sticker: visual.stickerBuffer,
        ...stickerOptions
      },
      uploadOpts
    ),
    prepareWAMessageMedia(
      {
        audio: audio.buffer,
        ...audioOptions,
        ptt: false
      },
      uploadOpts
    )
  ])

  stickerMedia.stickerMessage.stickerSentTs = Date.now()
  stickerMedia.stickerMessage.audioMessage = audioMedia.audioMessage

  const fullMsg = generateWAMessageFromContent(
    m.chat,
    { audioStickerMessage: { message: stickerMedia } },
    { userJid: conn.user.id, quoted: m }
  )

  await conn.relayMessage(m.chat, fullMsg.message, { messageId: fullMsg.key.id })
  if (typeof conn.upsertMessage === 'function') {
    await conn.upsertMessage(fullMsg, 'append')
  }
  return fullMsg
}

const handler = async (m, { conn, text, usedPrefix, command }) => {
  const trimmedText = (text || '').trim()

  // Handle explicit cancellation of a two-step pairing session.
  if (['cancel', 'reset'].includes(trimmedText.toLowerCase())) {
    const existing = getPendingSession(m)
    if (!existing) {
      return await m.reply(
        `*No Pending Session*\n\n` +
        `You do not have a saved visual or audio clip waiting to be combined.`
      )
    }

    clearPendingSession(m)
    return await m.reply(
      `*Session Cleared*\n\n` +
      `Your pending audio sticker draft has been discarded.`
    )
  }

  const currentVisual = extractVisualSource(m.msg)
  const quotedVisual = extractVisualSource(m.quoted?.msg)
  const quotedAudio = m.quoted?.msg?.audioMessage
    ? { msg: m.quoted.msg, node: m.quoted.msg.audioMessage }
    : null
  const audioUrl = URL_REGEX.test(trimmedText) ? trimmedText : null

  const visualSource = currentVisual || quotedVisual
  const pending = getPendingSession(m)

  // 1. GUARD — contextual explanation when no visual, audio, or valid URL is provided.
  if (!visualSource && !quotedAudio) {
    if (m.quoted) {
      return await m.reply(
        `*Unsupported Media*\n\n` +
        `The replied message type (${m.quoted.type || 'unknown'}) cannot be used to create an audio sticker.\n\n` +
        `*Supported media:*\n` +
        `- Visual: sticker, image, video, or video note\n` +
        `- Audio: voice note, audio file, or direct audio URL`
      )
    }

    return await m.reply(
      `*Audio Sticker Generator*\n\n` +
      `Create a WhatsApp audio sticker that plays sound when tapped.\n\n` +
      `*Creation methods:*\n` +
      `- Reply to a video with sound using ${usedPrefix}${command}\n` +
      `- Reply to a sticker, image, or video with ${usedPrefix}${command} <audio_url>\n` +
      `- Send an image or video with caption ${usedPrefix}${command} while replying to an audio\n` +
      `- Two-step pairing: reply to a sticker or image with ${usedPrefix}${command}, then reply to an audio with ${usedPrefix}${command}\n\n` +
      `*Specifications:*\n` +
      `- Max video duration: 9 seconds\n` +
      `- Max audio duration: 30 seconds\n` +
      `- Cancel a draft anytime with ${usedPrefix}${command} cancel\n\n` +
      `Example:\n` +
      `Reply to a short video with ${usedPrefix}${command}`
    )
  }

  // 2. VALIDATE — check argument URL and media duration limits.
  if (trimmedText && !audioUrl) {
    return await m.reply(
      `*Invalid Audio URL*\n\n` +
      `When passing an argument, provide a direct HTTP or HTTPS audio link (or type cancel to reset a draft).\n\n` +
      `Example:\n` +
      `Reply to a sticker with ${usedPrefix}${command} https://example.com/sound.mp3`
    )
  }

  if (visualSource && (visualSource.kind === 'video' || visualSource.kind === 'ptv')) {
    const videoSeconds = visualSource.node?.seconds || 0
    if (videoSeconds > MAX_VIDEO_SECONDS) {
      return await m.reply(
        `*Limit Exceeded*\n\n` +
        `The video length exceeds the allowable limit of 9 seconds.\n` +
        `Your video is ${videoSeconds} seconds long.`
      )
    }
  }

  if (quotedAudio) {
    const audioSeconds = quotedAudio.node?.seconds || 0
    if (audioSeconds > MAX_AUDIO_SECONDS) {
      return await m.reply(
        `*Limit Exceeded*\n\n` +
        `The audio length exceeds the allowable limit of ${MAX_AUDIO_SECONDS} seconds.\n` +
        `Your audio is ${audioSeconds} seconds long.`
      )
    }
  }

  // Determine whether we have both visual and audio ready, or need to stash one half for two-step pairing.
  const isVideoVisual = visualSource && (visualSource.kind === 'video' || visualSource.kind === 'ptv')
  const hasExplicitAudio = Boolean(quotedAudio || audioUrl)
  const hasPendingAudio = pending?.kind === 'audio'
  const hasPendingVisual = pending?.kind === 'visual'

  // Two-step save: audio only (no visual attached and no pending visual).
  if (quotedAudio && !visualSource && !hasPendingVisual) {
    await m.reply(
      `*Saving Audio Clip*\n\n` +
      `Preparing your audio clip for pairing. This may take a moment.`
    )

    const rawAudio = await downloadMedia(quotedAudio.msg, 'audio')
    const ptt = await convertBufferToPtt(rawAudio)
    savePendingSession(m, {
      kind: 'audio',
      audio: {
        buffer: ptt.buffer,
        seconds: ptt.seconds || quotedAudio.node?.seconds || 0
      }
    })

    return await m.reply(
      `*Audio Saved*\n\n` +
      `Your audio clip is ready. Reply to a sticker, image, or video with ${usedPrefix}${command} within 5 minutes to generate the audio sticker.\n\n` +
      `Use ${usedPrefix}${command} cancel to discard this draft.`
    )
  }

  // Two-step save: static/animated sticker or image only (no audio source and no pending audio).
  if (visualSource && !isVideoVisual && !hasExplicitAudio && !hasPendingAudio) {
    await m.reply(
      `*Saving Visual Sticker*\n\n` +
      `Preparing your sticker visual for pairing. This may take a moment.`
    )

    const visual = await prepareVisualSticker(visualSource)
    savePendingSession(m, { kind: 'visual', visual })

    return await m.reply(
      `*Visual Saved*\n\n` +
      `Your visual is ready. Reply to an audio or voice note with ${usedPrefix}${command} within 5 minutes to complete the audio sticker.\n\n` +
      `Use ${usedPrefix}${command} cancel to discard this draft.`
    )
  }

  // 3. NOTIFY — single wait message before media processing and audio sticker upload.
  await m.reply(
    `*Generating Audio Sticker*\n\n` +
    `Converting visual and audio into a WhatsApp audio sticker. This may take a moment.`
  )

  // 4. WORK — build visual sticker and OGG/Opus audio payloads.
  let visualResult = null
  let audioResult = null

  if (visualSource && isVideoVisual && !hasExplicitAudio && !hasPendingAudio) {
    // One-step video with embedded sound.
    const rawVideo = await downloadMedia(visualSource.msg, 'video')
    const hasSound = await hasAudioStream(rawVideo)

    if (!hasSound) {
      const visual = await prepareVisualSticker({ ...visualSource, buffer: rawVideo })
      savePendingSession(m, { kind: 'visual', visual })

      return await m.reply(
        `*No Audio Track Found*\n\n` +
        `This video does not contain an audio stream, so your animated visual has been saved as a draft.\n` +
        `Reply to an audio or voice note with ${usedPrefix}${command} within 5 minutes to attach sound to it.`
      )
    }

    const [visual, ptt] = await Promise.all([
      prepareVisualSticker({ ...visualSource, buffer: rawVideo }),
      convertBufferToPtt(rawVideo)
    ])
    visualResult = visual
    audioResult = {
      buffer: ptt.buffer,
      seconds: ptt.seconds || visualSource.node?.seconds || 0
    }
  } else {
    // Visual comes from the current command/reply or from a saved visual draft.
    if (visualSource) {
      visualResult = await prepareVisualSticker(visualSource)
    } else {
      visualResult = pending.visual
      clearPendingSession(m)
    }

    // Audio comes from replied audio, audio URL, or a saved audio draft.
    if (quotedAudio) {
      const rawAudio = await downloadMedia(quotedAudio.msg, 'audio')
      const ptt = await convertBufferToPtt(rawAudio)
      audioResult = {
        buffer: ptt.buffer,
        seconds: ptt.seconds || quotedAudio.node?.seconds || 0
      }
    } else if (audioUrl) {
      const rawAudio = await fetchBuffer(audioUrl)
      const ptt = await convertBufferToPtt(rawAudio)
      audioResult = {
        buffer: ptt.buffer,
        seconds: ptt.seconds || 0
      }
    } else {
      audioResult = pending.audio
      clearPendingSession(m)
    }
  }

  // 5. DELIVER — send audioStickerMessage and return the dispatch call.
  return await dispatchAudioSticker(conn, m, visualResult, audioResult)
}

handler.help = ['stickeraudio', 'staudio', 'saudio']
handler.tags = ['tools']
handler.command = ['stickeraudio', 'staudio', 'saudio', 'sa']

export default handler
