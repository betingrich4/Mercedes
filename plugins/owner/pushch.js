/**
 * @file plugins/owner/pushch.js
 * Publishes text, media, View-Once extractions, PTT voice, and stickers to WhatsApp Channels.
 */

import {
  proto,
  prepareWAMessageMedia,
  generateWAMessageFromContent
} from '@rexxhayanasi/elaina-baileys'
import {
  downloadMedia,
  convertBufferToPtt,
  convertBufferToAudioStickerOpus,
  extractViewOnceMessage,
  getMessageContent,
  probeVideoMetadata
} from '../../utils/myfunction.js'
import { createSticker, getWebPDimensions } from '../../utils/sticker.js'
import store from '../../utils/store.js'

const CHANNEL_URL_REGEX = /(?:https?:\/\/)?(?:www\.)?(?:whatsapp\.com|wa\.me)\/channel\/([A-Za-z0-9_-]+)/i
const CHANNEL_JID_REGEX = /^(\d{10,25})@newsletter$/i
const CHANNEL_ID_REGEX = /^\d{10,25}$/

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
  while (offset < buffer.length - 8) {
    const fourCC = buffer.toString('ascii', offset, offset + 4)
    const chunkSize = buffer.readUInt32LE(offset + 4)

    if (fourCC === 'VP8X') {
      const flagsOffset = offset + 8
      if (flagsOffset < buffer.length && (buffer[flagsOffset] & 0x02)) {
        return true
      }
    } else if (fourCC === 'ANIM' || fourCC === 'ANMF') {
      return true
    }

    offset += 8 + chunkSize + (chunkSize % 2)
  }

  return false
}

function parseChannelTarget(rawInput) {
  if (!rawInput) return null
  const input = rawInput.trim()

  const urlMatch = input.match(CHANNEL_URL_REGEX)
  if (urlMatch) {
    return { type: 'invite', key: urlMatch[1] }
  }

  const jidMatch = input.match(CHANNEL_JID_REGEX)
  if (jidMatch) {
    return { type: 'jid', key: `${jidMatch[1]}@newsletter` }
  }

  if (CHANNEL_ID_REGEX.test(input)) {
    return { type: 'jid', key: `${input}@newsletter` }
  }

  return null
}

async function resolveChannelAccess(conn, target) {
  let metadata = await conn.newsletterMetadata(target.type, target.key)
  if (!metadata || !metadata.id) {
    return { found: false }
  }

  const channelJid = metadata.id
  let role = String(metadata.viewer_metadata?.role || '').toUpperCase()

  if (target.type === 'invite' && !role) {
    const jidMetadata = await conn.newsletterMetadata('jid', channelJid)
    if (jidMetadata?.id) {
      metadata = jidMetadata
      role = String(metadata.viewer_metadata?.role || '').toUpperCase()
    }
  }

  if (!role) {
    const subscribed = await conn.newsletterSubscribed()
    if (Array.isArray(subscribed)) {
      const match = subscribed.find((entry) => entry?.id === channelJid)
      if (match?.viewer_metadata?.role) {
        role = String(match.viewer_metadata.role).toUpperCase()
      }
    }
  }

  const name = metadata.thread_metadata?.name?.text || channelJid
  const state = String(metadata.state?.type || 'ACTIVE').toUpperCase()
  const isAdmin = role === 'OWNER' || role === 'ADMIN'

  return {
    found: true,
    jid: channelJid,
    name,
    role: role || 'GUEST',
    state,
    isAdmin
  }
}

