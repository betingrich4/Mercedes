import { createCanvas } from '@napi-rs/canvas'
import sharp from 'sharp'
import { createSticker } from '../../utils/sticker.js'

// Word-wrap text into lines that fit within maxWidth at the active canvas font.
function wrapLines(ctx, text, maxWidth) {
  const words = text.trim().split(/\s+/)
  const lines = []
  let current = ''

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word
    if (ctx.measureText(candidate).width <= maxWidth) {
      current = candidate
    } else {
      if (current) lines.push(current)
      current = word
    }
  }
  if (current) lines.push(current)
  return lines
}

// Render a pink Brat Girl 512x512 sticker locally using @napi-rs/canvas + subtle blur.
async function renderBratGirlImage(text) {
  const size = 512
  const padding = 36
  const maxWidth = size - padding * 2
  const maxHeight = size - padding * 2

  const canvas = createCanvas(size, size)
  const ctx = canvas.getContext('2d')

  ctx.fillStyle = '#ffb6d9'
  ctx.fillRect(0, 0, size, size)

  let fontSize = 110
  let lines = []
  while (fontSize >= 24) {
    ctx.font = `600 ${fontSize}px Arial, Helvetica, sans-serif`
    lines = wrapLines(ctx, text, maxWidth)
    const widest = Math.max(...lines.map((l) => ctx.measureText(l).width), 0)
    const totalHeight = lines.length * fontSize * 1.15
    if (widest <= maxWidth && totalHeight <= maxHeight) break
    fontSize -= 4
  }

  ctx.fillStyle = '#1a0010'
  ctx.textBaseline = 'top'
  const lineHeight = fontSize * 1.15
  const startY = (size - lines.length * lineHeight) / 2

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const words = line.split(' ')
    const y = startY + i * lineHeight

    if (words.length > 1 && i < lines.length - 1) {
      const totalWordsWidth = words.reduce((sum, w) => sum + ctx.measureText(w).width, 0)
      const gap = (maxWidth - totalWordsWidth) / (words.length - 1)
      let x = padding
      for (const word of words) {
        ctx.fillText(word, x, y)
        x += ctx.measureText(word).width + gap
      }
    } else {
      ctx.fillText(line, padding, y)
    }
  }

  const rawPng = canvas.toBuffer('image/png')
  return await sharp(rawPng).blur(1.0).png().toBuffer()
}

const handler = async (m, { conn, text, usedPrefix, command }) => {
  const cleanText = (text || '').trim()

  // 1. GUARD — tampilkan panduan saat teks kosong.
  if (!cleanText) {
    return await m.reply(
      `*Stiker Brat Pink*\n\n` +
      `Ubah teks menjadi stiker bergaya Brat bertema merah muda.\n\n` +
      `*Format:*\n` +
      `\`${usedPrefix}${command} <teks>\`\n\n` +
      `*Ketentuan:*\n` +
      `- Panjang maksimal : \`100\` karakter\n\n` +
      `*Contoh:*\n` +
      `\`${usedPrefix}${command} halo dunia\``
    )
  }

  // 2. VALIDATE — tolak teks yang melebihi batas karakter.
  if (cleanText.length > 100) {
    return await m.reply(
      `*Teks Terlalu Panjang*\n\n` +
      `Panjang teks maksimal \`100\` karakter.\n` +
      `- Input kamu : \`${cleanText.length}\` karakter\n` +
      `- Kelebihan : \`${cleanText.length - 100}\` karakter`
    )
  }

  // 3. WORK — render gambar lokal dan konversi ke stiker WebP.
  const imageBuffer = await renderBratGirlImage(cleanText)
  const stickerBuffer = await createSticker(imageBuffer)

  // 4. DELIVER — kirim stiker hasil konversi.
  return await conn.sendMessage(m.chat, { sticker: stickerBuffer }, { quoted: m })
}

handler.help = ['bratg <teks>']
handler.tags = ['fun']
handler.command = ['bratg']

export default handler
