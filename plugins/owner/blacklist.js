import { jidNormalizedUser } from '@rexxhayanasi/elaina-baileys'
import store from '../../utils/store.js'
import { getConfig } from '../../utils/myfunction.js'

const DURATION_REGEX = /^(\d+)([smhd])$/i
const PERMANENT_KEYWORDS = ['0', 'perm', 'permanent', 'permanen']

function parseDuration(str) {
  if (!str) return 0
  const clean = str.trim().toLowerCase()
  if (PERMANENT_KEYWORDS.includes(clean)) return 0

  const match = clean.match(DURATION_REGEX)
  if (!match) return null

  const val = parseInt(match[1], 10)
  if (val <= 0) return null
  const unit = match[2]

  switch (unit) {
    case 's': return val * 1000
    case 'm': return val * 60 * 1000
    case 'h': return val * 60 * 60 * 1000
    case 'd': return val * 24 * 60 * 60 * 1000
    default: return null
  }
}

function isDurationToken(str) {
  if (!str) return false
  const clean = str.trim().toLowerCase()
  return PERMANENT_KEYWORDS.includes(clean) || DURATION_REGEX.test(clean)
}

function formatDuration(ms) {
  if (ms <= 0) return 'Permanen'
  const seconds = Math.floor((ms / 1000) % 60)
  const minutes = Math.floor((ms / (1000 * 60)) % 60)
  const hours = Math.floor((ms / (1000 * 60 * 60)) % 24)
  const days = Math.floor(ms / (1000 * 60 * 60 * 24))

  const parts = []
  if (days > 0) parts.push(`${days} hari`)
  if (hours > 0) parts.push(`${hours} jam`)
  if (minutes > 0) parts.push(`${minutes} menit`)
  if (seconds > 0) parts.push(`${seconds} detik`)
  return parts.join(' ') || '0 detik'
}

const handler = async (m, { args, usedPrefix, command }) => {
  let targetJid = null
  let type = 'user'
  let durationArg = null
  let reasonArg = ''

  const firstArg = (args[0] || '').trim()
  const numericOnly = firstArg.replace(/[^0-9]/g, '')
  const looksLikePhone = /^[+\d][\d\s-]{5,18}$/.test(firstArg) && numericOnly.length >= 6 && numericOnly.length <= 16

  // 1. Resolve target JID secara aman tanpa fallback yang keliru.
  if (m.quoted) {
    targetJid = m.quoted.sender
    durationArg = args[0]
    reasonArg = args.slice(1).join(' ')
  } else if (m.mentionedJid && m.mentionedJid.length > 0) {
    targetJid = m.mentionedJid[0]
    durationArg = args[1]
    reasonArg = args.slice(2).join(' ')
  } else if (firstArg && firstArg.endsWith('@g.us')) {
    targetJid = firstArg
    type = 'chat'
    durationArg = args[1]
    reasonArg = args.slice(2).join(' ')
  } else if (firstArg && looksLikePhone && !isDurationToken(firstArg)) {
    targetJid = `${numericOnly}@s.whatsapp.net`
    durationArg = args[1]
    reasonArg = args.slice(2).join(' ')
  } else if (m.isGroup && (!firstArg || isDurationToken(firstArg))) {
    targetJid = m.chat
    type = 'chat'
    durationArg = args[0]
    reasonArg = args.slice(1).join(' ')
  }

  // 2. GUARD — tampilkan panduan jika target tidak ditemukan atau argumen pertama tidak valid.
  if (!targetJid) {
    if (firstArg) {
      return await m.reply(
        `*Target Blacklist Tidak Valid*\n\n` +
        `Argumen \`${firstArg}\` bukan nomor telepon, mention, JID grup, atau format durasi yang valid.\n\n` +
        `*Format:*\n` +
        `\`${usedPrefix}${command} [target] [durasi] [alasan]\`\n\n` +
        `*Contoh:*\n` +
        `- \`${usedPrefix}${command} 628123456789 1d spam\`\n` +
        `- \`${usedPrefix}${command} @user 2h\`\n` +
        `- \`${usedPrefix}${command} 30m spam\` (di dalam grup)`
      )
    }

    return await m.reply(
      `*Manajemen Blacklist*\n\n` +
      `Tambahkan pengguna atau grup ke daftar hitam agar tidak dapat menggunakan bot.\n\n` +
      `*Metode Target:*\n` +
      `- Balas pesan pengguna\n` +
      `- Mention pengguna (\`@user\`)\n` +
      `- Nomor telepon (mis. \`628123456789\`)\n` +
      `- JID grup (\`...@g.us\`) atau jalankan langsung di dalam grup\n\n` +
      `*Format:*\n` +
      `\`${usedPrefix}${command} [target] [durasi] [alasan]\`\n\n` +
      `*Satuan Durasi:*\n` +
      `- \`s\` (detik), \`m\` (menit), \`h\` (jam), \`d\` (hari), atau \`0\`/\`permanen\`\n\n` +
      `*Contoh:*\n` +
      `- \`${usedPrefix}${command}\` (blacklist permanen grup saat ini)\n` +
      `- \`${usedPrefix}${command} 30m spam\` (blacklist grup \`30 menit\`)\n` +
      `- \`${usedPrefix}${command} 628123456789 1d spam\``
    )
  }

  // 3. VALIDATE — cegah blacklist pemilik/bot dan pastikan format durasi benar.
  const normalizedTarget = jidNormalizedUser(targetJid)
  const targetNumber = normalizedTarget.replace(/[^0-9]/g, '')
  const config = getConfig()
  const ownerNumbers = Array.isArray(config.ownerNumbers) ? config.ownerNumbers : []

  if (type === 'user' && (normalizedTarget === m.botJid || ownerNumbers.includes(targetNumber))) {
    return await m.reply(
      `*Target Tidak Diizinkan*\n\n` +
      `Pemilik bot atau akun bot sendiri (\`${normalizedTarget}\`) tidak dapat dimasukkan ke daftar hitam.`
    )
  }

  const parsedMs = parseDuration(durationArg)
  if (parsedMs === null) {
    return await m.reply(
      `*Format Durasi Tidak Valid*\n\n` +
      `Durasi \`${durationArg}\` tidak dikenali.\n` +
      `Satuan yang didukung : \`s\` (detik), \`m\` (menit), \`h\` (jam), \`d\` (hari), atau \`0\`/\`permanen\`.\n\n` +
      `*Contoh:*\n` +
      `\`${usedPrefix}${command} 30m spam\``
    )
  }

  const reason = reasonArg.trim() || 'Tidak ada alasan'

  // 4. WORK — simpan entri blacklist ke database SQLite.
  store.addBlacklist(normalizedTarget, type, reason, parsedMs)

  const durationText = parsedMs > 0 ? formatDuration(parsedMs) : 'Permanen'
  const typeLabel = type === 'chat' ? 'Grup' : 'Pengguna'

  // 5. DELIVER — kirim ringkasan blacklist yang berhasil ditambahkan.
  return await m.reply(
    `*Blacklist Berhasil Ditambahkan*\n\n` +
    `*Detail:*\n` +
    `- Target : \`${normalizedTarget}\`\n` +
    `- Tipe : \`${typeLabel}\`\n` +
    `- Durasi : \`${durationText}\`\n` +
    `- Alasan : ${reason}`
  )
}

handler.help = ['blacklist [target] [durasi] [alasan]']
handler.tags = ['owner']
handler.command = ['blacklist', 'ban', 'blockchat']
handler.owner = true

export default handler