function inspectSourceContent(m, extraText) {
  if (m.quoted) {
    if (m.quoted.isViewOnce) {
      return {
        kind: 'viewonce',
        target: m.quoted,
        caption: extraText
      }
    }

    const qMsg = m.quoted.msg || {}

    if (qMsg.imageMessage) {
      return { kind: 'image', msg: qMsg, node: qMsg.imageMessage, caption: extraText || qMsg.imageMessage.caption || '' }
    }
    if (qMsg.videoMessage) {
      return { kind: 'video', msg: qMsg, node: qMsg.videoMessage, caption: extraText || qMsg.videoMessage.caption || '' }
    }
    if (qMsg.ptvMessage) {
      return { kind: 'ptv', msg: qMsg, node: qMsg.ptvMessage, caption: extraText }
    }
    if (qMsg.documentMessage) {
      return { kind: 'document', msg: qMsg, node: qMsg.documentMessage, caption: extraText || qMsg.documentMessage.caption || '' }
    }
    if (qMsg.stickerMessage) {
      return {
        kind: 'sticker',
        msg: qMsg,
        node: qMsg.stickerMessage,
        quotedKey: m.quoted.key
      }
    }
    if (qMsg.audioMessage) {
      return { kind: 'audio', msg: qMsg, node: qMsg.audioMessage }
    }

    const quotedText = (m.quoted.text || '').trim()
    if (quotedText) {
      return { kind: 'text', text: quotedText }
    }

    return { kind: 'unsupported', rawType: m.quoted.type || 'tidak diketahui' }
  }

  if (m.msg?.imageMessage) {
    return { kind: 'image', msg: m.msg, node: m.msg.imageMessage, caption: extraText }
  }
  if (m.msg?.videoMessage) {
    return { kind: 'video', msg: m.msg, node: m.msg.videoMessage, caption: extraText }
  }
  if (m.msg?.documentMessage) {
    return { kind: 'document', msg: m.msg, node: m.msg.documentMessage, caption: extraText }
  }

  if (extraText) {
    return { kind: 'text', text: extraText }
  }

  return null
}

async function buildChannelPayload(conn, source) {
  if (source.kind === 'viewonce') {
    const extracted = await extractViewOnceMessage(conn, source.target)
    if (extracted.mediaType === 'text') {
      return {
        payload: { text: extracted.text },
        label: 'Teks Sekali Lihat'
      }
    }
    return await buildChannelPayload(conn, {
      kind: extracted.mediaType,
      cachedBuffer: extracted.buffer,
      node: {
        mimetype: extracted.mimetype,
        fileName: extracted.fileName,
        isAnimated: extracted.isAnimated,
        isLottie: extracted.isLottie
      },
      caption: source.caption || extracted.caption || ''
    })
  }

  if (source.kind === 'text') {
    return {
      payload: { text: source.text },
      label: 'Teks'
    }
  }

  const rawBuffer = source.cachedBuffer || (await downloadMedia(source.msg, source.kind === 'ptv' ? 'video' : source.kind))
  const node = source.node || {}

  if (source.kind === 'image') {
    return {
      payload: {
        image: rawBuffer,
        mimetype: node.mimetype || 'image/jpeg',
        ...(source.caption ? { caption: source.caption } : {}),
        ...(node.width ? { width: node.width } : {}),
        ...(node.height ? { height: node.height } : {})
      },
      label: 'Gambar'
    }
  }

  if (source.kind === 'video') {
    const isGif = Boolean(node.gifPlayback)
    const { hasAudio: _hasAudio, ...probed } =
      !node.width || !node.height || !node.seconds ? await probeVideoMetadata(rawBuffer) : {}
    return {
      payload: {
        video: rawBuffer,
        mimetype: node.mimetype || 'video/mp4',
        gifPlayback: isGif,
        ...probed,
        ...(source.caption ? { caption: source.caption } : {}),
        ...(node.seconds ? { seconds: node.seconds } : {}),
        ...(node.width ? { width: node.width } : {}),
        ...(node.height ? { height: node.height } : {})
      },
      label: isGif ? 'GIF' : 'Video'
    }
  }

  if (source.kind === 'ptv') {
    const { hasAudio: _hasAudio, ...probed } =
      !node.width || !node.height || !node.seconds ? await probeVideoMetadata(rawBuffer) : {}
    return {
      payload: {
        video: rawBuffer,
        mimetype: node.mimetype || 'video/mp4',
        ...probed,
        ...(source.caption ? { caption: source.caption } : {}),
        ...(node.seconds ? { seconds: node.seconds } : {})
      },
      label: 'Video Note'
    }
  }

  if (source.kind === 'document') {
    return {
      payload: {
        document: rawBuffer,
        fileName: node.fileName || node.title || 'dokumen',
        mimetype: node.mimetype || 'application/octet-stream',
        ...(source.caption ? { caption: source.caption } : {}),
        ...(node.pageCount ? { pageCount: node.pageCount } : {})
      },
      label: `Dokumen (${node.fileName || node.title || 'berkas'})`
    }
  }

  if (source.kind === 'sticker') {
    const isLottie = Boolean(node.isLottie) || node.mimetype === 'application/was'
    let stickerBuffer = rawBuffer
    let stickerMimetype = node.mimetype || 'image/webp'
    let isAnimated = true

    if (isLottie) {
      stickerMimetype = node.mimetype || 'application/was'
    } else {
      stickerBuffer = isWebPBuffer(rawBuffer) ? rawBuffer : await createSticker(rawBuffer)
      isAnimated = Boolean(node.isAnimated) || isAnimatedWebP(stickerBuffer)
      stickerMimetype = 'image/webp'
    }

    let audioNode = node.audioMessage || null
    if (!audioNode && source.quotedKey?.id && source.quotedKey?.remoteJid) {
      const storedRaw = await store.loadMessage(source.quotedKey.remoteJid, source.quotedKey.id)
      const hydrated = storedRaw ? proto.Message.fromObject(storedRaw) : null
      const storedContent = getMessageContent(hydrated)
      if (storedContent?.stickerMessage?.audioMessage) {
        audioNode = storedContent.stickerMessage.audioMessage
      }
    }

    if (audioNode && (audioNode.directPath || audioNode.url)) {
      const rawAudio = await downloadMedia({ audioMessage: audioNode }, 'audio')
      const opus = await convertBufferToAudioStickerOpus(rawAudio)
      const dims = isLottie ? { width: node.width || 512, height: node.height || 512 } : getWebPDimensions(stickerBuffer)

      return {
        isAudioSticker: true,
        stickerBuffer,
        audioBuffer: opus.buffer,
        stickerOptions: {
          mimetype: stickerMimetype,
          isAnimated,
          isAvatar: false,
          isAiSticker: false,
          isLottie,
          emojis: '🔊',
          width: dims.width || node.width || 512,
          height: dims.height || node.height || 512
        },
        audioOptions: {
          mimetype: 'audio/ogg; codecs=opus',
          seconds: opus.seconds || audioNode.seconds || 0,
          ...(opus.waveform?.length ? { waveform: opus.waveform } : {})
        },
        label: 'Stiker Audio'
      }
    }

    if (isLottie) {
      return {
        payload: {
          sticker: stickerBuffer,
          mimetype: stickerMimetype,
          isAnimated: true,
          isLottie: true,
          width: node.width || 512,
          height: node.height || 512
        },
        label: 'Stiker (Lottie)'
      }
    }

    return {
      payload: {
        sticker: stickerBuffer,
        mimetype: 'image/webp',
        isAnimated,
        width: node.width || 512,
        height: node.height || 512
      },
      label: isAnimated ? 'Stiker (Animasi)' : 'Stiker (Statis)'
    }
  }

  if (source.kind === 'audio') {
    const ptt = await convertBufferToPtt(rawBuffer)
    return {
      payload: {
        audio: ptt.buffer,
        mimetype: 'audio/ogg; codecs=opus',
        ptt: true,
        seconds: ptt.seconds || node.seconds || 0,
        waveform: ptt.waveform
      },
      label: 'Pesan Suara (PTT)'
    }
  }

  throw new Error(`Tipe konten tidak didukung: ${source.kind}`)
}

