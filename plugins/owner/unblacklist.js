/**
 * @file plugins/owner/unblacklist.js
 * Owner command to remove user/chat blacklists by #index, target, expired sweep, or scope reset.
 */

import store from '../../utils/store.js'
import {
  isDefaultGroupBlacklistEnabled,
  unblacklistTarget,
  resolveIdentity,
  resolveCommandTarget
} from '../../utils/accessManager.js'

const handler = async (m, { conn, args, usedPrefix, command }) => {
  const firstLower = String(args[0] || '').trim().toLowerCase()
  const secondLower = String(args[1] || '').trim().toLowerCase()

  // Subcommand: purge expired or scoped blacklist entries in bulk.
  if (firstLower === 'expired' || firstLower === 'kedaluwarsa') {
    const cleaned = store.clearBlacklists('expired')
    return await m.reply(
      `*Pembersihan Blacklist Kedaluwarsa*\n\n` +
      `- Entri Dihapus : \`${cleaned}\`\n` +
      `- Sisa Aktif : \`${store.getBlacklistCount()}\``
    )
  }

  if (firstLower === 'all' || firstLower === 'semua') {
    if (!secondLower) {
      const activeTotal = store.getBlacklistCount()
      return await m.reply(
        `*Konfirmasi Hapus Semua Blacklist*\n\n` +
        `Terdapat \`${activeTotal}\` entri blacklist aktif saat ini.\n` +
        `Tambahkan cakupan konfirmasi agar tidak terhapus secara tidak sengaja.\n\n` +
        `*Opsi Valid:*\n` +
        `- \`${usedPrefix}${command} all confirm\` : Hapus seluruh blacklist\n` +
        `- \`${usedPrefix}${command} all user\` : Hapus seluruh blacklist pengguna\n` +
        `- \`${usedPrefix}${command} all grup\` : Hapus seluruh blacklist grup/chat`
      )
    }

    const scopeMap = {
      confirm: { scope: 'all', label: 'Semua' },
      user: { scope: 'user', label: 'Pengguna' },
      pengguna: { scope: 'user', label: 'Pengguna' },
      grup: { scope: 'chat', label: 'Grup/Chat' },
      group: { scope: 'chat', label: 'Grup/Chat' },
      chat: { scope: 'chat', label: 'Grup/Chat' }
    }

    const chosen = scopeMap[secondLower]
    if (!chosen) {
      return await m.reply(
        `*Cakupan Tidak Valid*\n\n` +
        `Opsi \`${secondLower}\` tidak dikenali untuk \`${usedPrefix}${command} all\`.\n\n` +
        `*Opsi Valid:*\n` +
        `- \`confirm\`, \`user\`, atau \`grup\``
      )
    }

    const removedCount = store.clearBlacklists(chosen.scope)
    const defaultNote =
      isDefaultGroupBlacklistEnabled() && (chosen.scope === 'all' || chosen.scope === 'chat')
        ? `\n\nCatatan : Mode \`defaultGroupBlacklist\` aktif. Grup tetap diblokir secara default hingga diizinkan melalui \`${usedPrefix}${command} <grup>\`.`
        : ''
    return await m.reply(
      `*Blacklist Dibersihkan*\n\n` +
      `- Cakupan : \`${chosen.label}\`\n` +
      `- Entri Dihapus : \`${removedCount}\`\n` +
      `- Sisa Aktif : \`${store.getBlacklistCount()}\`${defaultNote}`
    )
  }

  // 1. Guard & 2. Validate: resolve #index, reply, mention, number, JID, here, or current group.
  const activeList = store.listBlacklists()
  const resolved = resolveCommandTarget(m, args, {
    allowCurrentGroupFallback: true,
    indexList: activeList,
    indexToTarget: (item) => ({
      targetJid: item.targetJid,
      altJid: item.altJid,
      type: item.type
    })
  })

  if (!resolved.ok) {
    if (resolved.code === 'invalid_index') {
      return await m.reply(
        `*Nomor Urut Tidak Valid*\n\n` +
        `Argumen \`${resolved.raw}\` harus berupa nomor urut positif seperti \`#1\`.\n` +
        `Lihat nomor urut melalui \`${usedPrefix}listblacklist\`.`
      )
    }

    if (resolved.code === 'index_out_of_range') {
      return await m.reply(
        `*Nomor Urut Di Luar Batas*\n\n` +
        `Nomor \`${resolved.raw}\` tidak ditemukan pada daftar blacklist aktif.\n` +
        `- Total blacklist aktif : \`${resolved.maxIndex}\`\n\n` +
        `Cek daftar terbaru dengan \`${usedPrefix}listblacklist\`.`
      )
    }

    if (resolved.code === 'invalid_target') {
      return await m.reply(
        `*Target Tidak Valid*\n\n` +
        `Argumen \`${resolved.raw}\` bukan nomor telepon, mention, JID, \`#nomor\`, atau kata kunci \`here\` yang valid.\n\n` +
        `*Format:*\n` +
        `\`${usedPrefix}${command} [target|#nomor|expired|all <opsi>]\`\n\n` +
        `*Contoh:*\n` +
        `- \`${usedPrefix}${command} #1\`\n` +
        `- \`${usedPrefix}${command} 08123456789\`\n` +
        `- \`${usedPrefix}${command} here\``
      )
    }

    return await m.reply(
      `*Hapus Blacklist*\n\n` +
      `Keluarkan pengguna atau grup dari daftar hitam lintas alias PN dan LID.\n\n` +
      `*Metode Target:*\n` +
      `- Nomor urut dari \`${usedPrefix}listblacklist\` (mis. \`#1\`)\n` +
      `- Balas pesan atau mention pengguna (\`@user\`)\n` +
      `- Nomor telepon (\`628...\`, \`+628...\`, \`08...\`) atau JID (\`@lid\`/\`@g.us\`)\n` +
      `- Kata kunci \`here\` atau jalankan langsung di dalam grup\n\n` +
      `*Pembersihan Massal:*\n` +
      `- \`${usedPrefix}${command} expired\` : Bersihkan entri kedaluwarsa\n` +
      `- \`${usedPrefix}${command} all user\` / \`all grup\` / \`all confirm\`\n\n` +
      `*Contoh:*\n` +
      `- \`${usedPrefix}${command} #1\`\n` +
      `- \`${usedPrefix}${command} 628123456789\``
    )
  }

  // 3. Work: hydrate PN/LID identity, clear alias entries, and whitelist group if default-deny is enabled.
  const identity = await resolveIdentity(conn, resolved.targetJid, resolved.altJid)
  const outcome = unblacklistTarget(identity)

  if (!outcome.changed) {
    if (outcome.alreadyAllowed) {
      return await m.reply(
        `*Grup Sudah Diizinkan*\n\n` +
        `Grup \`${identity.primaryJid}\` sudah keluar dari daftar hitam default dan aktif untuk anggota.`
      )
    }

    return await m.reply(
      `*Target Tidak Ditemukan*\n\n` +
      `Target \`${identity.primaryJid}\` tidak sedang berada di daftar hitam.\n` +
      `Gunakan \`${usedPrefix}listblacklist\` untuk melihat daftar aktif.`
    )
  }

  const prev = outcome.entry
  const displayName = identity.name || prev?.targetName || null
  const typeLabel = (prev?.type || resolved.type) === 'chat'
    ? (identity.isGroup ? 'Grup' : 'Chat')
    : 'Pengguna'

  const lines = [
    outcome.whitelistedNow ? '*Grup Diizinkan (Keluar dari Blacklist)*' : '*Blacklist Berhasil Dihapus*',
    '',
    '*Detail:*'
  ]
  if (displayName) {
    lines.push(`- ${identity.isGroup ? 'Nama Grup' : 'Nama'} : ${displayName}`)
  }
  lines.push(`- Target : \`${prev?.targetJid || identity.primaryJid}\``)
  if (prev?.altJid || identity.altJid) {
    lines.push(`- Alias Terkait : \`${prev?.altJid || identity.altJid}\``)
  }
  lines.push(`- Tipe : \`${typeLabel}\``)
  if (prev?.reason) {
    lines.push(`- Alasan Sebelumnya : ${prev.reason}`)
  }
  lines.push(`- Status : \`${outcome.whitelistedNow ? 'Diizinkan (Whitelist Grup)' : 'Diizinkan Kembali'}\``)

  // 4. Deliver: send unblacklist confirmation details.
  return await m.reply(lines.join('\n'))
}

handler.help = ['unblacklist [target|#nomor|expired|all]']
handler.tags = ['owner']
handler.command = ['unblacklist', 'unban', 'unblockchat']
handler.owner = true

export default handler
