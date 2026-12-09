/**
 * @file plugins/owner/listblacklist.js
 * Lists active user and chat blacklists with filtering, search, and consistent #index IDs.
 */

import store from '../../utils/store.js'
import {
  isDefaultGroupBlacklistEnabled,
  formatRemaining,
  formatDateTimeId,
  paginateList
} from '../../utils/accessManager.js'

const PAGE_SIZE = 10

const FILTER_MAP = {
  all: { type: 'all', mode: 'all', label: 'Semua' },
  semua: { type: 'all', mode: 'all', label: 'Semua' },
  user: { type: 'user', mode: 'all', label: 'Pengguna' },
  pengguna: { type: 'user', mode: 'all', label: 'Pengguna' },
  grup: { type: 'chat', mode: 'all', label: 'Grup/Chat' },
  group: { type: 'chat', mode: 'all', label: 'Grup/Chat' },
  chat: { type: 'chat', mode: 'all', label: 'Grup/Chat' },
  permanen: { type: 'all', mode: 'permanent', label: 'Permanen' },
  permanent: { type: 'all', mode: 'permanent', label: 'Permanen' },
  sementara: { type: 'all', mode: 'temporary', label: 'Sementara' },
  temporary: { type: 'all', mode: 'temporary', label: 'Sementara' },
  temp: { type: 'all', mode: 'temporary', label: 'Sementara' }
}

const SEARCH_KEYWORDS = new Set(['cari', 'search', 'find'])

