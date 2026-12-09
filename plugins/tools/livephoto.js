/**
 * @file plugins/tools/livephoto.js
 * Converts short videos into native WhatsApp Motion Photos (imgvid).
 */

import { downloadMedia, prepareLivePhotoMedia } from '../../utils/myfunction.js'

const MAX_LIVEPHOTO_SECONDS = 30

const handler = async (m, { conn, usedPrefix, command }) => {
  // 1. Guard: require a direct or quoted video message.
  const quoted = m.quoted
  const targetMsg = quoted ? quoted.msg : m.msg
  const targetType = quoted ? quoted.type : m.type

  const hasVideo = targetType === 'videoMessage' || Boolean(targetMsg?.videoMessage)

  if (!hasVideo) {
    if (quoted) {
      return await m.reply(
        `*Media Tidak Didukung*\n\n` +
        `Tipe pesan yang dibalas (\`${quoted.type || 'tidak diketahui'}\`) bukan video.\n` +
        `Balas atau kirim video berdurasi maksimal \`${MAX_LIVEPHOTO_SECONDS} detik\` dengan \`${usedPrefix}${command}\`.`
      )
    }

    return await m.reply(
      `*Pembuat Live Photo*\n\n` +
      `Ubah video pendek menjadi WhatsApp Live Photo (foto bergerak).\n\n` +
      `*Cara Penggunaan:*\n` +
      `- Kirim video dengan caption \`${usedPrefix}${command}\`\n` +
      `- Balas video dengan \`${usedPrefix}${command}\`\n\n` +
      `*Ketentuan:*\n` +
      `- Durasi video maksimal : \`${MAX_LIVEPHOTO_SECONDS} detik\``
    )
  }

  // 2. Validate: enforce maximum 30-second video duration.
  const videoNode = targetMsg?.videoMessage || targetMsg
  const durationSec = Number(videoNode?.seconds || 0)

  if (durationSec > MAX_LIVEPHOTO_SECONDS) {
    return await m.reply(
      `*Durasi Video Melebihi Batas*\n\n` +
      `Durasi video untuk Live Photo maksimal \`${MAX_LIVEPHOTO_SECONDS} detik\`.\n` +
      `- Durasi video kamu : \`${durationSec} detik\``
    )
  }

  // 3. Work: download video and encode H.264 stream with initial keyframe thumbnail.
  const rawVideoBuffer = await downloadMedia(targetMsg, 'video')
  const { videoBuffer, thumbBuffer } = await prepareLivePhotoMedia(rawVideoBuffer)

  // 4. Deliver: send paired image and video payload as Live Photo.
  return await conn.sendMessage(
    m.chat,
    {
      image: thumbBuffer,
      video: videoBuffer,
      caption: `*Live Photo*\n\n- Durasi : \`${durationSec > 0 ? `${durationSec} detik` : 'Otomatis'}\``
    },
    { quoted: m }
  )
}

handler.help = ['fotolive', 'livephoto', 'livepic']
handler.tags = ['tools']
handler.command = ['fotolive', 'livephoto', 'livepic']

export default handler
