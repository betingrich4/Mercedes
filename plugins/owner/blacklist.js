/**
 * @file plugins/owner/blacklist.js
 * Owner command to blacklist users (PN/LID) or chats temporarily or permanently.
 */

import {
  blacklistTarget,
  parseDuration,
  isDurationToken,
  formatDuration,
  formatDateTimeId,
  resolveIdentity,
  isProtectedTarget,
  resolveCommandTarget
} from '../../utils/accessManager.js'

const MAX_REASON_LENGTH = 200
const DURATION_ATTEMPT_RE = /^[+-]?\d/

const handler = async (m, { conn, args, usedPrefix, command }) => {
  // 1. Guard: resolve target across scope prefix, reply, mention, number, JID, or current group.
  const resolved = resolveCommandTarget(m, args, {
    allowCurrentGroupFallback: true,
    allowDurationAsFirstArg: true,
    allowExplicitScopePrefix: true
  })

  if (!resolved.ok) {
    if (resolved.code === 'scope_mismatch') {
      return await m.reply(
        `*Tipe Target Tidak Sesuai*\n\n` +
        `Target \`${resolved.raw}\` adalah JID grup, bukan pengguna.\n` +
        `Gunakan \`${usedPrefix}${command} grup ${resolved.raw} [durasi] [alasan]\`.`
      )
    }

    if (resolved.code === 'invalid_target') {
      return await m.reply(
        `*Target Blacklist Tidak Valid*\n\n` +
        `Argumen \`${resolved.raw}\` bukan nomor telepon, mention, JID (\`@s.whatsapp.net\`/\`@lid\`/\`@g.us\`), kata kunci \`here\`, atau format durasi yang valid.\n\n` +
        `*Format:*\n` +
        `\`${usedPrefix}${command} [user|grup] [target] [durasi] [alasan]\`\n\n` +
        `*Contoh:*\n` +
        `- \`${usedPrefix}${command} 08123456789 1d12h spam\`\n` +
        `- \`${usedPrefix}${command} @user 2h toxic\`\n` +
        `- \`${usedPrefix}${command} 30m spam\` (di dalam grup)`
      )
    }

    return await m.reply(
      `*Manajemen Blacklist*\n\n` +
      `Blokir akses bot untuk pengguna (terintegrasi lintas PN dan LID) atau grup secara sementara maupun permanen.\n\n` +
      `*Metode Target:*\n` +
      `- Balas pesan pengguna\n` +
      `- Mention pengguna (\`@user\`)\n` +
      `- Nomor telepon (\`628...\`, \`+628...\`, atau \`08...\`)\n` +
      `- JID lengkap (\`...@s.whatsapp.net\`, \`...@lid\`, \`...@g.us\`)\n` +
      `- Kata kunci \`here\` atau jalankan langsung di dalam grup\n\n` +
      `*Format:*\n` +
      `\`${usedPrefix}${command} [user|grup] [target] [durasi] [alasan]\`\n\n` +
      `*Satuan Durasi:*\n` +
      `- \`s\` (detik), \`m\` (menit), \`h\` (jam), \`d\` (hari), \`w\` (minggu)\n` +
      `- Mendukung gabungan seperti \`1d12h\` atau \`2h30m\`, serta \`0\`/\`permanen\`\n\n` +
      `*Contoh:*\n` +
      `- \`${usedPrefix}${command}\` (blacklist permanen grup saat ini)\n` +
      `- \`${usedPrefix}${command} 30m spam\` (blacklist grup \`30 menit\`)\n` +
      `- \`${usedPrefix}${command} 08123456789 1d12h spam\`\n` +
      `- \`${usedPrefix}${command} @user pelanggaran aturan\` (permanen dengan alasan)`
    )
  }

  // 2. Validate: hydrate PN/LID identity, protect owner/bot, and validate duration and reason.
  const identity = await resolveIdentity(conn, resolved.targetJid, resolved.altJid)
  const effectiveType = identity.isGroup ? 'chat' : resolved.type

  if (effectiveType === 'user' && isProtectedTarget(conn, identity)) {
    return await m.reply(
      `*Target Tidak Diizinkan*\n\n` +
      `Pemilik bot atau akun bot sendiri (\`${identity.primaryJid}\`) tidak dapat dimasukkan ke daftar hitam.`
    )
  }

  let durationMs = 0
  let reasonTokens = resolved.restArgs

  if (resolved.restArgs.length > 0) {
    const firstRest = resolved.restArgs[0]
    if (isDurationToken(firstRest)) {
      const parsedDur = parseDuration(firstRest)
      durationMs = parsedDur.ms
      reasonTokens = resolved.restArgs.slice(1)
    } else if (DURATION_ATTEMPT_RE.test(firstRest)) {
      const parsedDur = parseDuration(firstRest)
      if (parsedDur.reason === 'max_exceeded') {
        return await m.reply(
          `*Durasi Melebihi Batas*\n\n` +
          `Durasi \`${firstRest}\` melebihi batas maksimal \`3650 hari\` (10 tahun).\n` +
          `Gunakan \`0\` atau \`permanen\` untuk pemblokiran tanpa batas waktu.`
        )
      }
      return await m.reply(
        `*Format Durasi Tidak Valid*\n\n` +
        `Durasi \`${firstRest}\` tidak dikenali.\n` +
        `Satuan valid : \`s\` (detik), \`m\` (menit), \`h\` (jam), \`d\` (hari), \`w\` (minggu), gabungan \`1d12h\`, atau \`0\`/\`permanen\`.\n\n` +
        `*Contoh:*\n` +
        `\`${usedPrefix}${command} 30m spam\``
      )
    }
  }

  const reason = reasonTokens.join(' ').trim() || 'Tidak ada alasan'
  if (reason.length > MAX_REASON_LENGTH) {
    return await m.reply(
      `*Alasan Terlalu Panjang*\n\n` +
      `Panjang alasan maksimal \`${MAX_REASON_LENGTH}\` karakter.\n` +
      `- Input kamu : \`${reason.length}\` karakter`
    )
  }

  // 3. Work: store blacklist entry and revoke group whitelist when permanent.
  const result = blacklistTarget(identity, effectiveType, reason, durationMs, m.sender)

  const entry = result.entry
  const durationText = durationMs > 0 ? formatDuration(durationMs) : 'Permanen'
  const typeLabel = effectiveType === 'chat' ? (identity.isGroup ? 'Grup' : 'Chat') : 'Pengguna'
  const title = result.updated ? '*Blacklist Berhasil Diperbarui*' : '*Blacklist Berhasil Ditambahkan*'

  const lines = [title, '', '*Detail:*']
  if (identity.name) {
    lines.push(`- ${identity.isGroup ? 'Nama Grup' : 'Nama'} : ${identity.name}`)
  }
  lines.push(`- Target : \`${entry.targetJid}\``)
  if (entry.altJid) {
    lines.push(`- Alias Terkait : \`${entry.altJid}\``)
  }
  lines.push(`- Tipe : \`${typeLabel}\``)
  lines.push(`- Durasi : \`${durationText}\``)
  if (entry.expiresAt > 0) {
    lines.push(`- Berakhir : \`${formatDateTimeId(entry.expiresAt)}\``)
  }
  lines.push(`- Alasan : ${entry.reason}`)

  if (result.updated && result.previous) {
    const prevDur = result.previous.expiresAt > 0
      ? formatDateTimeId(result.previous.expiresAt)
      : 'Permanen'
    lines.push('')
    lines.push('*Status Sebelumnya:*')
    lines.push(`- Berakhir : \`${prevDur}\``)
    lines.push(`- Alasan : ${result.previous.reason}`)
  }

  // 4. Deliver: send updated blacklist confirmation summary.
  return await m.reply(lines.join('\n'))
}

handler.help = ['blacklist [user|grup] [target] [durasi] [alasan]']
handler.tags = ['owner']
handler.command = ['blacklist', 'ban', 'blockchat']
handler.owner = true

export default handler
