import {
  extractViewOnceMessage,
  convertBufferToPtt,
  probeVideoMetadata
} from '../../utils/myfunction.js'

const handler = async (m, { conn, usedPrefix, command }) => {
  const target = m.quoted

  // 1. GUARD — tampilkan panduan bila tidak membalas pesan.
  if (!target) {
    return await m.reply(
      `*Buka Pesan Sekali Lihat*\n\n` +
      `Buka kembali pesan sekali lihat (foto, video, pesan suara, video note, dokumen, stiker, atau teks).\n\n` +
      `*Cara Penggunaan:*\n` +
      `Balas pesan sekali lihat dengan \`${usedPrefix}${command}\``
    )
  }

  // 2. VALIDATE — tolak bila pesan yang dibalas bukan sekali lihat.
  if (!target.isViewOnce) {
    return await m.reply(
      `*Bukan Pesan Sekali Lihat*\n\n` +
      `Pesan yang kamu balas (\`${target.type || 'tidak diketahui'}\`) bukan pesan sekali lihat.\n` +
      `Balas pesan yang bertanda sekali lihat dengan \`${usedPrefix}${command}\`.`
    )
  }

  // 3. WORK — ekstrak konten sekali lihat melalui extractor dan cache SQLite.
  const result = await extractViewOnceMessage(conn, target)

  // 4. DELIVER — kirim media hasil ekstraksi dalam kualitas HD.
  if (result.mediaType === 'text') {
    return await m.reply(
      `*Teks Sekali Lihat*\n\n` +
      `${result.text}`
    )
  }

  if (result.mediaType === 'video' || result.mediaType === 'ptv') {
    const { hasAudio: _hasAudio, ...videoMeta } = await probeVideoMetadata(result.buffer)
    return await conn.sendMessage(
      m.chat,
      {
        video: result.buffer,
        hd: true,
        mimetype: result.mimetype || 'video/mp4',
        ...videoMeta,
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
        fileName: result.fileName || 'dokumen',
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
      hd: true,
      mimetype: result.mimetype || 'image/jpeg',
      ...(result.caption ? { caption: result.caption } : {})
    },
    { quoted: m }
  )
}

handler.help = ['rvo', 'readvo', 'viewonce']
handler.tags = ['tools']
handler.command = ['readvo', 'rvo', 'viewonce']

export default handler
