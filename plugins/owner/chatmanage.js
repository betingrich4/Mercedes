/**
 * @file plugins/owner/chatmanage.js
 * Owner command to manage groups and chats across blacklist, whitelist, mute, bypass, and sync.
 */

import { jidNormalizedUser } from '@rexxhayanasi/elaina-baileys'
import store from '../../utils/store.js'
import {
  isDefaultGroupBlacklistEnabled,
  setDefaultGroupBlacklistEnabled,
  blacklistTarget,
  unblacklistTarget,
  parseDuration,
  isDurationToken,
  formatDuration,
  formatRemaining,
  formatDateTimeId,
  formatRelativeTimeId,
  resolveIdentity,
  resolveCommandTarget,
  paginateList
} from '../../utils/accessManager.js'

const PAGE_SIZE = 10
const MAX_REASON_LENGTH = 200
const DURATION_ATTEMPT_RE = /^[+-]?\d/

const VALID_SUBCMDS = [
  'list',
  'cari',
  'search',
  'info',
  'mute',
  'unmute',
  'bypass',
  'blacklist',
  'ban',
  'unblacklist',
  'unban',
  'allow',
  'whitelist',
  'defaultbl',
  'defaultblacklist',
  'modegrup',
  'sync'
]

const LIST_FILTERS = {
  all: { key: 'all', label: 'Semua' },
  semua: { key: 'all', label: 'Semua' },
  grup: { key: 'group', label: 'Grup' },
  group: { key: 'group', label: 'Grup' },
  pribadi: { key: 'private', label: 'Pribadi' },
  private: { key: 'private', label: 'Pribadi' },
  blacklist: { key: 'blacklist', label: 'Blacklist' },
  banned: { key: 'blacklist', label: 'Blacklist' },
  izin: { key: 'whitelist', label: 'Grup Diizinkan' },
  whitelist: { key: 'whitelist', label: 'Grup Diizinkan' },
  allowed: { key: 'whitelist', label: 'Grup Diizinkan' },
  mute: { key: 'mute', label: 'Mute' },
  muted: { key: 'mute', label: 'Mute' },
  bebas: { key: 'bypass', label: 'Bebas Registrasi' },
  bypass: { key: 'bypass', label: 'Bebas Registrasi' }
}

const ON_KEYWORDS = new Set(['on', 'aktif', 'enable', '1', 'true'])
const OFF_KEYWORDS = new Set(['off', 'nonaktif', 'disable', '0', 'false'])

function buildChatTargetError(resolved, usedPrefix, command, subCmd) {
  if (resolved.code === 'invalid_index') {
    return (
      `*Nomor Urut Tidak Valid*\n\n` +
      `Argumen \`${resolved.raw}\` harus berupa nomor urut positif seperti \`#1\`.\n` +
      `Lihat daftar chat melalui \`${usedPrefix}listchat\`.`
    )
  }
  if (resolved.code === 'index_out_of_range') {
    return (
      `*Nomor Urut Di Luar Batas*\n\n` +
      `Nomor \`${resolved.raw}\` tidak ditemukan pada daftar chat.\n` +
      `- Total chat tercatat : \`${resolved.maxIndex}\``
    )
  }
  return (
    `*Target Chat Tidak Valid*\n\n` +
    `Argumen \`${resolved.raw || '-'}\` bukan JID grup (\`...@g.us\`), nomor chat, \`#nomor\`, atau kata kunci \`here\`.\n\n` +
    `*Contoh:*\n` +
    `- \`${usedPrefix}${command} ${subCmd} here\`\n` +
    `- \`${usedPrefix}${command} ${subCmd} #1\``
  )
}