async function publishToChannel(conn, channelJid, built) {
  if (!built.isAudioSticker) {
    return await conn.sendMessage(channelJid, built.payload)
  }

  if (typeof conn.sendStAudioMessage === 'function') {
    return await conn.sendStAudioMessage(channelJid, {
      sticker: built.stickerBuffer,
      audio: built.audioBuffer,
      stickerOptions: built.stickerOptions,
      audioOptions: built.audioOptions
    })
  }

  const uploadOpts = {
    upload: conn.waUploadToServer,
    jid: channelJid
  }

  const [stickerMedia, audioMedia] = await Promise.all([
    prepareWAMessageMedia(
      {
        sticker: built.stickerBuffer,
        ...built.stickerOptions
      },
      uploadOpts
    ),
    prepareWAMessageMedia(
      {
        audio: built.audioBuffer,
        ...built.audioOptions,
        ptt: false
      },
      uploadOpts
    )
  ])

  stickerMedia.stickerMessage.stickerSentTs = Date.now()
  stickerMedia.stickerMessage.audioMessage = audioMedia.audioMessage

  const fullMsg = generateWAMessageFromContent(
    channelJid,
    { audioStickerMessage: { message: stickerMedia } },
    { userJid: conn.user.id }
  )

  await conn.relayMessage(channelJid, fullMsg.message, { messageId: fullMsg.key.id })
  return fullMsg
}

