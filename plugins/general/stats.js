/**
 * @file plugins/general/stats.js
 * Reports runtime telemetry, database sizes, memory usage, and host specifications.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  prepareWAMessageMedia,
  generateWAMessageFromContent
} from '@rexxhayanasi/elaina-baileys'
import {
  getSystemInfo,
  getTimeInfo,
  getConfig,
  formatSize
} from '../../utils/myfunction.js'
import store from '../../utils/store.js'

let cachedVideoBuffer = null
let preUploadedVideo = null

const box = (title, rows) => {
  let text = `╭──⇒ *${title}*\n│\n`
  for (const row of rows) {
    text += `│ ⇒ ${row}\n`
  }
  text += `╰────────────⇒`
  return text
}

/**
 * Formats byte size of a file path on disk or returns 0 B when absent.
 */
function getPathSize(filePath) {
  if (fs.existsSync(filePath)) {
    return formatSize(fs.statSync(filePath).size)
  }
  return '0 B'
}

const handler = async (m, { conn }) => {
  // 3. Work: collect runtime, database, memory, and OS metrics.
  const start = Date.now()
  const config = getConfig()
  const sys = getSystemInfo()
  const time = getTimeInfo()
  const procMem = process.memoryUsage()
  const latency = Date.now() - start

  const totalUsers = store.getRegisteredUsersCount()
  const totalBlacklists = store.getBlacklistCount()
  const chatSummary = store.getChatSummaryCounts()
  const totalGroups = chatSummary.groups
  const totalContacts = store.getContactsCount()

  const sessionDbSize = getPathSize('./database/session/session.db')
  const crmDbSize = getPathSize('./database/crmdb.db')

  const totalMemBytes = os.totalmem()
  const freeMemBytes = os.freemem()
  const usedMemBytes = totalMemBytes - freeMemBytes
  const ramUsagePct = ((usedMemBytes / totalMemBytes) * 100).toFixed(1)

  const loadAvg = os.loadavg()
  const loadStr = loadAvg[0] > 0 ? loadAvg.map((n) => n.toFixed(2)).join(', ') : 'Tidak tersedia (Windows)'

  const botBox = box(`Profil Sistem ${config.botName}`, [
    `Nama Bot : \`${config.botName}\``,
    `Versi : \`v${config.botVersion}\``,
    `Pemilik : \`${config.ownerName || 'habNoir'}\``,
    `Aktif Bot : \`${sys.uptime}\``,
    `Aktif Host : \`${sys.osUptime}\``,
    `Latensi : \`${latency} ms\``,
    `Prefix : \`${config.prefix?.single || '!'}\``,
    `Waktu : \`${time.dayName}, ${time.timeString}\``,
    `Tanggal : \`${time.dateString}\``
  ])

  const dbBox = box('Basis Data & Penyimpanan', [
    `Pengguna Terdaftar : \`${totalUsers}\``,
    `Daftar Hitam : \`${totalBlacklists}\``,
    `Grup Aktif : \`${totalGroups}\``,
    `Kontak Tersimpan : \`${totalContacts}\``,
    `Database Sesi : \`${sessionDbSize}\``,
    `Database CRM : \`${crmDbSize}\``
  ])

  const memBox = box('Proses & Memori', [
    `Node.js : \`${sys.nodeVersion}\``,
    `RSS Proses : \`${sys.rss}\``,
    `Heap Terpakai : \`${sys.heapUsed}\``,
    `Total Heap : \`${formatSize(procMem.heapTotal)}\``,
    `Memori Eksternal : \`${formatSize(procMem.external)}\``,
    `ArrayBuffers : \`${formatSize(procMem.arrayBuffers || 0)}\``
  ])

  const systemBox = box('Spesifikasi Server', [
    `Engine : \`${sys.baileysName}\` (\`v${sys.baileyVersion}\`)`,
    `Sistem Operasi : \`${sys.type} ${sys.release} (${sys.arch})\``,
    `Model CPU : ${sys.cpuModel}`,
    `Jumlah Core : \`${sys.cpuCores} Core\``,
    `Beban Sistem : \`${loadStr}\``,
    `Penggunaan RAM : \`${sys.usedRam} / ${sys.totalRam} (${ramUsagePct}%)\``,
    `RAM Tersedia : \`${sys.freeRam}\``
  ])

  const caption = `${botBox}\n\n${dbBox}\n\n${memBox}\n\n${systemBox}`
  const mediaDir = './media'

  if (!cachedVideoBuffer) {
    const targetVideo = [
      path.join(mediaDir, 'menu_gif.mp4'),
      path.join(mediaDir, 'menu.mp4')
    ].find((p) => fs.existsSync(p))

    if (targetVideo) {
      cachedVideoBuffer = fs.readFileSync(targetVideo)
    }
  }

  // 4. Deliver: send system report with pre-uploaded video banner or text fallback.
  if (cachedVideoBuffer) {
    if (!preUploadedVideo) {
      const media = await prepareWAMessageMedia(
        { video: cachedVideoBuffer, gifPlayback: true },
        { upload: conn.waUploadToServer }
      )
      preUploadedVideo = media.videoMessage
    }

    const videoMsg = generateWAMessageFromContent(
      m.chat,
      {
        videoMessage: {
          ...preUploadedVideo,
          caption,
          contextInfo: {
            isForwarded: true,
            forwardingScore: 9999,
            forwardedNewsletterMessageInfo: {
              newsletterJid: config.channelID,
              newsletterName: `${config.botName} - v${config.botVersion}`,
              serverMessageId: 1
            }
          }
        }
      },
      { userJid: conn.user.id, quoted: m }
    )

    return await conn.relayMessage(m.chat, videoMsg.message, { messageId: videoMsg.key.id })
  }

  return await m.reply(caption)
}

handler.help = ['stats', 'ping']
handler.tags = ['general']
handler.command = ['stats', 'botstats', 'status', 'ping']

export default handler
