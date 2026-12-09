/**
 * @file plugins/owner/calldebug.js
 * Owner command to control Call Debug mode and inspect recorded CB:call forensic logs.
 */

import store from '../../utils/store.js'
import {
  isCallDebugEnabled,
  setCallDebugEnabled,
  resolveSelfChatJid
} from '../../utils/calldebug.js'

const ON_ARGS = ['on', 'aktif', 'enable']
const OFF_ARGS = ['off', 'nonaktif', 'disable']
const VALID_SUBCMDS = [...ON_ARGS, ...OFF_ARGS, 'status', 'last', 'detail', 'raw']

function formatDurationId(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0))
  if (s <= 0) return '0 detik'
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const rem = s % 60
  const parts = []
  if (h > 0) parts.push(`${h} jam`)
  if (m > 0) parts.push(`${m} menit`)
  if (rem > 0 || parts.length === 0) parts.push(`${rem} detik`)
  return parts.join(' ')
}

function formatTimeShort(ms) {
  const d = new Date(ms || Date.now())
  return new Intl.DateTimeFormat('id-ID', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).format(d)
}

function parseOptionalRowId(raw) {
  if (!raw) return { provided: false, id: null }
  const match = String(raw).trim().match(/^#?(\d+)$/)
  if (!match) return { provided: true, id: null }
  return { provided: true, id: Number(match[1]) }
}

const handler = async (m, { conn, args, command, usedPrefix }) => {
  const isLastAlias = command === 'lastcall'
  const subCmd = isLastAlias ? 'last' : (args[0] || '').trim().toLowerCase()
  const subArgs = isLastAlias ? args : args.slice(1)
  const active = isCallDebugEnabled()
  const selfJid = resolveSelfChatJid(conn) || conn.user?.id || '-'

  // 1. Guard: show usage overview and active Call Debug status on empty input.
  if (!subCmd) {
    return await m.reply(
      `*Call Debug*\n\n` +
      `Pantau stanza signaling panggilan WhatsApp dan kirim laporan debug lengkap secara otomatis ke chat nomor bot sendiri setelah panggilan selesai.\n\n` +
      `*Status Saat Ini:*\n` +
      `- Mode : \`${active ? 'Aktif' : 'Nonaktif'}\`\n` +
      `- Target : \`${selfJid}\`\n` +
      `- Riwayat Tersimpan : \`${store.getCallLogsCount()}\` panggilan\n\n` +
      `*Perintah Tersedia:*\n` +
      `- \`${usedPrefix}${command} on\` : Aktifkan Call Debug (tersimpan di \`config.json\`)\n` +
      `- \`${usedPrefix}${command} off\` : Nonaktifkan Call Debug\n` +
      `- \`${usedPrefix}${command} status\` : Cek status dan target pengiriman\n` +
      `- \`${usedPrefix}${command} last [jumlah]\` : Lihat riwayat panggilan terakhir\n` +
      `- \`${usedPrefix}${command} detail [#id]\` : Tampilkan ulang laporan debug panggilan\n` +
      `- \`${usedPrefix}${command} raw [#id] [-file]\` : Lihat stanza XML mentah \`<call>\``
    )
  }

  // 2. Validate: reject unrecognized subcommands.
  if (!VALID_SUBCMDS.includes(subCmd)) {
    return await m.reply(
      `*Subperintah Tidak Valid*\n\n` +
      `Opsi \`${subCmd}\` tidak dikenali untuk perintah \`${usedPrefix}${command}\`.\n\n` +
      `*Opsi Tersedia:*\n` +
      `- \`on\` / \`off\` / \`status\`\n` +
      `- \`last [jumlah]\`\n` +
      `- \`detail [#id]\`\n` +
      `- \`raw [#id] [-file]\`\n\n` +
      `*Contoh:*\n` +
      `\`${usedPrefix}${command} on\``
    )
  }

  // Subcommand: enable Call Debug permanently in config.json.
  if (ON_ARGS.includes(subCmd)) {
    setCallDebugEnabled(true)
    return await m.reply(
      `*Call Debug Diaktifkan*\n\n` +
      `Laporan debug panggilan akan dikirim otomatis ke nomor bot sendiri setiap panggilan berakhir.\n\n` +
      `*Detail:*\n` +
      `- Status : \`Aktif\`\n` +
      `- Config : \`callDebug: true\`\n` +
      `- Target : \`${selfJid}\``
    )
  }

  // Subcommand: disable Call Debug permanently in config.json.
  if (OFF_ARGS.includes(subCmd)) {
    setCallDebugEnabled(false)
    return await m.reply(
      `*Call Debug Dinonaktifkan*\n\n` +
      `Pemantauan dan pengiriman laporan debug panggilan telah dimatikan.\n\n` +
      `*Detail:*\n` +
      `- Status : \`Nonaktif\`\n` +
      `- Config : \`callDebug: false\``
    )
  }

  // Subcommand: report Call Debug status and latest call record.
  if (subCmd === 'status') {
    const latest = store.getLatestCallLog()
    const latestLine = latest
      ? `- Panggilan Terakhir : \`#${latest.id}\` (\`${latest.callerPn || latest.callerJid || '-'}\` · \`${formatTimeShort(latest.updatedAt)}\`)`
      : `- Panggilan Terakhir : \`Belum ada\``

    return await m.reply(
      `*Status Call Debug*\n\n` +
      `- Mode : \`${active ? 'Aktif' : 'Nonaktif'}\`\n` +
      `- Target Pengiriman : \`${selfJid}\`\n` +
      `- Riwayat Tersimpan : \`${store.getCallLogsCount()}\` panggilan\n` +
      `${latestLine}\n\n` +
      `*Pengaturan:*\n` +
      `- Aktifkan : \`${usedPrefix}${command} on\`\n` +
      `- Matikan : \`${usedPrefix}${command} off\``
    )
  }

  // Subcommand: list recent recorded call logs.
  if (subCmd === 'last') {
    const limitRaw = subArgs[0]
    if (limitRaw && !/^\d+$/.test(limitRaw)) {
      return await m.reply(
        `*Jumlah Tidak Valid*\n\n` +
        `Masukkan angka bulat antara \`1\` hingga \`20\`.\n\n` +
        `*Contoh:*\n` +
        `\`${usedPrefix}${command} last 10\``
      )
    }

    const limit = Math.min(Math.max(Number(limitRaw || 5), 1), 20)
    const rows = store.listCallLogs(limit)

    if (!rows.length) {
      return await m.reply(
        `*Riwayat Panggilan Kosong*\n\n` +
        `Belum ada data panggilan yang terekam.\n` +
        `Pastikan Call Debug aktif melalui \`${usedPrefix}calldebug on\`.`
      )
    }

    const lines = [`*Riwayat Panggilan Terakhir (${rows.length})*`, '']
    for (const row of rows) {
      const who = row.callerName
        ? `${row.callerName} (\`${row.callerPn || row.callerJid || '-'}\`)`
        : `\`${row.callerPn || row.callerJid || '-'}\``
      const kind = `${row.isVideo ? 'Video' : 'Suara'}${row.isGroup ? ' Grup' : ''}`
      lines.push(`\`#${row.id}\` ${who}`)
      lines.push(`- Tipe : \`${kind}\` | Status : \`${row.reason || row.status}\` | Durasi : \`${formatDurationId(row.durationSec)}\``)
      lines.push(`- Waktu : \`${formatTimeShort(row.updatedAt)}\``)
      lines.push('')
    }
    lines.push(`Gunakan \`${usedPrefix}calldebug detail #id\` atau \`${usedPrefix}calldebug raw #id\`.`)

    return await m.reply(lines.join('\n').trim())
  }

  // 3. Work & 4. Deliver: render call summary or raw XML stanza JSON for detail/raw subcommands.
  const nonFlagArgs = subArgs.filter((tok) => !tok.startsWith('-'))
  const flags = subArgs.filter((tok) => tok.startsWith('-')).map((f) => f.toLowerCase())

  const unknownFlags = flags.filter((f) => f !== '-file')
  if (unknownFlags.length > 0) {
    return await m.reply(
      `*Flag Tidak Valid*\n\n` +
      `Flag \`${unknownFlags.join('`, `')}\` tidak dikenali.\n` +
      `Flag opsional yang didukung hanya \`-file\`.`
    )
  }

  const parsedId = parseOptionalRowId(nonFlagArgs[0])
  if (parsedId.provided && parsedId.id === null) {
    return await m.reply(
      `*ID Panggilan Tidak Valid*\n\n` +
      `Argumen \`${nonFlagArgs[0]}\` harus berupa angka atau format \`#id\`.\n\n` +
      `*Contoh:*\n` +
      `\`${usedPrefix}${command} ${subCmd} #1\``
    )
  }

  const row = parsedId.provided ? store.getCallLogById(parsedId.id) : store.getLatestCallLog()
  if (!row) {
    return await m.reply(
      `*Log Panggilan Tidak Ditemukan*\n\n` +
      (parsedId.provided
        ? `Tidak ada log panggilan dengan ID \`#${parsedId.id}\`.`
        : `Belum ada log panggilan yang tersimpan.`)
    )
  }

  if (subCmd === 'detail') {
    return await m.reply(
      row.summary ||
      `*Call Debug (#${row.id})*\n\n- ID : \`${row.callId}\`\n- Status : \`${row.status}\``
    )
  }

  // Dispatch full raw XML stanza dump as file attachment or formatted code block.
  const parsedRaw = JSON.parse(row.rawJson || '{}')
  const prettyJson = JSON.stringify(parsedRaw, null, 2)
  const wantFile = flags.includes('-file') || prettyJson.length > 3400

  if (wantFile) {
    return await conn.sendMessage(
      m.chat,
      {
        document: Buffer.from(prettyJson, 'utf8'),
        fileName: `calldebug_${row.id}_${row.callId}.json`,
        mimetype: 'application/json',
        caption:
          `*Raw Stanza Call Debug (#${row.id})*\n\n` +
          `- ID : \`${row.callId}\`\n` +
          `- Target : \`${row.callerPn || row.callerJid || '-'}\`\n` +
          `- Status : \`${row.reason || row.status}\``
      },
      { quoted: m }
    )
  }

  return await m.reply(
    `*Raw Stanza Call Debug (#${row.id})*\n\n` +
    `- ID : \`${row.callId}\`\n` +
    `- Target : \`${row.callerPn || row.callerJid || '-'}\`\n\n` +
    `\`\`\`json\n${prettyJson}\n\`\`\``
  )
}

handler.help = ['calldebug <on|off|status|last|detail|raw>', 'lastcall [jumlah]']
handler.tags = ['owner']
handler.command = ['calldebug', 'cdebug', 'callinfo', 'lastcall']
handler.owner = true

export default handler
