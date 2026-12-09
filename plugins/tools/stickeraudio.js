/**
 * @file plugins/tools/stickeraudio.js
 * Creates WhatsApp audioStickerMessage payloads via one-step, two-step, or URL pairing.
 */

import {
  prepareWAMessageMedia,
  generateWAMessageFromContent
} from '@rexxhayanasi/elaina-baileys'
import {
  downloadMedia,
  fetchBuffer,
  convertBufferToAudioStickerOpus,
  extractViewOnceMessage,
  hasAudioStream
} from '../../utils/myfunction.js'
import { createSticker, getWebPDimensions } from '../../utils/sticker.js'

const SESSION_TTL_MS = 5 * 60 * 1000
const MAX_PENDING_SESSIONS = 200
const URL_REGEX = /^https?:\/\/\S+$/i
const CANCEL_KEYWORDS = ['cancel', 'reset', 'batal', 'hapus']

// Temporary per-chat/user pairing store for two-step visual and audio composition.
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

function extractAudioSource(msgNode) {
  if (!msgNode) return null
  if (msgNode.audioMessage) {
    return { kind: 'audio', msg: msgNode, node: msgNode.audioMessage }
  }
  if (msgNode.documentMessage && /^audio\//i.test(msgNode.documentMessage.mimetype || '')) {
    return { kind: 'document', msg: msgNode, node: msgNode.documentMessage }
  }
  return null
}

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
        isLottie: true,
        mimetype: node.mimetype || 'application/was',
        width: node.width || 512,
        height: node.height || 512
      }
    }

    const stickerBuffer = isWebPBuffer(rawBuffer)
      ? rawBuffer
      : await createSticker(rawBuffer, { emojis: ['🔊'] })
    const isAnimated = Boolean(node.isAnimated) || isAnimatedWebP(stickerBuffer)
    const dims = getWebPDimensions(stickerBuffer)
    return {
      stickerBuffer,
      isAnimated,
      isLottie: false,
      mimetype: 'image/webp',
      width: dims.width || node.width || 512,
      height: dims.height || node.height || 512
    }
  }

  const isVideo = visualSource.kind === 'video' || visualSource.kind === 'ptv'
  const stickerBuffer = await createSticker(rawBuffer, {
    isVideo,
    longDuration: isVideo,
    emojis: ['🔊']
  })
  const dims = getWebPDimensions(stickerBuffer)
  return {
    stickerBuffer,
    isAnimated: isVideo || isAnimatedWebP(stickerBuffer),
    isLottie: false,
    mimetype: 'image/webp',
    width: dims.width || 512,
    height: dims.height || 512
  }
}

