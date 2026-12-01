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

// Render an authentic Brat-style 512x512 PNG locally using @napi-rs/canvas + subtle Gaussian blur.
async function renderBratImage(text, { bgColor = '#ffffff', textColor = '#000000' } = {}) {
  const size = 512
  const padding = 36
  const maxWidth = size - padding * 2
  const maxHeight = size - padding * 2

  const canvas = createCanvas(size, size)
  const ctx = canvas.getContext('2d')

  ctx.fillStyle = bgColor
  ctx.fillRect(0, 0, size, size)

  // Find the largest font size that fits cleanly inside the 512x512 canvas.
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

    // Justify multi-word lines for the classic stretched Brat album cover typography.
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
  // 1. GUARD — contextual explanation when text input is missing.
  if (!text) {
    return await m.reply(
      `*Brat Sticker*\n\n` +
      `Convert your text into a Brat style sticker.\n\n` +
      `Example:\n` +
      `${usedPrefix}${command} sample text`
    )
  }

  // 2. VALIDATE — contextual explanation when input length limit is exceeded.
  if (text.length > 100) {
    return await m.reply(
      `*Input Too Long*\n\n` +
      `The text must not exceed 100 characters.\n` +
      `Your input contains ${text.length} characters.`
    )
  }

  // 3. WORK — render locally with @napi-rs/canvas and convert to WebP sticker. No try/catch.
  const imageBuffer = await renderBratImage(text, { bgColor: '#ffffff', textColor: '#000000' })
  const stickerBuffer = await createSticker(imageBuffer)

  // 4. DELIVER — return the send call.
  return await conn.sendMessage(m.chat, { sticker: stickerBuffer }, { quoted: m })
}

handler.help = ['brat <text>']
handler.tags = ['fun']
handler.command = ['brat']

export default handler
