import {
  proto,
  prepareWAMessageMedia,
  generateWAMessageFromContent
} from '@rexxhayanasi/elaina-baileys'
import {
  downloadMedia,
  convertBufferToPtt,
  extractViewOnceMessage,
  getMessageContent
} from '../../utils/myfunction.js'
import { createSticker } from '../../utils/sticker.js'
import store from '../../utils/store.js'

const CHANNEL_URL_REGEX = /(?:https?:\/\/)?(?:www\.)?(?:whatsapp\.com|wa\.me)\/channel\/([A-Za-z0-9_-]+)/i
const CHANNEL_JID_REGEX = /^(\d{10,25})@newsletter$/i
const CHANNEL_ID_REGEX = /^\d{10,25}$/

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

// Inspect WebP chunks (VP8X animation bit, ANIM, ANMF) to detect animated stickers reliably.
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

// Parse a WhatsApp Channel invite link, newsletter JID, or numeric channel ID.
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

// Resolve channel metadata and verify whether the bot is an admin or owner.
async function resolveChannelAccess(conn, target) {
  let metadata = await conn.newsletterMetadata(target.type, target.key)
  if (!metadata || !metadata.id) {
    return { found: false }
  }

  const channelJid = metadata.id
  let role = String(metadata.viewer_metadata?.role || '').toUpperCase()

  // Invite lookups occasionally omit viewer_metadata; re-query by JID to confirm role.
  if (target.type === 'invite' && !role) {
    const jidMetadata = await conn.newsletterMetadata('jid', channelJid)
    if (jidMetadata?.id) {
      metadata = jidMetadata
      role = String(metadata.viewer_metadata?.role || '').toUpperCase()
    }
  }

  // Fallback to subscribed channel list if viewer_metadata.role is still absent.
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

// Inspect the quoted or current message to determine the content kind to push.
function inspectSourceContent(m, extraText) {
  if (m.quoted) {
    // Route all view-once replies through ExtracViewOnceMessageTYPE during the work phase.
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

    return { kind: 'unsupported', rawType: m.quoted.type || 'unknown' }
  }

  // Allow media directly attached to the command message itself.
  if (m.msg?.imageMessage) {
    return { kind: 'image', msg: m.msg, node: m.msg.imageMessage, caption: extraText }
  }
  if (m.msg?.videoMessage) {
    return { kind: 'video', msg: m.msg, node: m.msg.videoMessage, caption: extraText }
  }
  if (m.msg?.documentMessage) {
    return { kind: 'document', msg: m.msg, node: m.msg.documentMessage, caption: extraText }
  }

  // Allow direct text push without a reply when extra text is provided.
  if (extraText) {
    return { kind: 'text', text: extraText }
  }

  return null
}

// Build the newsletter-ready message payload for any supported content type.
async function buildChannelPayload(conn, source) {
  if (source.kind === 'viewonce') {
    const extracted = await extractViewOnceMessage(conn, source.target)
    if (extracted.mediaType === 'text') {
      return {
        payload: { text: extracted.text },
        label: 'View Once Text'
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
      label: 'Text'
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
      label: 'Image'
    }
  }

  if (source.kind === 'video') {
    const isGif = Boolean(node.gifPlayback)
    return {
      payload: {
        video: rawBuffer,
        mimetype: node.mimetype || 'video/mp4',
        gifPlayback: isGif,
        ...(source.caption ? { caption: source.caption } : {}),
        ...(node.seconds ? { seconds: node.seconds } : {}),
        ...(node.width ? { width: node.width } : {}),
        ...(node.height ? { height: node.height } : {})
      },
      label: isGif ? 'GIF' : 'Video'
    }
  }

  if (source.kind === 'ptv') {
    return {
      payload: {
        video: rawBuffer,
        mimetype: node.mimetype || 'video/mp4',
        ...(source.caption ? { caption: source.caption } : {}),
        ...(node.seconds ? { seconds: node.seconds } : {})
      },
      label: 'Video'
    }
  }

  if (source.kind === 'document') {
    return {
      payload: {
        document: rawBuffer,
        fileName: node.fileName || node.title || 'document',
        mimetype: node.mimetype || 'application/octet-stream',
        ...(source.caption ? { caption: source.caption } : {}),
        ...(node.pageCount ? { pageCount: node.pageCount } : {})
      },
      label: `Document (${node.fileName || node.title || 'file'})`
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
      // Normalize non-WebP buffers into valid WebP; preserve original WebP for static, animated, and avatar stickers.
      stickerBuffer = isWebPBuffer(rawBuffer) ? rawBuffer : await createSticker(rawBuffer)
      isAnimated = Boolean(node.isAnimated) || isAnimatedWebP(stickerBuffer)
      stickerMimetype = 'image/webp'
    }

    // Check whether this sticker carries an embedded audio track (audioStickerMessage).
    // If WhatsApp stripped audioMessage inside quotedMessage, recover it from the SQLite message store.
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
      const ptt = await convertBufferToPtt(rawAudio)

      return {
        isAudioSticker: true,
        stickerBuffer,
        audioBuffer: ptt.buffer,
        stickerOptions: {
          mimetype: stickerMimetype,
          isAnimated,
          ...(isLottie ? { isLottie: true } : {}),
          width: node.width || 512,
          height: node.height || 512
        },
        audioOptions: {
          mimetype: 'audio/ogg; codecs=opus',
          seconds: ptt.seconds || audioNode.seconds || 0
        },
        label: 'Audio Sticker'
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
        label: 'Sticker (Lottie)'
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
      label: isAnimated ? 'Sticker (Animated)' : 'Sticker (Static)'
    }
  }

  if (source.kind === 'audio') {
    // Channels only support PTT voice notes, so all audio is transcoded to OGG/Opus with duration and waveform.
    const ptt = await convertBufferToPtt(rawBuffer)
    return {
      payload: {
        audio: ptt.buffer,
        mimetype: 'audio/ogg; codecs=opus',
        ptt: true,
        seconds: ptt.seconds || node.seconds || 0,
        waveform: ptt.waveform
      },
      label: 'Voice Note (PTT)'
    }
  }

  throw new Error(`Unsupported content kind: ${source.kind}`)
}

// Publish either standard content or an audioStickerMessage to the target channel.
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
  // 1. GUARD — contextual explanation when the channel link or ID is missing.
  if (!args[0]) {
    return await m.reply(
      `*Channel Push*\n\n` +
      `Publish a replied message to a WhatsApp Channel where the bot is an administrator.\n\n` +
      `*Supported content:*\n` +
      `- Text messages\n` +
      `- Images, videos, GIFs, and video notes\n` +
      `- Documents\n` +
      `- All stickers (static, animated, avatar, and Lottie)\n` +
      `- Audio and voice notes (auto-converted to PTT)\n\n` +
      `Format: ${usedPrefix}${command} <channel_link|channel_id> [caption]\n\n` +
      `Example:\n` +
      `Reply to any message with ${usedPrefix}${command} https://whatsapp.com/channel/0029VaXXXXXX\n` +
      `Reply to any message with ${usedPrefix}${command} 120363XXXXXXXXXX@newsletter`
    )
  }

  // 2. VALIDATE — check target channel syntax and verify replied or attached content exists.
  const target = parseChannelTarget(args[0])
  if (!target) {
    return await m.reply(
      `*Invalid Channel Target*\n\n` +
      `Provide a valid WhatsApp Channel invite link or channel ID.\n\n` +
      `*Accepted formats:*\n` +
      `- Invite link: https://whatsapp.com/channel/0029VaXXXXXX\n` +
      `- Newsletter JID: 120363XXXXXXXXXX@newsletter\n` +
      `- Numeric ID: 120363XXXXXXXXXX\n\n` +
      `Example:\n` +
      `Reply to a message with ${usedPrefix}${command} https://whatsapp.com/channel/0029VaXXXXXX`
    )
  }

  const extraText = args.slice(1).join(' ').trim()
  const source = inspectSourceContent(m, extraText)

  if (!source) {
    return await m.reply(
      `*No Content Found*\n\n` +
      `Reply to the message you want to push to the channel, or provide text after the channel link.\n\n` +
      `Example:\n` +
      `Reply to a message with ${usedPrefix}${command} ${args[0]}`
    )
  }

  if (source.kind === 'unsupported') {
    return await m.reply(
      `*Unsupported Media*\n\n` +
      `The replied message type (${source.rawType}) cannot be pushed to a WhatsApp Channel.\n\n` +
      `*Supported types:*\n` +
      `- Text, image, video, GIF, video note\n` +
      `- Document, sticker (static, animated, Lottie)\n` +
      `- Audio and voice note`
    )
  }

  // Verify channel existence, active state, and bot admin role before notifying or processing media.
  const channel = await resolveChannelAccess(conn, target)

  if (!channel.found) {
    return await m.reply(
      `*Channel Not Found*\n\n` +
      `The specified WhatsApp Channel could not be resolved.\n` +
      `Verify that the invite link or channel ID is valid and try again.`
    )
  }

  if (channel.state !== 'ACTIVE') {
    return await m.reply(
      `*Channel Unavailable*\n\n` +
      `This channel is currently inactive and cannot accept new posts.\n\n` +
      `- Channel : ${channel.name}\n` +
      `- Status  : ${channel.state}`
    )
  }

  if (!channel.isAdmin) {
    return await m.reply(
      `*Bot Permission Required*\n\n` +
      `The bot is not an administrator of this channel and cannot publish messages.\n\n` +
      `- Channel  : ${channel.name}\n` +
      `- ID       : ${channel.jid}\n` +
      `- Bot Role : ${channel.role}\n\n` +
      `Promote the bot account to channel admin before pushing content.`
    )
  }

  // 3. WORK — prepare content and publish to the channel. No try/catch.
  const built = await buildChannelPayload(conn, source)
  await publishToChannel(conn, channel.jid, built)

  // 5. DELIVER — confirm successful publication.
  return await m.reply(
    `*Channel Push Completed*\n\n` +
    `Your content has been published to the channel.\n\n` +
    `- Channel : ${channel.name}\n` +
    `- ID      : ${channel.jid}\n` +
    `- Role    : ${channel.role}\n` +
    `- Type    : ${built.label}`
  )
}

handler.help = ['pushch <link|id>']
handler.tags = ['owner']
handler.command = ['pushch', 'sendch', 'chpush']
handler.owner = true

export default handler
