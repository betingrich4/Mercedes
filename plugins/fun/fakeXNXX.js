import { createCanvas } from '@napi-rs/canvas'
import { createSticker } from '../../utils/sticker.js'

function wrapText(ctx, text, maxWidth) {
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

// Render an XNXX-style dark blue comment card locally as a 512x512 PNG.
function renderCommentCard({ name, quote, likes, dislikes }) {
  const width = 512
  const height = 512
  const canvas = createCanvas(width, height)
  const ctx = canvas.getContext('2d')

  // Outer transparent padding for crisp sticker framing
  ctx.clearRect(0, 0, width, height)

  // Comment card box
  const cardX = 18
  const cardY = 120
  const cardW = width - 36
  const cardH = 272
  const radius = 14

  ctx.fillStyle = '#000055'
  ctx.strokeStyle = '#1f44b5'
  ctx.lineWidth = 3
  ctx.beginPath()
  ctx.roundRect(cardX, cardY, cardW, cardH, radius)
  ctx.fill()
  ctx.stroke()

  // Header bar with avatar badge & username
  const avatarX = cardX + 24
  const avatarY = cardY + 24
  ctx.fillStyle = '#1a3a9c'
  ctx.beginPath()
  ctx.arc(avatarX + 20, avatarY + 20, 20, 0, Math.PI * 2)
  ctx.fill()

  ctx.fillStyle = '#ffffff'
  ctx.font = 'bold 22px Arial, Helvetica, sans-serif'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText((name[0] || 'U').toUpperCase(), avatarX + 20, avatarY + 21)

  ctx.textAlign = 'left'
  ctx.textBaseline = 'top'
  ctx.fillStyle = '#60a5fa'
  ctx.font = 'bold 24px Arial, Helvetica, sans-serif'
  ctx.fillText(name.slice(0, 24), avatarX + 52, avatarY + 4)

  ctx.fillStyle = '#94a3b8'
  ctx.font = '15px Arial, Helvetica, sans-serif'
  ctx.fillText('just now', avatarX + 52, avatarY + 32)

  // Divider line
  ctx.strokeStyle = 'rgba(255,255,255,0.14)'
  ctx.lineWidth = 1
  ctx.beginPath()
  ctx.moveTo(cardX + 20, cardY + 78)
  ctx.lineTo(cardX + cardW - 20, cardY + 78)
  ctx.stroke()

  // Quote body (auto-sized to fit up to 4 lines cleanly)
  const textMaxW = cardW - 48
  let fontSize = 24
  let lines = []
  while (fontSize >= 16) {
    ctx.font = `400 ${fontSize}px Arial, Helvetica, sans-serif`
    lines = wrapText(ctx, quote, textMaxW)
    if (lines.length <= 4) break
    fontSize -= 2
  }
  lines = lines.slice(0, 4)

  ctx.fillStyle = '#f8fafc'
  const lineHeight = fontSize * 1.35
  for (let i = 0; i < lines.length; i++) {
    ctx.fillText(lines[i], cardX + 24, cardY + 94 + i * lineHeight)
  }

  // Footer: likes & dislikes badges
  const footerY = cardY + cardH - 46
  ctx.font = 'bold 18px Arial, Helvetica, sans-serif'

  ctx.fillStyle = '#22c55e'
  ctx.fillText(`+${likes}`, cardX + 24, footerY)

  ctx.fillStyle = '#ef4444'
  ctx.fillText(`-${dislikes}`, cardX + 115, footerY)

  ctx.fillStyle = '#94a3b8'
  ctx.font = '16px Arial, Helvetica, sans-serif'
  ctx.fillText('Reply', cardX + 210, footerY + 2)

  return canvas.toBuffer('image/png')
}

const handler = async (m, { conn, text, usedPrefix, command }) => {
  // 1. GUARD — contextual explanation when input or pipe delimiter is missing.
  if (!text || !text.includes('|')) {
    return await m.reply(
      `*Fake XNXX Sticker*\n\n` +
      `Format: ${usedPrefix}${command} name|quote|likes|dislikes\n\n` +
      `Example:\n` +
      `${usedPrefix}${command} agas|sample quote|99|0\n\n` +
      `Note: likes & dislikes are optional (default 0)`
    )
  }

  // 2. VALIDATE — contextual explanation when mandatory parameters are empty.
  const [name, quote, likes, dislikes] = text.split('|').map((v) => v.trim())

  if (!name || !quote) {
    return await m.reply(
      `*Invalid Format*\n\n` +
      `Both name and quote are required.\n\n` +
      `Format: ${usedPrefix}${command} name|quote|likes|dislikes\n\n` +
      `Example:\n` +
      `${usedPrefix}${command} agas|sample quote|99|0`
    )
  }

  // 3. WORK — render locally with @napi-rs/canvas and convert to WebP sticker. No try/catch.
  const safeLikes = parseInt(likes, 10) || 0
  const safeDislikes = parseInt(dislikes, 10) || 0
  const imageBuffer = renderCommentCard({ name, quote, likes: safeLikes, dislikes: safeDislikes })
  const stickerBuffer = await createSticker(imageBuffer)

  // 4. DELIVER — return the send call.
  return await conn.sendMessage(m.chat, { sticker: stickerBuffer }, { quoted: m })
}

handler.help = ['fakexnxx name|quote|likes|dislikes']
handler.tags = ['fun']
handler.command = ['fakexnxx']

export default handler