async function dispatchAudioSticker(conn, m, visual, audio) {
  const stickerOptions = {
    isAnimated: visual.isAnimated,
    mimetype: visual.mimetype || 'image/webp',
    width: visual.width || 512,
    height: visual.height || 512,
    isAvatar: false,
    isAiSticker: false,
    isLottie: Boolean(visual.isLottie),
    emojis: '🔊'
  }
  const audioOptions = {
    mimetype: 'audio/ogg; codecs=opus',
    seconds: audio.seconds || 0,
    ...(audio.waveform?.length ? { waveform: audio.waveform } : {})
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

  // Handle cancellation of an active two-step draft before validating media inputs.
  if (CANCEL_KEYWORDS.includes(trimmedText.toLowerCase())) {
    const existing = getPendingSession(m)
    if (!existing) {
      return await m.reply(
        `*Tidak Ada Draf Aktif*\n\n` +
        `Kamu belum memiliki visual atau audio yang sedang menunggu digabungkan.`
      )
    }

    clearPendingSession(m)
    return await m.reply(
      `*Draf Dibatalkan*\n\n` +
      `Draf stiker audio kamu telah dihapus.`
    )
  }

  const currentVisual = extractVisualSource(m.msg)
  let quotedVisual = extractVisualSource(m.quoted?.msg)
  let quotedAudio = extractAudioSource(m.quoted?.msg)

  // Unwrap View-Once media quotes so visual or audio sources can be paired directly.
  if (m.quoted?.isViewOnce) {
    const extracted = await extractViewOnceMessage(conn, m.quoted)
    if (extracted.mediaType === 'audio') {
      quotedAudio = {
        kind: 'audio',
        buffer: extracted.buffer,
        node: { mimetype: extracted.mimetype }
      }
      quotedVisual = null
    } else if (['image', 'video', 'ptv', 'sticker'].includes(extracted.mediaType)) {
      quotedVisual = {
        kind: extracted.mediaType,
        buffer: extracted.buffer,
        node: {
          mimetype: extracted.mimetype,
          isAnimated: extracted.isAnimated,
          isLottie: extracted.isLottie
        }
      }
    }
  }

  // Allow sending visual media with caption while replying to a video to extract its audio track.
  if (currentVisual && !quotedAudio && quotedVisual && (quotedVisual.kind === 'video' || quotedVisual.kind === 'ptv')) {
    quotedAudio = {
      kind: 'video',
      msg: quotedVisual.msg,
      buffer: quotedVisual.buffer,
      node: quotedVisual.node
    }
    quotedVisual = null
  }

  const audioUrl = URL_REGEX.test(trimmedText) ? trimmedText : null
  const visualSource = currentVisual || quotedVisual
  const pending = getPendingSession(m)

  // 1. Guard: display contextual guidance when neither visual nor audio input is present.
  if (!visualSource && !quotedAudio) {
    if (m.quoted) {
      return await m.reply(
        `*Media Tidak Didukung*\n\n` +
        `Tipe pesan yang dibalas (\`${m.quoted.type || 'tidak diketahui'}\`) tidak dapat dijadikan stiker audio.\n\n` +
        `*Media Didukung:*\n` +
        `- Visual : stiker, gambar, video, atau video note\n` +
        `- Audio : pesan suara, berkas audio, suara video, atau tautan audio langsung`
      )
    }

    return await m.reply(
      `*Pembuat Stiker Audio*\n\n` +
      `Buat stiker WhatsApp bersuara yang memutar audio saat ditekan.\n\n` +
      `*Cara Pembuatan:*\n` +
      `- Balas video bersuara dengan \`${usedPrefix}${command}\`\n` +
      `- Balas stiker/gambar/video dengan \`${usedPrefix}${command} <tautan_audio>\`\n` +
      `- Kirim gambar/video ber-caption \`${usedPrefix}${command}\` sambil membalas audio atau video\n` +
      `- Mode dua langkah : balas stiker/gambar dengan \`${usedPrefix}${command}\`, lalu balas audio dengan \`${usedPrefix}${command}\`\n\n` +
      `*Opsi Tambahan:*\n` +
      `- Batalkan draf aktif : \`${usedPrefix}${command} batal\`\n\n` +
      `*Contoh:*\n` +
      `Balas video bersuara dengan \`${usedPrefix}${command}\``
    )
  }

  // 2. Validate: reject non-URL text arguments unless matching cancel keywords.
  if (trimmedText && !audioUrl) {
    return await m.reply(
      `*Tautan Audio Tidak Valid*\n\n` +
      `Argumen \`${trimmedText}\` bukan tautan audio yang valid.\n` +
      `Gunakan tautan \`http://\` atau \`https://\`, atau ketik \`${usedPrefix}${command} batal\` untuk menghapus draf.\n\n` +
      `*Contoh:*\n` +
      `Balas stiker dengan \`${usedPrefix}${command} https://example.com/suara.mp3\``
    )
  }

  const isVideoVisual = visualSource && (visualSource.kind === 'video' || visualSource.kind === 'ptv')
  const hasExplicitAudio = Boolean(quotedAudio || audioUrl)
  const hasPendingAudio = pending?.kind === 'audio'
  const hasPendingVisual = pending?.kind === 'visual'

  // Two-step mode: stage audio first when visual source is not yet paired.
  if (quotedAudio && !visualSource && !hasPendingVisual) {
    const rawAudio = quotedAudio.buffer || (await downloadMedia(quotedAudio.msg, quotedAudio.kind))
    const opus = await convertBufferToAudioStickerOpus(rawAudio)
    savePendingSession(m, {
      kind: 'audio',
      audio: {
        buffer: opus.buffer,
        seconds: opus.seconds || quotedAudio.node?.seconds || 0,
        waveform: opus.waveform
      }
    })

    return await m.reply(
      `*Audio Tersimpan*\n\n` +
      `Klip audio siap digabungkan (berlaku \`5 menit\`).\n` +
      `Balas stiker, gambar, atau video dengan \`${usedPrefix}${command}\` untuk menyelesaikan stiker audio.\n\n` +
      `Gunakan \`${usedPrefix}${command} batal\` untuk membatalkan draf.`
    )
  }

  // Two-step mode: stage visual first when no explicit or pending audio source exists.
  if (visualSource && !isVideoVisual && !hasExplicitAudio && !hasPendingAudio) {
    const visual = await prepareVisualSticker(visualSource)
    savePendingSession(m, { kind: 'visual', visual })

    return await m.reply(
      `*Visual Tersimpan*\n\n` +
      `Visual stiker siap digabungkan (berlaku \`5 menit\`).\n` +
      `Balas audio atau pesan suara dengan \`${usedPrefix}${command}\` untuk menyelesaikan stiker audio.\n\n` +
      `Gunakan \`${usedPrefix}${command} batal\` untuk membatalkan draf.`
    )
  }

  // 3. Work: encode WebP sticker and Opus audio payloads concurrently where applicable.
  let visualResult = null
  let audioResult = null

  if (visualSource && isVideoVisual && !hasExplicitAudio && !hasPendingAudio) {
    const rawVideo = visualSource.buffer || (await downloadMedia(visualSource.msg, 'video'))
    const hasSound = await hasAudioStream(rawVideo)

    if (!hasSound) {
      const visual = await prepareVisualSticker({ ...visualSource, buffer: rawVideo })
      savePendingSession(m, { kind: 'visual', visual })

      return await m.reply(
        `*Video Tanpa Suara*\n\n` +
        `Video ini tidak memiliki trek audio sehingga visual animasinya disimpan sementara (berlaku \`5 menit\`).\n` +
        `Balas audio atau pesan suara dengan \`${usedPrefix}${command}\` untuk memasangkan suaranya.`
      )
    }

    const [visual, opus] = await Promise.all([
      prepareVisualSticker({ ...visualSource, buffer: rawVideo }),
      convertBufferToAudioStickerOpus(rawVideo)
    ])
    visualResult = visual
    audioResult = {
      buffer: opus.buffer,
      seconds: opus.seconds || visualSource.node?.seconds || 0,
      waveform: opus.waveform
    }
  } else {
    if (visualSource) {
      visualResult = await prepareVisualSticker(visualSource)
    } else {
      visualResult = pending.visual
      clearPendingSession(m)
    }

    if (quotedAudio) {
      const rawAudio = quotedAudio.buffer || (await downloadMedia(quotedAudio.msg, quotedAudio.kind))
      if (quotedAudio.kind === 'video') {
        const hasSound = await hasAudioStream(rawAudio)
        if (!hasSound) {
          return await m.reply(
            `*Video Tanpa Suara*\n\n` +
            `Video yang kamu balas tidak memiliki trek audio untuk dipasang pada stiker.`
          )
        }
      }
      const opus = await convertBufferToAudioStickerOpus(rawAudio)
      audioResult = {
        buffer: opus.buffer,
        seconds: opus.seconds || quotedAudio.node?.seconds || 0,
        waveform: opus.waveform
      }
    } else if (audioUrl) {
      const rawAudio = await fetchBuffer(audioUrl)
      const opus = await convertBufferToAudioStickerOpus(rawAudio)
      audioResult = {
        buffer: opus.buffer,
        seconds: opus.seconds || 0,
        waveform: opus.waveform
      }
    } else {
      audioResult = pending.audio
      clearPendingSession(m)
    }
  }

  // 4. Deliver: dispatch composite audioStickerMessage payload.
  return await dispatchAudioSticker(conn, m, visualResult, audioResult)
}

handler.help = ['stickeraudio', 'staudio', 'saudio', 'sa']
handler.tags = ['tools']
handler.command = ['stickeraudio', 'staudio', 'saudio', 'sa']

export default handler
