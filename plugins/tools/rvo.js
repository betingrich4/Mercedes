import {
  extractViewOnceMessage,
  convertBufferToPtt
} from '../../utils/myfunction.js'

const handler = async (m, { conn, usedPrefix, command }) => {
  // 1. GUARD — contextual explanation when the replied target is not a view-once message.
  const target = m.quoted

  if (!target || !target.isViewOnce) {
    return await m.reply(
      `*Read View Once*\n\n` +
      `Reply to any view-once message (text, photo, video, voice note, video note, document, or sticker) to reveal it.\n\n` +
      `Example:\n` +
      `Reply to a view-once message with ${usedPrefix}${command}`
    )
  }

  // 2. WORK — extract via per-socket ExtracViewOnceMessageTYPE + SQLite fallback. No try/catch.
  const result = await extractViewOnceMessage(conn, target)

  // 4. DELIVER — return the send call for every supported view-once type.
  if (result.mediaType === 'text') {
    return await m.reply(
      `*View Once Text*\n\n` +
      `${result.text}`
    )
  }

  if (result.mediaType === 'video' || result.mediaType === 'ptv') {
    return await conn.sendMessage(
      m.chat,
      {
        video: result.buffer,
        mimetype: result.mimetype || 'video/mp4',
        ...(result.caption ? { caption: result.caption } : {})
      },
      { quoted: m }
    )
  }

  if (result.mediaType === 'audio') {
    const ptt = await convertBufferToPtt(result.buffer)
    return await conn.sendMessage(
      m.chat,
      {
        audio: ptt.buffer,
        mimetype: 'audio/ogg; codecs=opus',
        ptt: true,
        seconds: ptt.seconds,
        waveform: ptt.waveform
      },
      { quoted: m }
    )
  }

  if (result.mediaType === 'document') {
    return await conn.sendMessage(
      m.chat,
      {
        document: result.buffer,
        fileName: result.fileName || 'document',
        mimetype: result.mimetype || 'application/octet-stream',
        ...(result.caption ? { caption: result.caption } : {})
      },
      { quoted: m }
    )
  }

  if (result.mediaType === 'sticker') {
    return await conn.sendMessage(
      m.chat,
      {
        sticker: result.buffer,
        mimetype: result.mimetype || 'image/webp',
        ...(result.isAnimated ? { isAnimated: true } : {}),
        ...(result.isLottie ? { isLottie: true } : {})
      },
      { quoted: m }
    )
  }

  return await conn.sendMessage(
    m.chat,
    {
      image: result.buffer,
      mimetype: result.mimetype || 'image/jpeg',
      ...(result.caption ? { caption: result.caption } : {})
    },
    { quoted: m }
  )
}

handler.help = ['readvo <reply to view-once message>']
handler.tags = ['tools']
handler.command = ['readvo', 'rvo', 'viewonce']

export default handler