const handler = async (m, { conn, args, command, usedPrefix }) => {
  const isListAlias = command === 'listchat'
  const subCmd = isListAlias ? 'list' : String(args[0] || '').trim().toLowerCase()
  const subArgs = isListAlias ? args : args.slice(1)

  const defaultGroupBl = isDefaultGroupBlacklistEnabled()

  // 1. Guard: show usage overview and chat access counts when no subcommand is given.
  if (!subCmd) {
    const counts = store.getChatSummaryCounts(defaultGroupBl)

    return await m.reply(
      `*Manajemen Chat & Grup*\n\n` +
      `Kelola akses grup dan chat pribadi (blacklist, default blacklist grup, mute, bebas registrasi, dan sinkronisasi metadata) secara terintegrasi.\n\n` +
      `*Ringkasan Saat Ini:*\n` +
      `- Mode Grup Default : \`${defaultGroupBl ? 'Semua Grup Blacklist' : 'Normal'}\`\n` +
      `- Total Tercatat : \`${counts.total}\` (Grup \`${counts.groups}\` | Pribadi \`${counts.privates}\`)\n` +
      `- Grup Diizinkan : \`${counts.whitelistedGroups}\` grup\n` +
      `- Dalam Blacklist : \`${counts.blacklisted}\` (Eksplisit \`${counts.explicitBlacklisted}\` | Default \`${counts.defaultBlacklisted}\`)\n` +
      `- Dalam Mode Mute : \`${counts.muted}\`\n` +
      `- Bebas Registrasi : \`${counts.bypassRegister}\`\n\n` +
      `*Perintah Tersedia:*\n` +
      `- \`${usedPrefix}${command} list [grup|pribadi|blacklist|izin|mute|bebas] [hal]\` : Daftar lengkap chat\n` +
      `- \`${usedPrefix}${command} cari <kata_kunci>\` : Cari nama grup/chat atau JID\n` +
      `- \`${usedPrefix}${command} info [target|#no|here]\` : Detail lengkap status chat\n` +
      `- \`${usedPrefix}${command} allow [target|#no]\` : Izinkan grup (keluar dari blacklist)\n` +
      `- \`${usedPrefix}${command} blacklist [target|#no] [durasi] [alasan]\` : Blokir chat/grup\n` +
      `- \`${usedPrefix}${command} unblacklist [target|#no]\` : Buka blokir / izinkan grup\n` +
      `- \`${usedPrefix}${command} defaultbl <on|off>\` : Atur mode semua grup blacklist default\n` +
      `- \`${usedPrefix}${command} mute [target|#no] [durasi] [alasan]\` : Bisukan respon bot di chat\n` +
      `- \`${usedPrefix}${command} unmute [target|#no]\` : Aktifkan kembali respon bot\n` +
      `- \`${usedPrefix}${command} bypass [target|#no] <on|off>\` : Bebaskan/wajibkan \`!register\`\n` +
      `- \`${usedPrefix}${command} sync [target|#no]\` : Sinkronkan metadata grup dari WhatsApp`
    )
  }

  // 2. Validate: reject unrecognized subcommands.
  if (!VALID_SUBCMDS.includes(subCmd)) {
    return await m.reply(
      `*Subperintah Tidak Valid*\n\n` +
      `Opsi \`${subCmd}\` tidak dikenali untuk \`${usedPrefix}${command}\`.\n\n` +
      `*Opsi Tersedia:*\n` +
      `- \`list\`, \`cari\`, \`info\`, \`allow\`, \`blacklist\`, \`unblacklist\`, \`defaultbl\`, \`mute\`, \`unmute\`, \`bypass\`, \`sync\`\n\n` +
      `*Contoh:*\n` +
      `\`${usedPrefix}${command} list grup\``
    )
  }

  // Subcommand: toggle default group blacklist policy in config.json.
  if (subCmd === 'defaultbl' || subCmd === 'defaultblacklist' || subCmd === 'modegrup') {
    const modeTok = String(subArgs[0] || '').trim().toLowerCase()
    if (!modeTok) {
      return await m.reply(
        `*Mode Default Blacklist Grup*\n\n` +
        `Bila aktif, seluruh grup secara otomatis diblokir untuk non-pemilik sampai diizinkan melalui \`${usedPrefix}unblacklist\` atau \`${usedPrefix}chat allow\`.\n\n` +
        `- Status Saat Ini : \`${defaultGroupBl ? 'Aktif (Semua Grup Blacklist)' : 'Nonaktif (Normal)'}\`\n\n` +
        `*Format:*\n` +
        `- \`${usedPrefix}${command} defaultbl on\`\n` +
        `- \`${usedPrefix}${command} defaultbl off\``
      )
    }

    if (!ON_KEYWORDS.has(modeTok) && !OFF_KEYWORDS.has(modeTok)) {
      return await m.reply(
        `*Mode Tidak Valid*\n\n` +
        `Opsi \`${modeTok}\` tidak dikenali. Gunakan \`on\` atau \`off\`.\n\n` +
        `*Contoh:*\n` +
        `\`${usedPrefix}${command} defaultbl on\``
      )
    }

    const enabled = ON_KEYWORDS.has(modeTok)
    setDefaultGroupBlacklistEnabled(enabled)
    return await m.reply(
      `*Kebijakan Grup Default Diperbarui*\n\n` +
      `- Mode : \`${enabled ? 'Aktif (Semua Grup Blacklist Default)' : 'Nonaktif (Grup Aktif Normal)'}\`\n` +
      `- Config : \`defaultGroupBlacklist: ${enabled}\`\n\n` +
      (enabled
        ? `Gunakan \`${usedPrefix}unblacklist\` atau \`${usedPrefix}chat allow\` di dalam grup untuk mengizinkan grup tertentu.`
        : `Hanya grup yang masuk daftar blacklist eksplisit yang diblokir.`)
    )
  }

  const allChats = store.listChats({ filter: 'all', defaultGroupBlacklist: defaultGroupBl })
  const globalIndexMap = new Map()
  allChats.forEach((c, idx) => globalIndexMap.set(c.jid, idx + 1))

  // Subcommand: list or search tracked chats and groups with filters.
  if (subCmd === 'list' || subCmd === 'cari' || subCmd === 'search') {
    let filterSpec = LIST_FILTERS.all
    let searchQuery = ''
    let pageRaw = null

    if (subCmd === 'cari' || subCmd === 'search') {
      searchQuery = subArgs.join(' ').trim()
      if (!searchQuery) {
        return await m.reply(
          `*Kata Kunci Kosong*\n\n` +
          `Masukkan nama grup, nama kontak, atau JID yang ingin dicari.\n\n` +
          `*Contoh:*\n` +
          `\`${usedPrefix}chat cari Community\``
        )
      }
    } else {
      const arg0 = String(subArgs[0] || '').trim()
      const arg0Lower = arg0.toLowerCase()
      if (arg0 && /^\d+$/.test(arg0)) {
        pageRaw = arg0
      } else if (arg0Lower) {
        if (!LIST_FILTERS[arg0Lower]) {
          return await m.reply(
            `*Filter Chat Tidak Valid*\n\n` +
            `Filter \`${arg0}\` tidak dikenali.\n\n` +
            `*Filter Tersedia:*\n` +
            `- \`all\` / \`grup\` / \`pribadi\` / \`blacklist\` / \`izin\` / \`mute\` / \`bebas\`\n\n` +
            `*Contoh:*\n` +
            `\`${usedPrefix}listchat grup 1\``
          )
        }
        filterSpec = LIST_FILTERS[arg0Lower]
        if (subArgs[1]) pageRaw = subArgs[1]
      }
    }

    const filtered = store.listChats({
      filter: filterSpec.key,
      search: searchQuery,
      defaultGroupBlacklist: defaultGroupBl
    })

    if (allChats.length === 0) {
      return await m.reply(
        `*Daftar Chat Kosong*\n\n` +
        `Belum ada grup atau chat yang tercatat.\n` +
        `Gunakan \`${usedPrefix}chat sync\` untuk menyinkronkan seluruh grup yang diikuti bot.`
      )
    }

    if (filtered.length === 0) {
      const desc = searchQuery ? `pencarian \`${searchQuery}\`` : `filter \`${filterSpec.label}\``
      return await m.reply(
        `*Chat Tidak Ditemukan*\n\n` +
        `Tidak ada grup atau chat yang cocok dengan ${desc}.\n` +
        `- Total chat tercatat : \`${allChats.length}\``
      )
    }

    const paged = paginateList(filtered, pageRaw, PAGE_SIZE)
    if (!paged.ok) {
      if (paged.code === 'invalid_page') {
        return await m.reply(
          `*Nomor Halaman Tidak Valid*\n\n` +
          `Halaman \`${paged.raw}\` harus berupa angka bulat antara \`1\` hingga \`${paged.totalPages}\`.`
        )
      }
      return await m.reply(
        `*Halaman Di Luar Batas*\n\n` +
        `Halaman \`${paged.page}\` melebihi jumlah halaman tersedia (\`${paged.totalPages}\`).`
      )
    }

    const counts = store.getChatSummaryCounts(defaultGroupBl)
    const scopeTitle = searchQuery ? `Pencarian: ${searchQuery}` : filterSpec.label

    const lines = [
      `*Daftar Chat & Grup (${scopeTitle})*`,
      '',
      '*Ringkasan:*',
      `- Mode Grup Default : \`${defaultGroupBl ? 'Semua Grup Blacklist' : 'Normal'}\``,
      `- Total : \`${counts.total}\` (Grup \`${counts.groups}\` | Pribadi \`${counts.privates}\`)`,
      `- Kontrol : Blacklist \`${counts.blacklisted}\` | Diizinkan \`${counts.whitelistedGroups}\` | Mute \`${counts.muted}\` | Bebas Reg \`${counts.bypassRegister}\``,
      `- Halaman : \`${paged.page}/${paged.totalPages}\` (\`${paged.totalItems}\` chat cocok)`,
      ''
    ]

    for (const c of paged.slice) {
      const refNum = globalIndexMap.get(c.jid) || 0
      const typeLabel = c.type === 'group' ? 'Grup' : 'Pribadi'
      const nameLabel = c.name || (c.type === 'group' ? 'Grup Tanpa Nama' : 'Chat Pribadi')
      const badges = []
      if (c.blacklist) badges.push(`Blacklist: ${formatRemaining(c.blacklist.expiresAt)}`)
      else if (c.defaultBlacklisted) badges.push('Blacklist (Default)')
      else if (c.type === 'group' && c.whitelisted) badges.push('Diizinkan')
      if (c.muted) badges.push(`Mute: ${formatRemaining(c.mutedUntil)}`)
      if (c.bypassRegister) badges.push('Bebas Reg')
      if (badges.length === 0) badges.push('Aktif')

      const memberSuffix = c.participantCount !== null ? ` | \`${c.participantCount}\` anggota` : ''
      lines.push(`\`#${refNum}\` ${nameLabel} (\`${typeLabel}\`)`)
      lines.push(`- JID : \`${c.jid}\`${memberSuffix}`)
      lines.push(`- Status : \`${badges.join(' | ')}\``)
      lines.push(`- Aktivitas : \`${c.commandCount}\` perintah | \`${formatRelativeTimeId(c.lastActiveAt)}\``)
      lines.push('')
    }

    lines.push(`Gunakan \`${usedPrefix}chat info #<nomor>\` untuk detail atau \`${usedPrefix}chat sync\` untuk memperbarui grup.`)
    return await m.reply(lines.join('\n').trim())
  }

  // Subcommand: synchronize single or all participating group metadata from WhatsApp.
  if (subCmd === 'sync') {
    if (subArgs.length === 0) {
      const participating = await conn.groupFetchAllParticipating()
      const entries = Object.values(participating || {})
      for (const meta of entries) {
        if (meta?.id) store.saveGroupMetadata(meta.id, meta)
      }
      return await m.reply(
        `*Sinkronisasi Grup Selesai*\n\n` +
        `- Grup Tersinkron : \`${entries.length}\`\n` +
        `- Total Grup Tersimpan : \`${store.getGroupsCount()}\`\n\n` +
        `Gunakan \`${usedPrefix}listchat grup\` untuk melihat daftar lengkap.`
      )
    }

    const syncResolved = resolveCommandTarget(m, subArgs, {
      allowCurrentChatFallback: true,
      indexList: allChats,
      indexToTarget: (c) => ({ targetJid: c.jid, type: 'chat' })
    })
    if (!syncResolved.ok) {
      return await m.reply(buildChatTargetError(syncResolved, usedPrefix, command, subCmd))
    }

    const targetGroup = jidNormalizedUser(syncResolved.targetJid)
    if (!targetGroup.endsWith('@g.us')) {
      return await m.reply(
        `*Target Bukan Grup*\n\n` +
        `Sinkronisasi metadata hanya berlaku untuk grup (\`...@g.us\`).\n` +
        `- Target : \`${targetGroup}\``
      )
    }

    const meta = await conn.groupMetadata(targetGroup)
    store.saveGroupMetadata(targetGroup, meta)
    const memberCount = Array.isArray(meta?.participants) ? meta.participants.length : 0

    return await m.reply(
      `*Metadata Grup Diperbarui*\n\n` +
      `- Nama Grup : ${meta?.subject || '-'}\n` +
      `- JID : \`${targetGroup}\`\n` +
      `- Anggota : \`${memberCount}\``
    )
  }

  // Subcommand: toggle per-chat registration bypass mode.
  if (subCmd === 'bypass') {
    const firstTok = String(subArgs[0] || '').trim().toLowerCase()
    let targetJid = null
    let modeTok = ''

    if (ON_KEYWORDS.has(firstTok) || OFF_KEYWORDS.has(firstTok)) {
      targetJid = m.chat
      modeTok = firstTok
    } else if (subArgs.length >= 1) {
      const targetRes = resolveCommandTarget(m, [subArgs[0]], {
        allowCurrentChatFallback: false,
        indexList: allChats,
        indexToTarget: (c) => ({ targetJid: c.jid, type: 'chat' })
      })
      if (!targetRes.ok) {
        return await m.reply(
          `*Format Bypass Tidak Valid*\n\n` +
          `Gunakan \`on\` atau \`off\` setelah target (atau langsung di chat target).\n\n` +
          `*Format:*\n` +
          `- \`${usedPrefix}${command} bypass <on|off>\` (chat saat ini)\n` +
          `- \`${usedPrefix}${command} bypass <#nomor|jid> <on|off>\`\n\n` +
          `*Contoh:*\n` +
          `\`${usedPrefix}${command} bypass #1 on\``
        )
      }
      targetJid = targetRes.targetJid
      modeTok = String(subArgs[1] || '').trim().toLowerCase()
    }

    if (!modeTok || (!ON_KEYWORDS.has(modeTok) && !OFF_KEYWORDS.has(modeTok))) {
      return await m.reply(
        `*Mode Bypass Diperlukan*\n\n` +
        `Tentukan mode \`on\` (bebas registrasi) atau \`off\` (wajib \`${usedPrefix}register\`).\n\n` +
        `*Contoh:*\n` +
        `- \`${usedPrefix}${command} bypass on\`\n` +
        `- \`${usedPrefix}${command} bypass #1 off\``
      )
    }

    const enabled = ON_KEYWORDS.has(modeTok)
    const identity = await resolveIdentity(conn, targetJid)
    store.setChatBypassRegister(identity.primaryJid, enabled, {
      type: identity.isGroup ? 'group' : 'private',
      name: identity.name
    })

    return await m.reply(
      `*Pengaturan Registrasi Chat Diperbarui*\n\n` +
      `${identity.name ? `- Nama : ${identity.name}\n` : ''}` +
      `- Target : \`${identity.primaryJid}\`\n` +
      `- Bebas Registrasi : \`${enabled ? 'Aktif (Tanpa !register)' : 'Nonaktif (Wajib !register)'}\``
    )
  }

  // 3. Work & 4. Deliver: resolve target chat and execute info, mute, unmute, ban, or allow.
  const allowDurationFirst = subCmd === 'mute' || subCmd === 'blacklist' || subCmd === 'ban'
  const resolved = resolveCommandTarget(m, subArgs, {
    allowCurrentChatFallback: true,
    allowDurationAsFirstArg: allowDurationFirst,
    indexList: allChats,
    indexToTarget: (c) => ({ targetJid: c.jid, type: 'chat' })
  })

  if (!resolved.ok) {
    return await m.reply(buildChatTargetError(resolved, usedPrefix, command, subCmd))
  }

  const identity = await resolveIdentity(conn, resolved.targetJid, resolved.altJid)
  const chatJid = identity.primaryJid
  const chatType = identity.isGroup ? 'group' : 'private'

  // Subcommand: display detailed group and chat access control status.
  if (subCmd === 'info') {
    const chatRow = store.getChat(chatJid)
    const banRow = store.getBlacklist(chatJid, identity.altJid)
    const groupMeta = identity.isGroup ? store.getGroupMetadata(chatJid) : null
    const gempaOn = store.getGempaNotify(chatJid)

    const lines = ['*Detail Chat & Kontrol Akses*', '', '*Identitas Chat:*']
    if (identity.name) {
      lines.push(`- ${identity.isGroup ? 'Nama Grup' : 'Nama'} : ${identity.name}`)
    }
    lines.push(`- JID : \`${chatJid}\``)
    lines.push(`- Tipe : \`${identity.isGroup ? 'Grup' : 'Pribadi'}\``)

    if (groupMeta && Array.isArray(groupMeta.participants)) {
      const admins = groupMeta.participants.filter((p) => p.admin === 'admin' || p.admin === 'superadmin')
      const botAliases = new Set(store.getAllAliases(m.botJid, m.botLid))
      const botIsAdmin = admins.some((p) => {
        const id = jidNormalizedUser(p.id)
        const alt = p.jid ? jidNormalizedUser(p.jid) : ''
        return botAliases.has(id) || (alt && botAliases.has(alt))
      })
      lines.push(`- Anggota : \`${groupMeta.participants.length}\` (Admin \`${admins.length}\`)`)
      lines.push(`- Bot Admin : \`${botIsAdmin ? 'Ya' : 'Tidak'}\``)
    }

    lines.push('')
    lines.push('*Kontrol Akses:*')
    if (banRow) {
      lines.push(`- Blacklist : \`Aktif (Eksplisit)\` (\`${formatRemaining(banRow.expiresAt)}\`)`)
      if (banRow.expiresAt > 0) lines.push(`- Blacklist Berakhir : \`${formatDateTimeId(banRow.expiresAt)}\``)
      lines.push(`- Alasan Blacklist : ${banRow.reason}`)
    } else if (identity.isGroup && defaultGroupBl && !store.isChatWhitelisted(chatJid)) {
      lines.push(`- Blacklist : \`Aktif (Default Semua Grup)\``)
    } else if (identity.isGroup && defaultGroupBl) {
      lines.push(`- Blacklist : \`Tidak (Diizinkan / Whitelist)\``)
    } else {
      lines.push(`- Blacklist : \`Tidak\``)
    }

    if (chatRow?.muted === 1) {
      lines.push(`- Mute : \`Aktif\` (\`${formatRemaining(chatRow.mutedUntil)}\`)`)
      if (chatRow.mutedUntil > 0) lines.push(`- Mute Berakhir : \`${formatDateTimeId(chatRow.mutedUntil)}\``)
      if (chatRow.muteReason) lines.push(`- Alasan Mute : ${chatRow.muteReason}`)
    } else {
      lines.push(`- Mute : \`Tidak\``)
    }

    lines.push(`- Bebas Registrasi : \`${chatRow?.bypassRegister ? 'Aktif' : 'Nonaktif'}\``)
    lines.push(`- Notifikasi Gempa : \`${gempaOn ? 'Aktif' : 'Nonaktif'}\``)

    lines.push('')
    lines.push('*Aktivitas:*')
    lines.push(`- Total Perintah : \`${chatRow?.commandCount || 0}\``)
    lines.push(`- Terakhir Aktif : \`${formatRelativeTimeId(chatRow?.lastActiveAt)}\``)

    return await m.reply(lines.join('\n'))
  }

  // Subcommand: mute bot responses in target chat or group.
  if (subCmd === 'mute') {
    let durationMs = 0
    let reasonTokens = resolved.restArgs
    if (resolved.restArgs.length > 0) {
      const firstRest = resolved.restArgs[0]
      if (isDurationToken(firstRest)) {
        durationMs = parseDuration(firstRest).ms
        reasonTokens = resolved.restArgs.slice(1)
      } else if (DURATION_ATTEMPT_RE.test(firstRest)) {
        const parsedDur = parseDuration(firstRest)
        if (parsedDur.reason === 'max_exceeded') {
          return await m.reply(
            `*Durasi Melebihi Batas*\n\n` +
            `Durasi \`${firstRest}\` melebihi batas maksimal \`3650 hari\` (10 tahun).`
          )
        }
        return await m.reply(
          `*Format Durasi Tidak Valid*\n\n` +
          `Durasi \`${firstRest}\` tidak dikenali.\n` +
          `Satuan valid : \`s\`, \`m\`, \`h\`, \`d\`, \`w\`, gabungan \`1d12h\`, atau \`0\`/\`permanen\`.`
        )
      }
    }

    const reason = reasonTokens.join(' ').trim() || 'Dibisukan oleh pemilik bot'
    if (reason.length > MAX_REASON_LENGTH) {
      return await m.reply(
        `*Alasan Terlalu Panjang*\n\n` +
        `Panjang alasan maksimal \`${MAX_REASON_LENGTH}\` karakter.\n` +
        `- Input kamu : \`${reason.length}\` karakter`
      )
    }

    const updated = store.setChatMute(chatJid, true, {
      durationMs,
      reason,
      type: chatType,
      name: identity.name
    })

    return await m.reply(
      `*Chat Berhasil Dibisukan*\n\n` +
      `Bot tidak akan merespon perintah non-pemilik pada chat ini.\n\n` +
      `*Detail:*\n` +
      `${identity.name ? `- Nama : ${identity.name}\n` : ''}` +
      `- Target : \`${chatJid}\`\n` +
      `- Durasi : \`${durationMs > 0 ? formatDuration(durationMs) : 'Permanen'}\`\n` +
      `${updated?.mutedUntil > 0 ? `- Berakhir : \`${formatDateTimeId(updated.mutedUntil)}\`\n` : ''}` +
      `- Alasan : ${reason}`
    )
  }

  // Subcommand: unmute bot responses in target chat or group.
  if (subCmd === 'unmute') {
    const existing = store.getChat(chatJid)
    if (!existing || existing.muted !== 1) {
      return await m.reply(
        `*Chat Tidak Sedang Dibisukan*\n\n` +
        `Chat \`${chatJid}\` saat ini sudah dalam kondisi aktif.`
      )
    }

    store.setChatMute(chatJid, false, { type: chatType, name: identity.name })
    return await m.reply(
      `*Mute Chat Dinonaktifkan*\n\n` +
      `${identity.name ? `- Nama : ${identity.name}\n` : ''}` +
      `- Target : \`${chatJid}\`\n` +
      `- Status : \`Respon Bot Aktif Kembali\``
    )
  }

  // Subcommand: add or update chat/group blacklist entry.
  if (subCmd === 'blacklist' || subCmd === 'ban') {
    let durationMs = 0
    let reasonTokens = resolved.restArgs
    if (resolved.restArgs.length > 0) {
      const firstRest = resolved.restArgs[0]
      if (isDurationToken(firstRest)) {
        durationMs = parseDuration(firstRest).ms
        reasonTokens = resolved.restArgs.slice(1)
      } else if (DURATION_ATTEMPT_RE.test(firstRest)) {
        const parsedDur = parseDuration(firstRest)
        if (parsedDur.reason === 'max_exceeded') {
          return await m.reply(
            `*Durasi Melebihi Batas*\n\n` +
            `Durasi \`${firstRest}\` melebihi batas maksimal \`3650 hari\` (10 tahun).`
          )
        }
        return await m.reply(
          `*Format Durasi Tidak Valid*\n\n` +
          `Durasi \`${firstRest}\` tidak dikenali.\n` +
          `Satuan valid : \`s\`, \`m\`, \`h\`, \`d\`, \`w\`, gabungan \`1d12h\`, atau \`0\`/\`permanen\`.`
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

    const result = blacklistTarget(identity, 'chat', reason, durationMs, m.sender)
    const entry = result.entry

    return await m.reply(
      `${result.updated ? '*Blacklist Chat Diperbarui*' : '*Blacklist Chat Ditambahkan*'}\n\n` +
      `*Detail:*\n` +
      `${identity.name ? `- Nama : ${identity.name}\n` : ''}` +
      `- Target : \`${entry.targetJid}\`\n` +
      `- Tipe : \`${identity.isGroup ? 'Grup' : 'Chat'}\`\n` +
      `- Durasi : \`${durationMs > 0 ? formatDuration(durationMs) : 'Permanen'}\`\n` +
      `${entry.expiresAt > 0 ? `- Berakhir : \`${formatDateTimeId(entry.expiresAt)}\`\n` : ''}` +
      `- Alasan : ${entry.reason}`
    )
  }

  // Subcommand: remove chat blacklist and whitelist groups under default-deny mode.
  const outcome = unblacklistTarget(identity)
  if (!outcome.changed) {
    if (outcome.alreadyAllowed) {
      return await m.reply(
        `*Grup Sudah Diizinkan*\n\n` +
        `Grup \`${chatJid}\` sudah keluar dari blacklist default dan aktif untuk anggota.`
      )
    }
    return await m.reply(
      `*Target Tidak Ditemukan*\n\n` +
      `Chat \`${chatJid}\` tidak sedang berada di daftar hitam.`
    )
  }

  return await m.reply(
    `${outcome.whitelistedNow ? '*Grup Diizinkan (Keluar dari Blacklist)*' : '*Blacklist Chat Dihapus*'}\n\n` +
    `${identity.name ? `- Nama : ${identity.name}\n` : ''}` +
    `- Target : \`${outcome.entry?.targetJid || chatJid}\`\n` +
    `- Status : \`${outcome.whitelistedNow ? 'Diizinkan (Whitelist Grup)' : 'Diizinkan Kembali'}\``
  )
}

handler.help = [
  'chat [list|cari|info|allow|blacklist|unblacklist|defaultbl|mute|unmute|bypass|sync]',
  'listchat [grup|pribadi|blacklist|izin|mute|bebas] [halaman]'
]
handler.tags = ['owner']
handler.command = ['chat', 'chatmanage', 'listchat']
handler.owner = true

export default handler
