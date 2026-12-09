/**
 * @file plugins/owner/usermanage.js
 * Owner command to list, search, inspect, register, unreg, reset warnings, and ban users.
 */

import store from '../../utils/store.js'
import {
  parseDuration,
  isDurationToken,
  formatDuration,
  formatRemaining,
  formatDateTimeId,
  formatRelativeTimeId,
  validateRegistrationInput,
  resolveIdentity,
  isProtectedTarget,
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
  'add',
  'edit',
  'unreg',
  'resetwarn',
  'blacklist',
  'ban',
  'unblacklist',
  'unban'
]

const LIST_FILTERS = {
  all: { key: 'all', label: 'Semua' },
  semua: { key: 'all', label: 'Semua' },
  terdaftar: { key: 'registered', label: 'Terdaftar' },
  registered: { key: 'registered', label: 'Terdaftar' },
  reg: { key: 'registered', label: 'Terdaftar' },
  belum: { key: 'unregistered', label: 'Belum Terdaftar' },
  unregistered: { key: 'unregistered', label: 'Belum Terdaftar' },
  blacklist: { key: 'blacklist', label: 'Blacklist' },
  banned: { key: 'blacklist', label: 'Blacklist' }
}

function buildTargetErrorReply(resolved, usedPrefix, command, subCmd) {
  if (resolved.code === 'invalid_index') {
    return (
      `*Nomor Urut Tidak Valid*\n\n` +
      `Argumen \`${resolved.raw}\` harus berupa nomor urut positif seperti \`#1\`.\n` +
      `Lihat nomor urut melalui \`${usedPrefix}listuser\`.`
    )
  }
  if (resolved.code === 'index_out_of_range') {
    return (
      `*Nomor Urut Di Luar Batas*\n\n` +
      `Nomor \`${resolved.raw}\` tidak ditemukan pada daftar pengguna.\n` +
      `- Total pengguna tercatat : \`${resolved.maxIndex}\``
    )
  }
  if (resolved.code === 'scope_mismatch') {
    return (
      `*Target Bukan Pengguna*\n\n` +
      `Target \`${resolved.raw}\` adalah JID grup, bukan akun pengguna.\n` +
      `Gunakan perintah \`${usedPrefix}chat\` untuk mengelola grup.`
    )
  }
  if (resolved.code === 'invalid_target') {
    return (
      `*Target Pengguna Tidak Valid*\n\n` +
      `Argumen \`${resolved.raw}\` bukan nomor telepon, mention, JID pengguna (\`@s.whatsapp.net\`/\`@lid\`), atau \`#nomor\` yang valid.\n\n` +
      `*Contoh:*\n` +
      `\`${usedPrefix}${command} ${subCmd} 08123456789\``
    )
  }
  return (
    `*Target Pengguna Diperlukan*\n\n` +
    `Sebutkan target pengguna melalui reply, mention, nomor telepon, JID, atau \`#nomor\` dari \`${usedPrefix}listuser\`.\n\n` +
    `*Contoh:*\n` +
    `\`${usedPrefix}${command} ${subCmd} 08123456789\``
  )
}

