import store from '../../utils/store.js'

function formatRemaining(expiresAt) {
  if (!expiresAt || expiresAt <= 0) return 'Permanen'
  const diff = expiresAt - Date.now()
  if (diff <= 0) return 'Kedaluwarsa'

  const seconds = Math.floor((diff / 1000) % 60)
  const minutes = Math.floor((diff / (1000 * 60)) % 60)
  const hours = Math.floor((diff / (1000 * 60 * 60)) % 24)
  const days = Math.floor(diff / (1000 * 60 * 60 * 24))

  const parts = []
  if (days > 0) parts.push(`${days} hari`)
  if (hours > 0) parts.push(`${hours} jam`)
  if (minutes > 0) parts.push(`${minutes} menit`)
  if (seconds > 0) parts.push(`${seconds} detik`)
  return parts.join(' ') || '< 1 detik'
}

const handler = async (m) => {
  // 1. WORK — ambil seluruh entri blacklist aktif dari SQLite.
  const activeBlacklists = store.listBlacklists()

  // 2. DELIVER — kirim daftar entri aktif atau pemberitahuan kosong.
  if (activeBlacklists.length === 0) {
    return await m.reply(
      `*Daftar Blacklist Aktif*\n\n` +
      `Saat ini tidak ada pengguna atau grup yang masuk daftar hitam.`
    )
  }

  const lines = [`*Daftar Blacklist Aktif (${activeBlacklists.length})*`, '']
  activeBlacklists.forEach((item, index) => {
    const remaining = formatRemaining(item.expiresAt)
    const typeLabel = item.type === 'chat' ? 'Grup' : 'Pengguna'
    lines.push(`${index + 1}. \`${item.targetJid}\` (\`${typeLabel}\`)`)
    lines.push(`- Sisa Waktu : \`${remaining}\``)
    lines.push(`- Alasan : ${item.reason}`)
    lines.push('')
  })

  return await m.reply(lines.join('\n').trim())
}

handler.help = ['listblacklist']
handler.tags = ['owner']
handler.command = ['listblacklist', 'listban']
handler.owner = true

export default handler
