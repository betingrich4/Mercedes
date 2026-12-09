/**
 * @file plugins/tools/sticker.js
 * Converts static images and short videos into EXIF-tagged WhatsApp WebP stickers.
 */

import { createSticker } from '../../utils/sticker.js'
import { downloadMedia } from '../../utils/myfunction.js'

const MAX_VIDEO_SECONDS = 10

const handler = async (m, { conn, usedPrefix, command }) => {
  // 1. Guard: require a direct or quoted image or video payload.
  const quoted = m.quoted
  const targetMsg = quoted ? quoted.msg : m.msg
  const targetType = quoted ? quoted.type : m.type

  const hasImage = targetType === 'imageMessage' || Boolean(targetMsg?.imageMessage)
  const hasVideo = targetType === 'videoMessage' || Boolean(targetMsg?.videoMessage)

  if (!hasImage && !hasVideo) {
    if (quoted) {
      return await m.reply(
        `*Media Tidak Didukung*\n\n` +
        `Tipe pesan yang dibalas (\`${quoted.type || 'tidak diketahui'}\`) tidak dapat diubah menjadi stiker.\n\n` +
        `*Format Didukung:*\n` +
        `- Gambar : \`JPG\`, \`PNG\`, \`WEBP\`\n` +
        `- Video : \`MP4\`, \`GIF\` (maksimal \`${MAX_VIDEO_SECONDS} detik\`)`
      )
    }

    return await m.reply(
      `*Pembuat Stiker*\n\n` +
      `Ubah gambar atau video pendek menjadi stiker WhatsApp.\n\n` +
      `*Cara Penggunaan:*\n` +
      `- Kirim gambar/video dengan caption \`${usedPrefix}${command}\`\n` +
      `- Balas gambar/video dengan \`${usedPrefix}${command}\`\n\n` +
      `*Ketentuan:*\n` +
      `- Format : \`JPG\`, \`PNG\`, \`GIF\`, \`MP4\`\n` +
      `- Durasi video maksimal : \`${MAX_VIDEO_SECONDS} detik\``
    )
  }

  // 2. Validate: enforce maximum 10-second duration on video inputs.
  const videoNode = targetMsg?.videoMessage || targetMsg
  const durationSec = Number(videoNode?.seconds || 0)

  if (hasVideo && durationSec > MAX_VIDEO_SECONDS) {
    return await m.reply(
      `*Durasi Video Melebihi Batas*\n\n` +
      `Durasi video untuk stiker biasa maksimal \`${MAX_VIDEO_SECONDS} detik\`.\n` +
      `- Durasi video kamu : \`${durationSec} detik\`\n\n` +
      `Potong video terlebih dahulu atau gunakan \`${usedPrefix}sa\` untuk stiker audio berdurasi lebih panjang.`
    )
  }

  // 3. Work: download source media and encode WebP sticker with EXIF metadata.
  const mediaType = hasVideo ? 'video' : 'image'
  const mediaBuffer = await downloadMedia(targetMsg, mediaType)
  const stickerBuffer = await createSticker(mediaBuffer, { isVideo: hasVideo })

  // 4. Deliver: send generated WebP sticker.
  return await conn.sendMessage(m.chat, { sticker: stickerBuffer }, { quoted: m })
}

handler.help = ['sticker', 's']
handler.tags = ['tools']
handler.command = ['sticker', 's']

export default handler