const handler = async (m, { conn, args, command, usedPrefix }) => {
  const isListAlias = command === 'listuser'
  const isUnregAlias = command === 'unreg'
  const subCmd = isListAlias
    ? 'list'
    : isUnregAlias
      ? 'unreg'
      : String(args[0] || '').trim().toLowerCase()
  const subArgs = (isListAlias || isUnregAlias) ? args : args.slice(1)

  // 1. Guard: display user statistics and subcommand guide when invoked without arguments.
  if (!subCmd) {
    const allUsers = store.listUsers({ filter: 'all' })
    const regCount = allUsers.filter((u) => u.registered).length
    const bannedCount = allUsers.filter((u) => Boolean(u.blacklist)).length

    return await m.reply(
      `*Manajemen Pengguna*\n\n` +
      `Kelola data pengguna, registrasi, status blacklist, dan pemetaan identitas PN/LID secara terintegrasi.\n\n` +
      `*Ringkasan Saat Ini:*\n` +
      `- Terdaftar : \`${regCount}\` pengguna\n` +
      `- Total Tercatat : \`${allUsers.length}\` pengguna\n` +
      `- Dalam Blacklist : \`${bannedCount}\` pengguna\n` +
      `- Kontak Tersimpan : \`${store.getContactsCount()}\`\n` +
      `- Mapping LID : \`${store.getLidMappingsCount()}\`\n\n` +
      `*Perintah Tersedia:*\n` +
      `- \`${usedPrefix}${command} list [terdaftar|belum|blacklist] [hal]\` : Daftar lengkap pengguna\n` +
      `- \`${usedPrefix}${command} cari <kata_kunci>\` : Cari nama, nomor, JID, atau LID\n` +
      `- \`${usedPrefix}${command} info <target|#no>\` : Profil & status lengkap pengguna\n` +
      `- \`${usedPrefix}${command} add <target|#no> <nama>.<umur>\` : Daftar/ubah profil manual\n` +
      `- \`${usedPrefix}${command} unreg <target|#no>\` : Hapus status registrasi pengguna\n` +
      `- \`${usedPrefix}${command} resetwarn <target|#no>\` : Reset cooldown peringatan 24 jam\n` +
      `- \`${usedPrefix}${command} blacklist <target|#no> [durasi] [alasan]\` : Blokir pengguna\n` +
      `- \`${usedPrefix}${command} unblacklist <target|#no>\` : Buka blokir pengguna`
    )
  }

  // 2. Validate: reject unrecognized subcommands.
  if (!VALID_SUBCMDS.includes(subCmd)) {
    return await m.reply(
      `*Subperintah Tidak Valid*\n\n` +
      `Opsi \`${subCmd}\` tidak dikenali untuk \`${usedPrefix}${command}\`.\n\n` +
      `*Opsi Tersedia:*\n` +
      `- \`list\`, \`cari\`, \`info\`, \`add\`, \`unreg\`, \`resetwarn\`, \`blacklist\`, \`unblacklist\`\n\n` +
      `*Contoh:*\n` +
      `\`${usedPrefix}${command} list terdaftar\``
    )
  }

  const allUsers = store.listUsers({ filter: 'all' })
  const globalIndexMap = new Map()
  allUsers.forEach((u, idx) => globalIndexMap.set(u.jid, idx + 1))

  // Subcommand: list or search tracked users with status filters.
  if (subCmd === 'list' || subCmd === 'cari' || subCmd === 'search') {
    let filterSpec = LIST_FILTERS.all
    let searchQuery = ''
    let pageRaw = null

    if (subCmd === 'cari' || subCmd === 'search') {
      searchQuery = subArgs.join(' ').trim()
      if (!searchQuery) {
        return await m.reply(
          `*Kata Kunci Kosong*\n\n` +
          `Masukkan nama, nomor telepon, JID, atau LID yang ingin dicari.\n\n` +
          `*Contoh:*\n` +
          `\`${usedPrefix}user cari Budi\``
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
            `*Filter Pengguna Tidak Valid*\n\n` +
            `Filter \`${arg0}\` tidak dikenali.\n\n` +
            `*Filter Tersedia:*\n` +
            `- \`all\` / \`terdaftar\` / \`belum\` / \`blacklist\`\n\n` +
            `*Contoh:*\n` +
            `\`${usedPrefix}listuser terdaftar 1\``
          )
        }
        filterSpec = LIST_FILTERS[arg0Lower]
        if (subArgs[1]) pageRaw = subArgs[1]
      }
    }

    const filtered = store.listUsers({ filter: filterSpec.key, search: searchQuery })

    if (allUsers.length === 0) {
      return await m.reply(
        `*Daftar Pengguna Kosong*\n\n` +
        `Belum ada pengguna yang terdaftar atau tercatat di database.`
      )
    }

    if (filtered.length === 0) {
      const desc = searchQuery ? `pencarian \`${searchQuery}\`` : `filter \`${filterSpec.label}\``
      return await m.reply(
        `*Pengguna Tidak Ditemukan*\n\n` +
        `Tidak ada pengguna yang cocok dengan ${desc}.\n` +
        `- Total tercatat : \`${allUsers.length}\``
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

    const regTotal = allUsers.filter((u) => u.registered).length
    const banTotal = allUsers.filter((u) => Boolean(u.blacklist)).length
    const scopeTitle = searchQuery ? `Pencarian: ${searchQuery}` : filterSpec.label

    const lines = [
      `*Daftar Pengguna (${scopeTitle})*`,
      '',
      '*Ringkasan:*',
      `- Total Tercatat : \`${allUsers.length}\` (Terdaftar \`${regTotal}\` | Blacklist \`${banTotal}\`)`,
      `- Halaman : \`${paged.page}/${paged.totalPages}\` (\`${paged.totalItems}\` pengguna cocok)`,
      ''
    ]

    for (const u of paged.slice) {
      const refNum = globalIndexMap.get(u.jid) || 0
      const labelName = u.name || u.contactName || 'Tanpa Nama'
      const badges = [u.registered ? 'Terdaftar' : 'Belum Terdaftar']
      if (u.blacklist) badges.push(`Blacklist: ${formatRemaining(u.blacklist.expiresAt)}`)

      lines.push(`\`#${refNum}\` ${labelName}${u.username ? ` (\`@${u.username}\`)` : ''}${u.age ? ` (\`${u.age} th\`)` : ''}`)
      lines.push(`- ID : \`${u.pn || u.jid}\`${u.lid && u.lid !== (u.pn || u.jid) ? ` | \`${u.lid}\`` : ''}`)
      lines.push(`- Status : \`${badges.join(' | ')}\``)
      lines.push(`- Aktivitas : \`${u.commandCount}\` perintah | \`${formatRelativeTimeId(u.lastSeenAt)}\``)
      lines.push('')
    }

    lines.push(`Gunakan \`${usedPrefix}user info #<nomor>\` untuk detail lengkap pengguna.`)
    return await m.reply(lines.join('\n').trim())
  }

  // 3. Work & 4. Deliver: resolve target user across PN/LID aliases and run selected action.
  const resolved = resolveCommandTarget(m, subArgs, {
    indexList: allUsers,
    indexToTarget: (u) => ({
      targetJid: u.pn || u.jid,
      altJid: u.lid || null,
      type: 'user'
    })
  })

  if (!resolved.ok || resolved.type === 'chat') {
    const errObj = resolved.ok && resolved.type === 'chat'
      ? { code: 'scope_mismatch', raw: resolved.targetJid }
      : resolved
    return await m.reply(buildTargetErrorReply(errObj, usedPrefix, command, subCmd))
  }

  const identity = await resolveIdentity(conn, resolved.targetJid, resolved.altJid)
  const isProtected = isProtectedTarget(conn, identity)

  // Subcommand: show full identity, registration, and blacklist status.
  if (subCmd === 'info') {
    const userRow = store.getUser(identity.primaryJid, identity.altJid)
    const banRow = store.getBlacklist(identity.primaryJid, identity.altJid)
    const contact = store.getContact(identity.primaryJid, identity.altJid)
    const now = Date.now()
    const ONE_DAY = 24 * 60 * 60 * 1000
    const warnActive = Boolean(userRow?.warnedAt && now - Number(userRow.warnedAt) < ONE_DAY)

    const lines = ['*Profil Pengguna*', '', '*Identitas:*']
    if (userRow?.name) lines.push(`- Nama Profil : ${userRow.name}`)
    if (contact?.name || contact?.notify) lines.push(`- Nama Kontak : ${contact.name || contact.notify}`)
    if (identity.username) lines.push(`- Username : \`@${identity.username}\``)
    if (identity.phone) lines.push(`- Nomor : \`${identity.phone}\``)
    lines.push(`- JID : \`${identity.primaryJid}\``)
    if (identity.lidJid && identity.lidJid !== identity.primaryJid) {
      lines.push(`- LID : \`${identity.lidJid}\``)
    }
    lines.push(`- Peran : \`${isProtected ? 'Pemilik / Bot (Dilindungi)' : 'Pengguna'}\``)

    lines.push('')
    lines.push('*Registrasi & Aktivitas:*')
    if (userRow?.registeredAt) {
      lines.push(`- Status : \`Terdaftar\``)
      lines.push(`- Umur : \`${userRow.age} tahun\``)
      lines.push(`- Terdaftar Pada : \`${formatDateTimeId(userRow.registeredAt)}\``)
    } else {
      lines.push(`- Status : \`Belum Terdaftar\``)
      lines.push(`- Cooldown Peringatan : \`${warnActive ? formatRemaining(Number(userRow.warnedAt) + ONE_DAY) : 'Tidak aktif'}\``)
    }
    lines.push(`- Total Perintah : \`${userRow?.commandCount || 0}\``)
    lines.push(`- Terakhir Aktif : \`${formatRelativeTimeId(userRow?.lastSeenAt)}\``)

    lines.push('')
    lines.push('*Status Blacklist:*')
    if (banRow) {
      lines.push(`- Status : \`Diblokir\``)
      lines.push(`- Sisa Waktu : \`${formatRemaining(banRow.expiresAt)}\``)
      if (banRow.expiresAt > 0) lines.push(`- Berakhir : \`${formatDateTimeId(banRow.expiresAt)}\``)
      lines.push(`- Alasan : ${banRow.reason}`)
    } else {
      lines.push(`- Status : \`Aktif (Tidak Diblokir)\``)
    }

    return await m.reply(lines.join('\n'))
  }

  // Subcommand: manually add or update user registration profile.
  if (subCmd === 'add' || subCmd === 'edit') {
    const profileRaw = resolved.restArgs.join(' ').trim()
    if (!profileRaw) {
      return await m.reply(
        `*Data Profil Diperlukan*\n\n` +
        `Masukkan nama dan umur pengguna setelah target.\n\n` +
        `*Format:*\n` +
        `\`${usedPrefix}${command} ${subCmd} <target> <nama>.<umur>\`\n\n` +
        `*Contoh:*\n` +
        `\`${usedPrefix}${command} ${subCmd} 08123456789 Budi.20\``
      )
    }

    const validation = validateRegistrationInput(profileRaw)
    if (!validation.ok) {
      if (validation.code === 'name_length') {
        return await m.reply(
          `*Nama Tidak Valid*\n\n` +
          `Panjang nama harus antara \`2\` hingga \`32\` karakter.\n` +
          `- Input kamu : \`${validation.length}\` karakter`
        )
      }
      if (validation.code === 'age_format') {
        return await m.reply(
          `*Umur Tidak Valid*\n\n` +
          `Umur harus berupa angka bulat antara \`5\` hingga \`100\`.`
        )
      }
      if (validation.code === 'age_range') {
        return await m.reply(
          `*Umur Di Luar Batas*\n\n` +
          `Umur yang diperbolehkan adalah \`5\` hingga \`100\` tahun.\n` +
          `- Input kamu : \`${validation.age}\` tahun`
        )
      }
      return await m.reply(
        `*Format Profil Tidak Valid*\n\n` +
        `Pisahkan nama dan umur menggunakan titik \`.\` atau satu spasi.\n\n` +
        `*Contoh:*\n` +
        `\`${usedPrefix}${command} ${subCmd} 08123456789 Budi.20\``
      )
    }

    const existing = store.getUser(identity.primaryJid, identity.altJid)
    const wasRegistered = Boolean(existing?.registeredAt)
    store.registerUser(identity.primaryJid, validation.name, validation.age, {
      pn: identity.pnJid,
      lid: identity.lidJid,
      altJid: identity.altJid
    })

    return await m.reply(
      `${wasRegistered ? '*Profil Pengguna Diperbarui*' : '*Pengguna Berhasil Didaftarkan*'}\n\n` +
      `*Detail:*\n` +
      `- Target : \`${identity.primaryJid}\`\n` +
      `${identity.lidJid && identity.lidJid !== identity.primaryJid ? `- LID : \`${identity.lidJid}\`\n` : ''}` +
      `- Nama : \`${validation.name}\`\n` +
      `- Umur : \`${validation.age} tahun\`\n` +
      `- Status : \`Terdaftar\``
    )
  }

  // Subcommand: clear registration profile for a non-protected user.
  if (subCmd === 'unreg') {
    if (isProtected) {
      return await m.reply(
        `*Target Tidak Diizinkan*\n\n` +
        `Akun pemilik bot atau bot sendiri (\`${identity.primaryJid}\`) tidak dapat dihapus registrasinya.`
      )
    }

    const res = store.unregisterUser(identity.primaryJid, identity.altJid)
    if (!res.removed) {
      return await m.reply(
        `*Pengguna Belum Terdaftar*\n\n` +
        `Akun \`${identity.primaryJid}\` tidak memiliki status registrasi aktif.`
      )
    }

    return await m.reply(
      `*Registrasi Pengguna Dihapus*\n\n` +
      `- Target : \`${identity.primaryJid}\`\n` +
      `${res.user?.name ? `- Nama Sebelumnya : \`${res.user.name}\`\n` : ''}` +
      `- Status : \`Belum Terdaftar\``
    )
  }

  // Subcommand: reset 24-hour registration warning cooldown.
  if (subCmd === 'resetwarn') {
    const reset = store.resetUserWarning(identity.primaryJid, identity.altJid)
    if (!reset) {
      return await m.reply(
        `*Data Peringatan Tidak Ditemukan*\n\n` +
        `Tidak ada catatan peringatan registrasi untuk \`${identity.primaryJid}\`.`
      )
    }

    return await m.reply(
      `*Cooldown Peringatan Direset*\n\n` +
      `- Target : \`${identity.primaryJid}\`\n` +
      `- Status : \`Siap Menerima Peringatan Registrasi\``
    )
  }

  // Subcommand: blacklist a user across PN and LID aliases.
  if (subCmd === 'blacklist' || subCmd === 'ban') {
    if (isProtected) {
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

    const result = store.addBlacklist(identity.primaryJid, 'user', reason, durationMs, {
      altJid: identity.altJid,
      targetName: identity.name,
      blacklistedBy: m.sender
    })
    const entry = result.entry

    return await m.reply(
      `${result.updated ? '*Blacklist Pengguna Diperbarui*' : '*Blacklist Pengguna Ditambahkan*'}\n\n` +
      `*Detail:*\n` +
      `${identity.name ? `- Nama : ${identity.name}\n` : ''}` +
      `- Target : \`${entry.targetJid}\`\n` +
      `${entry.altJid ? `- Alias Terkait : \`${entry.altJid}\`\n` : ''}` +
      `- Durasi : \`${durationMs > 0 ? formatDuration(durationMs) : 'Permanen'}\`\n` +
      `${entry.expiresAt > 0 ? `- Berakhir : \`${formatDateTimeId(entry.expiresAt)}\`\n` : ''}` +
      `- Alasan : ${entry.reason}`
    )
  }

  // Subcommand: remove active blacklist across user PN and LID aliases.
  const removal = store.removeBlacklistEntry(identity.primaryJid, identity.altJid)
  if (!removal.removed) {
    return await m.reply(
      `*Target Tidak Ditemukan*\n\n` +
      `Pengguna \`${identity.primaryJid}\` tidak sedang berada di daftar hitam.`
    )
  }

  return await m.reply(
    `*Blacklist Pengguna Dihapus*\n\n` +
    `${identity.name ? `- Nama : ${identity.name}\n` : ''}` +
    `- Target : \`${removal.entry?.targetJid || identity.primaryJid}\`\n` +
    `- Status : \`Diizinkan Kembali\``
  )
}

handler.help = [
  'user [list|cari|info|add|unreg|resetwarn|blacklist|unblacklist]',
  'listuser [terdaftar|belum|blacklist] [halaman]',
  'unreg <target|#nomor>'
]
handler.tags = ['owner']
handler.command = ['user', 'usermanage', 'listuser', 'unreg']
handler.owner = true

export default handler
