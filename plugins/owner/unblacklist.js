import { jidNormalizedUser } from '@rexxhayanasi/elaina-baileys'
import store from '../../utils/store.js'

const handler = async (m, { args, usedPrefix, command }) => {
  let targetJid = null
  const firstArg = (args[0] || '').trim()
  const numericOnly = firstArg.replace(/[^0-9]/g, '')
  const looksLikePhone = /^[+\d][\d\s-]{5,18}$/.test(firstArg) && numericOnly.length >= 6 && numericOnly.length <= 16

  if (m.quoted) {
    targetJid = m.quoted.sender
  } else if (m.mentionedJid && m.mentionedJid.length > 0) {
    targetJid = m.mentionedJid[0]
  } else if (firstArg && firstArg.endsWith('@g.us')) {
    targetJid = firstArg
  } else if (firstArg && looksLikePhone) {
    targetJid = `${numericOnly}@s.whatsapp.net`
  } else if (!firstArg && m.isGroup) {
    targetJid = m.chat
  }

  // 1. GUARD & VALIDATE — tolak argumen tidak valid atau tampilkan panduan.
  if (!targetJid) {
    if (firstArg) {
      return await m.reply(
        `*Target Tidak Valid*\n\n` +
        `Argumen \`${firstArg}\` bukan nomor telepon, mention, atau JID grup yang valid.\n\n` +
        `*Format:*\n` +
        `\`${usedPrefix}${command} [target]\`\n\n` +
        `*Contoh:*\n` +
        `\`${usedPrefix}${command} 628123456789\``
      )
    }

    return await m.reply(
      `*Hapus Blacklist*\n\n` +
      `Keluarkan pengguna atau grup dari daftar hitam.\n\n` +
      `*Metode Target:*\n` +
      `- Balas pesan pengguna\n` +
      `- Mention pengguna (\`@user\`)\n` +
      `- Nomor telepon (mis. \`628123456789\`)\n` +
      `- JID grup (\`...@g.us\`) atau jalankan langsung di dalam grup\n\n` +
      `*Format:*\n` +
      `\`${usedPrefix}${command} [target]\`\n\n` +
      `*Contoh:*\n` +
      `\`${usedPrefix}${command} 628123456789\``
    )
  }

  const normalizedTarget = jidNormalizedUser(targetJid)

  // 2. WORK — hapus target dari database blacklist SQLite.
  const removed = store.removeBlacklist(normalizedTarget)

  if (!removed) {
    return await m.reply(
      `*Target Tidak Ditemukan*\n\n` +
      `Target \`${normalizedTarget}\` tidak sedang berada di daftar hitam.`
    )
  }

  // 3. DELIVER — konfirmasi penghapusan berhasil.
  return await m.reply(
    `*Blacklist Berhasil Dihapus*\n\n` +
    `- Target : \`${normalizedTarget}\`\n` +
    `- Status : \`Diizinkan Kembali\``
  )
}

handler.help = ['unblacklist [target]']
handler.tags = ['owner']
handler.command = ['unblacklist', 'unban', 'unblockchat']
handler.owner = true

export default handler
