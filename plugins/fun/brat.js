/**
 * @file plugins/fun/brat.js
 * Generates local white Brat-style text stickers rendered with Canvas and Sharp.
 */

import { createCanvas } from '@napi-rs/canvas'
import sharp from 'sharp'
import { createSticker } from '../../utils/sticker.js'

/**
 * Word-wraps text into lines that fit within `maxWidth` for the current canvas font.
 */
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

/**
 * Renders a 512x512 Brat-style PNG locally with adaptive sizing and soft blur.
 */
async function renderBratImage(text, { bgColor = '#ffffff', textColor = '#000000' } = {}) {
  const size = 512
  const padding = 36
  const maxWidth = size - padding * 2
  const maxHeight = size - padding * 2

  const canvas = createCanvas(size, size)
  const ctx = canvas.getContext('2d')

  ctx.fillStyle = bgColor
  ctx.fillRect(0, 0, size, size)

  let fontSize = 110
  let lines = []
  while (fontSize >= 24) {
    ctx.font = `500 ${fontSize}px Arial, Helvetica, sans-serif`
    lines = wrapLines(ctx, text, maxWidth)
    const widest = Math.max(...lines.map((l) => ctx.measureText(l).width), 0)
    const totalHeight = lines.length * fontSize * 1.15
    if (widest <= maxWidth && totalHeight <= maxHeight) break
    fontSize -= 4
  }

  ctx.fillStyle = textColor
  ctx.textBaseline = 'top'
  const lineHeight = fontSize * 1.15
  const startY = (size - lines.length * lineHeight) / 2

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const words = line.split(' ')
    const y = startY + i * lineHeight

    // Justify intermediate multi-word lines to match classic Brat cover spacing.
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
  return await sharp(rawPng).blur(1.1).png().toBuffer()
}

const handler = async (m, { conn, text, usedPrefix, command }) => {
  const cleanText = (text || '').trim()

  // 1. Guard: display usage instructions on empty input.
  if (!cleanText) {
    return await m.reply(
      `*Stiker Brat*\n\n` +
      `Ubah teks menjadi stiker bergaya Brat (latar putih, teks hitam).\n\n` +
      `*Format:*\n` +
      `\`${usedPrefix}${command} <teks>\`\n\n` +
      `*Ketentuan:*\n` +
      `- Panjang maksimal : \`100\` karakter\n\n` +
      `*Contoh:*\n` +
      `\`${usedPrefix}${command} halo dunia\``
    )
  }

  // 2. Validate: enforce 100-character limit.
  if (cleanText.length > 100) {
    return await m.reply(
      `*Teks Terlalu Panjang*\n\n` +
      `Panjang teks maksimal \`100\` karakter.\n` +
      `- Input kamu : \`${cleanText.length}\` karakter\n` +
      `- Kelebihan : \`${cleanText.length - 100}\` karakter`
    )
  }

  // 3. Work: render PNG locally and convert to WebP sticker.
  const imageBuffer = await renderBratImage(cleanText, { bgColor: '#ffffff', textColor: '#000000' })
  const stickerBuffer = await createSticker(imageBuffer)

  // 4. Deliver: send sticker reply.
  return await conn.sendMessage(m.chat, { sticker: stickerBuffer }, { quoted: m })
}

handler.help = ['brat <teks>']
handler.tags = ['fun']
handler.command = ['brat']

export default handler