const handler = async (m, { conn, args, command, usedPrefix }) => {
  // 1. Guard: show channel push usage instructions when target argument is omitted.
  if (!args[0]) {
    return await m.reply(
      `*Kirim ke Saluran (Push Channel)*\n\n` +
      `Publikasikan pesan balasan atau teks langsung ke Saluran WhatsApp tempat bot menjadi admin.\n\n` +
      `*Konten Didukung:*\n` +
      `- Teks, gambar, video, GIF, video note, dan dokumen\n` +
      `- Seluruh jenis stiker (statis, animasi, audio, dan Lottie)\n` +
      `- Audio dan pesan suara (otomatis dikonversi ke \`PTT\`)\n\n` +
      `*Format:*\n` +
      `\`${usedPrefix}${command} <tautan_saluran|id_saluran> [caption]\`\n\n` +
      `*Contoh:*\n` +
      `- Balas pesan dengan \`${usedPrefix}${command} https://whatsapp.com/channel/0029VaXXXXXX\`\n` +
      `- Balas pesan dengan \`${usedPrefix}${command} 120363XXXXXXXXXX@newsletter\``
    )
  }

  // 2. Validate: check target channel format, source content, active state, and admin role.
  const target = parseChannelTarget(args[0])
  if (!target) {
    return await m.reply(
      `*Target Saluran Tidak Valid*\n\n` +
      `Argumen \`${args[0]}\` bukan tautan undangan atau ID Saluran WhatsApp yang valid.\n\n` +
      `*Format Diterima:*\n` +
      `- Tautan undangan : \`https://whatsapp.com/channel/0029VaXXXXXX\`\n` +
      `- Newsletter JID : \`120363XXXXXXXXXX@newsletter\`\n` +
      `- ID numerik : \`120363XXXXXXXXXX\``
    )
  }

  const extraText = args.slice(1).join(' ').trim()
  const source = inspectSourceContent(m, extraText)

  if (!source) {
    return await m.reply(
      `*Konten Tidak Ditemukan*\n\n` +
      `Balas pesan yang ingin dipublikasikan ke saluran, atau sertakan teks setelah target saluran.\n\n` +
      `*Contoh:*\n` +
      `Balas pesan dengan \`${usedPrefix}${command} ${args[0]}\``
    )
  }

  if (source.kind === 'unsupported') {
    return await m.reply(
      `*Media Tidak Didukung*\n\n` +
      `Tipe pesan yang dibalas (\`${source.rawType}\`) tidak dapat dikirim ke Saluran WhatsApp.\n\n` +
      `*Tipe Didukung:*\n` +
      `- Teks, gambar, video, GIF, video note\n` +
      `- Dokumen, stiker (statis, animasi, audio, Lottie)\n` +
      `- Audio dan pesan suara`
    )
  }

  const channel = await resolveChannelAccess(conn, target)

  if (!channel.found) {
    return await m.reply(
      `*Saluran Tidak Ditemukan*\n\n` +
      `Saluran WhatsApp target tidak dapat ditemukan.\n` +
      `Pastikan tautan undangan atau ID saluran benar dan masih aktif.`
    )
  }

  if (channel.state !== 'ACTIVE') {
    return await m.reply(
      `*Saluran Tidak Aktif*\n\n` +
      `Saluran tujuan sedang tidak aktif sehingga tidak dapat menerima kiriman baru.\n\n` +
      `- Saluran : ${channel.name}\n` +
      `- Status : \`${channel.state}\``
    )
  }

  if (!channel.isAdmin) {
    return await m.reply(
      `*Izin Bot Diperlukan*\n\n` +
      `Akun bot bukan admin pada saluran tersebut sehingga tidak memiliki izin publikasi.\n\n` +
      `- Saluran : ${channel.name}\n` +
      `- ID : \`${channel.jid}\`\n` +
      `- Peran Bot : \`${channel.role}\``
    )
  }

  // 3. Work: convert/build channel-ready media or sticker payload and publish.
  const built = await buildChannelPayload(conn, source)
  await publishToChannel(conn, channel.jid, built)

  // 4. Deliver: confirm successful newsletter publication.
  return await m.reply(
    `*Publikasi Saluran Berhasil*\n\n` +
    `Konten telah dipublikasikan ke saluran tujuan.\n\n` +
    `*Detail:*\n` +
    `- Saluran : ${channel.name}\n` +
    `- ID : \`${channel.jid}\`\n` +
    `- Peran : \`${channel.role}\`\n` +
    `- Tipe : \`${built.label}\``
  )
}

handler.help = ['pushch <tautan|id>']
handler.tags = ['owner']
handler.command = ['pushch', 'sendch', 'chpush']
handler.owner = true

export default handler