const handler = async (m, { args, usedPrefix, command }) => {
  const firstRaw = String(args[0] || '').trim()
  const firstLower = firstRaw.toLowerCase()

  let filterSpec = FILTER_MAP.all
  let searchQuery = ''
  let pageRaw = null

  // 2. Validate: parse filter mode, search keyword, or page number strictly.
  if (firstLower && SEARCH_KEYWORDS.has(firstLower)) {
    searchQuery = args.slice(1).join(' ').trim()
    if (!searchQuery) {
      return await m.reply(
        `*Kata Kunci Kosong*\n\n` +
        `Masukkan kata kunci nama, nomor, JID, atau alasan untuk mencari daftar blacklist.\n\n` +
        `*Contoh:*\n` +
        `\`${usedPrefix}${command} cari spam\``
      )
    }
  } else if (firstRaw && /^\d+$/.test(firstRaw)) {
    pageRaw = firstRaw
  } else if (firstLower) {
    if (!FILTER_MAP[firstLower]) {
      return await m.reply(
        `*Filter Tidak Valid*\n\n` +
        `Filter \`${firstRaw}\` tidak dikenali untuk \`${usedPrefix}${command}\`.\n\n` +
        `*Opsi Tersedia:*\n` +
        `- \`${usedPrefix}${command} [halaman]\` : Semua blacklist aktif\n` +
        `- \`${usedPrefix}${command} user [halaman]\` : Khusus pengguna\n` +
        `- \`${usedPrefix}${command} grup [halaman]\` : Khusus grup/chat\n` +
        `- \`${usedPrefix}${command} permanen [halaman]\` : Khusus permanen\n` +
        `- \`${usedPrefix}${command} sementara [halaman]\` : Khusus berdurasi\n` +
        `- \`${usedPrefix}${command} cari <kata_kunci>\` : Cari entri tertentu`
      )
    }
    filterSpec = FILTER_MAP[firstLower]
    if (args[1]) pageRaw = args[1]
  }

  // 3. Work: build global #index map alongside filtered entries for quick !unblacklist targeting.
  const allActive = store.listBlacklists()
  const globalIndexMap = new Map()
  allActive.forEach((row, idx) => globalIndexMap.set(row.targetJid, idx + 1))

  const filtered = store.listBlacklists({
    type: filterSpec.type,
    mode: filterSpec.mode,
    search: searchQuery
  })

  const defaultGroupBl = isDefaultGroupBlacklistEnabled()
  const chatSummary = store.getChatSummaryCounts(defaultGroupBl)

  if (allActive.length === 0) {
    const modeLine = defaultGroupBl
      ? `\n\n*Kebijakan Grup Default:*\n- Mode : \`Semua Grup Blacklist\`\n- Grup Diizinkan : \`${chatSummary.whitelistedGroups}\` dari \`${chatSummary.groups}\` grup tercatat\n\nGunakan \`${usedPrefix}unblacklist\` di dalam grup untuk mengizinkan grup tertentu.`
      : ''
    return await m.reply(
      `*Daftar Blacklist Aktif*\n\n` +
      `Saat ini tidak ada entri blacklist eksplisit di database.${modeLine}`
    )
  }

  if (filtered.length === 0) {
    const scopeText = searchQuery
      ? `pencarian \`${searchQuery}\``
      : `filter \`${filterSpec.label}\``
    return await m.reply(
      `*Data Tidak Ditemukan*\n\n` +
      `Tidak ada entri blacklist aktif yang cocok dengan ${scopeText}.\n` +
      `- Total blacklist aktif : \`${allActive.length}\``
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

  // 4. Deliver: send blacklist summary statistics and paginated #index list.
  const userTotal = allActive.filter((r) => r.type === 'user').length
  const chatTotal = allActive.filter((r) => r.type === 'chat').length
  const permTotal = allActive.filter((r) => !r.expiresAt || r.expiresAt <= 0).length
  const tempTotal = allActive.length - permTotal

  const scopeTitle = searchQuery
    ? `Pencarian: ${searchQuery}`
    : filterSpec.label

  const lines = [
    `*Daftar Blacklist Aktif (${scopeTitle})*`,
    '',
    '*Ringkasan:*',
    `- Mode Grup Default : \`${defaultGroupBl ? `Semua Grup Blacklist (Diizinkan: ${chatSummary.whitelistedGroups})` : 'Normal (Tidak Diblokir Default)'}\``,
    `- Blacklist Eksplisit : \`${allActive.length}\` (Pengguna \`${userTotal}\` | Grup/Chat \`${chatTotal}\`)`,
    `- Durasi : Permanen \`${permTotal}\` | Sementara \`${tempTotal}\``,
    `- Halaman : \`${paged.page}/${paged.totalPages}\` (\`${paged.totalItems}\` entri cocok)`,
    ''
  ]

  for (const item of paged.slice) {
    const refNum = globalIndexMap.get(item.targetJid) || 0
    const isGroup = item.targetJid.endsWith('@g.us')
    const liveName = isGroup
      ? store.getGroupSubject(item.targetJid)
      : store.getName(item.targetJid, item.altJid)
    const cleanName = liveName && liveName !== 'Anonymous' ? liveName : (item.targetName || null)
    const typeLabel = item.type === 'chat' ? (isGroup ? 'Grup' : 'Chat') : 'Pengguna'
    const remaining = formatRemaining(item.expiresAt)
    const titleSuffix = cleanName ? ` ${cleanName}` : ''

    lines.push(`\`#${refNum}\`${titleSuffix} (\`${typeLabel}\`)`)
    lines.push(`- Target : \`${item.targetJid}\`${item.altJid ? ` | \`${item.altJid}\`` : ''}`)
    lines.push(`- Sisa Waktu : \`${remaining}\`${item.expiresAt > 0 ? ` (s/d \`${formatDateTimeId(item.expiresAt)}\`)` : ''}`)
    lines.push(`- Alasan : ${item.reason}`)
    lines.push(`- Ditambahkan : \`${formatDateTimeId(item.blacklistedAt)}\``)
    lines.push('')
  }

  lines.push(`Gunakan \`${usedPrefix}unblacklist #<nomor>\` untuk membuka blokir dengan cepat.`)
  if (paged.page < paged.totalPages) {
    const nextHint = filterSpec === FILTER_MAP.all
      ? `${usedPrefix}${command} ${paged.page + 1}`
      : `${usedPrefix}${command} ${firstLower} ${paged.page + 1}`
    lines.push(`Halaman berikutnya : \`${nextHint}\``)
  }

  return await m.reply(lines.join('\n').trim())
}

handler.help = ['listblacklist [user|grup|permanen|sementara|cari <kata>] [halaman]']
handler.tags = ['owner']
handler.command = ['listblacklist', 'listban']
handler.owner = true

export default handler
