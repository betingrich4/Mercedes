/**
 * @file plugins/tools/rvo.js
 * Extracts and forwards View-Once text and media messages across companion caches and PDO fallback.
 */

import {
  extractViewOnceSafe,
  convertBufferToPtt,
  probeVideoMetadata
} from '../../utils/myfunction.js'

const handler = async (m, { conn, usedPrefix, command }) => {
  const target = m.quoted || (m.isViewOnce ? m : null)

  // 1. Guard: require a quoted or direct View-Once message.
  if (!target) {
    return await m.reply(
      `*Buka Pesan Sekali Lihat*\n\n` +
      `Buka kembali pesan sekali lihat (foto, video, pesan suara, video note, dokumen, stiker, atau teks).\n\n` +
      `*Cara Penggunaan:*\n` +
      `Balas pesan sekali lihat dengan \`${usedPrefix}${command}\``
    )
  }

  // 2. Validate: verify target message carries View-Once metadata.
  if (!target.isViewOnce) {
    return await m.reply(
      `*Bukan Pesan Sekali Lihat*\n\n` +
      `Pesan yang kamu balas (\`${target.type || 'tidak diketahui'}\`) bukan pesan sekali lihat.\n` +
      `Balas pesan yang bertanda sekali lihat dengan \`${usedPrefix}${command}\`.`
    )
  }

  // 3. Work: recover payload through RAM, SQLite, CRMDB, and PDO resend layers.
  const outcome = await extractViewOnceSafe(conn, target)
  if (!outcome.ok) {
    const activeProfile = outcome.profile
    const profileHint = activeProfile && !activeProfile.supportsViewOnce
      ? `\n\n*Profil Sesi Saat Ini:* \`${activeProfile.id}\` (${activeProfile.label})\nUntuk menerima payload View-Once di WhatsApp, re-pair ulang sesi menggunakan profil \`android\` (WA Biasa) atau \`smb_android\` (WA Business).`
      : ''

    if (outcome.code === 'WITHHELD_BY_WHATSAPP') {
      return await m.reply(
        `*Media Sekali Lihat Dibatasi WhatsApp*\n\n` +
        `Server WhatsApp hanya mengirimkan placeholder kosong (\`unavailable\`) ke perangkat tertaut sehingga media aslinya tidak pernah diterima bot.\n\n` +
        `*Detail:*\n` +
        `- Status : \`Diblokir sisi server/pengirim WhatsApp\`\n` +
        `- Catatan : \`Hanya bisa dibuka langsung di ponsel utama\`` +
        profileHint
      )
    }

    if (outcome.code === 'EMPTY_BUFFER') {
      return await m.reply(
        `*Media Sekali Lihat Kosong*\n\n` +
        `Unduhan dari server WhatsApp menghasilkan berkas \`0 byte\` atau payload telah dibersihkan sebelum sempat diunduh.` +
        profileHint
      )
    }

    if (outcome.code === 'UNSUPPORTED') {
      return await m.reply(
        `*Format Sekali Lihat Tidak Didukung*\n\n` +
        `${outcome.message}`
      )
    }

    return await m.reply(
      `*Konten Sekali Lihat Tidak Tersedia*\n\n` +
      `${outcome.message}\n\n` +
      `*Penyebab Umum:*\n` +
      `- Server WhatsApp menahan payload untuk perangkat tertaut (\`unavailable\`)\n` +
      `- Pesan dikirim sebelum bot menyala atau tautan media sudah kedaluwarsa` +
      profileHint
    )
  }

  const result = outcome.result

  // 4. Deliver: dispatch extracted View-Once content in original format with HD flags.
  if (result.mediaType === 'text') {
    return await m.reply(
      `*Teks Sekali Lihat*\n\n` +
      `${result.text}`
    )
  }

  if (result.mediaType !== 'text' && (!Buffer.isBuffer(result.buffer) || result.buffer.length === 0)) {
    return await m.reply(
      `*Media Sekali Lihat Kosong*\n\n` +
      `Buffer media hasil ekstraksi bernilai kosong (\`0 byte\`).`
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
