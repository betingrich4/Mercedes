/**
 * @file plugins/owner/spamedit.js
 * Owner stress-test command executing sequential target-message edits with latency telemetry.
 */

const DEFAULT_DELAY_MS = 1000

const activeRuns = new Map()

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Returns the active edit run for a chat, pruning stale orphaned entries automatically.
 */
function getActiveRun(chatId) {
  const run = activeRuns.get(chatId)
  if (!run) return null
  const staleLimit = Math.max(run.delayMs * 3, 15000)
  if ((Date.now() - run.lastTickAt) > staleLimit) {
    activeRuns.delete(chatId)
    return null
  }
  return run
}

const handler = async (m, { conn, text, command, usedPrefix }) => {
  const cleanText = (text || '').trim()

  // 1. Guard: show usage instructions when input is empty.
  if (!cleanText) {
    return await m.reply(
      `*Uji Edit Sesi*\n\n` +
      `Menguji kestabilan koneksi dan sesi WhatsApp melalui rangkaian pembaruan edit tahap pada satu pesan target.\n\n` +
      `*Format:*\n` +
      `\`${usedPrefix}${command} <jumlah> [jeda_ms]\`\n\n` +
      `*Ketentuan:*\n` +
      `- Jumlah edit : bebas (\`>= 1\`)\n` +
      `- Jeda antar edit : bebas dalam ms (\`0\` = tanpa jeda, default \`${DEFAULT_DELAY_MS}\` ms)\n\n` +
      `*Subperintah:*\n` +
      `- \`${usedPrefix}${command} status\` — lihat progres pengujian aktif\n` +
      `- \`${usedPrefix}${command} stop\` — hentikan pengujian yang berjalan\n\n` +
      `*Contoh:*\n` +
      `\`${usedPrefix}${command} 50 500\``
    )
  }

  const lower = cleanText.toLowerCase()

  // Handle status and stop controls for an active run in this chat.
  if (lower === 'stop') {
    const existing = getActiveRun(m.chat)
    if (!existing) {
      return await m.reply(
        `*Tidak Ada Pengujian Aktif*\n\n` +
        `Saat ini tidak ada proses \`${usedPrefix}${command}\` yang berjalan di chat ini.`
      )
    }
    existing.stop = true
    return await m.reply(
      `*Pengujian Dihentikan*\n\n` +
      `Permintaan penghentian diterima.\n` +
      `- Progres : \`${existing.done}/${existing.count}\``
    )
  }

  if (lower === 'status') {
    const existing = getActiveRun(m.chat)
    if (!existing) {
      return await m.reply(
        `*Tidak Ada Pengujian Aktif*\n\n` +
        `Saat ini tidak ada proses \`${usedPrefix}${command}\` yang berjalan di chat ini.`
      )
    }
    const elapsedSec = ((Date.now() - existing.startedAt) / 1000).toFixed(1)
    return await m.reply(
      `*Status Uji Edit Sesi*\n\n` +
      `- Progres : \`${existing.done}/${existing.count}\`\n` +
      `- Jeda : \`${existing.delayMs}\` ms\n` +
      `- Durasi berjalan : \`${elapsedSec}\` detik`
    )
  }

  // 2. Validate: reject overlapping runs or malformed count/delay arguments.
  if (getActiveRun(m.chat)) {
    return await m.reply(
      `*Pengujian Masih Berjalan*\n\n` +
      `Masih ada pengujian aktif di chat ini. Hentikan terlebih dahulu dengan \`${usedPrefix}${command} stop\`.`
    )
  }

  const tokens = cleanText.split(/\s+/)
  if (tokens.length > 2) {
    return await m.reply(
      `*Format Tidak Valid*\n\n` +
      `Perintah ini hanya menerima maksimal 2 parameter (\`<jumlah>\` dan opsional \`[jeda_ms]\`) tanpa teks pesan.\n\n` +
      `*Format:*\n` +
      `\`${usedPrefix}${command} <jumlah> [jeda_ms]\`\n\n` +
      `*Contoh:*\n` +
      `\`${usedPrefix}${command} 50 500\``
    )
  }

  if (!/^\d+$/.test(tokens[0])) {
    return await m.reply(
      `*Format Tidak Valid*\n\n` +
      `Parameter pertama \`${tokens[0]}\` harus berupa angka jumlah edit atau subperintah \`status\` / \`stop\`.\n\n` +
      `*Format:*\n` +
      `\`${usedPrefix}${command} <jumlah> [jeda_ms]\`\n\n` +
      `*Contoh:*\n` +
      `\`${usedPrefix}${command} 50 500\``
    )
  }

  const count = Number(tokens[0])
  if (!Number.isSafeInteger(count) || count < 1) {
    return await m.reply(
      `*Jumlah Tidak Valid*\n\n` +
      `Jumlah edit harus berupa bilangan bulat \`>= 1\`.\n` +
      `- Input kamu : \`${tokens[0]}\``
    )
  }

  let delayMs = DEFAULT_DELAY_MS
  if (tokens.length === 2) {
    if (!/^\d+$/.test(tokens[1])) {
      return await m.reply(
        `*Jeda Tidak Valid*\n\n` +
        `Jeda antar edit harus berupa bilangan bulat \`>= 0\` ms.\n` +
        `- Input kamu : \`${tokens[1]}\``
      )
    }
    delayMs = Number(tokens[1])
    if (!Number.isSafeInteger(delayMs) || delayMs < 0) {
      return await m.reply(
        `*Jeda Tidak Valid*\n\n` +
        `Jeda antar edit harus berupa bilangan bulat \`>= 0\` ms.\n` +
        `- Input kamu : \`${tokens[1]}\``
      )
    }
  }

  // 3. Work: send target message and perform sequential stage edits while measuring latency.
  const sent = await conn.sendMessage(
    m.chat,
    {
      text:
        `*Uji Edit Sesi*\n\n` +
        `- Tahap : \`0/${count}\`\n` +
        `- Jeda : \`${delayMs}\` ms`
    },
    { quoted: m }
  )

  if (!sent?.key?.id) {
    throw new Error('Pesan awal gagal dikirim sehingga proses edit tidak dapat dimulai.')
  }

  const run = {
    stop: false,
    count,
    delayMs,
    done: 0,
    startedAt: Date.now(),
    lastTickAt: Date.now()
  }
  activeRuns.set(m.chat, run)

  let completed = 0
  let sumMs = 0
  let minMs = Infinity
  let maxMs = 0

  for (let i = 1; i <= count; i++) {
    if (run.stop) break
    if (delayMs > 0) await sleep(delayMs)
    if (run.stop) break

    const t0 = Date.now()
    await conn.sendMessage(m.chat, {
      text:
        `*Uji Edit Sesi*\n\n` +
        `- Tahap : \`${i}/${count}\`\n` +
        `- Jeda : \`${delayMs}\` ms`,
      edit: sent.key
    })
    const dt = Date.now() - t0
    completed++
    sumMs += dt
    if (dt < minMs) minMs = dt
    if (dt > maxMs) maxMs = dt

    run.done = i
    run.lastTickAt = Date.now()
  }

  activeRuns.delete(m.chat)

  // 4. Deliver: edit target message with final completion status and latency metrics.
  const totalSec = ((Date.now() - run.startedAt) / 1000).toFixed(1)
  const avgMs = completed ? Math.round(sumMs / completed) : 0
  const finalMinMs = completed ? minMs : 0
  const statusLabel = run.stop ? 'Dihentikan manual' : 'Selesai'

  return await conn.sendMessage(m.chat, {
    text:
      `*Hasil Uji Edit Sesi*\n\n` +
      `- Status : \`${statusLabel}\`\n` +
      `- Edit berhasil : \`${completed}/${count}\`\n` +
      `- Jeda : \`${delayMs}\` ms\n` +
      `- Latensi rata-rata : \`${avgMs}\` ms (\`${finalMinMs}\` - \`${maxMs}\` ms)\n` +
      `- Total durasi : \`${totalSec}\` detik`,
    edit: sent.key
  })
}

handler.help = ['spamedit <jumlah> [jeda_ms]', 'spamedit status', 'spamedit stop']
handler.tags = ['owner']
handler.command = ['spamedit', 'testedit']
handler.owner = true

export default handler
