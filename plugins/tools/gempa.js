/**
 * @file plugins/tools/gempa.js
 * Fetches latest BMKG earthquake data and manages per-chat real-time alert subscriptions.
 */

import store from '../../utils/store.js'
import { fetchBuffer } from '../../utils/myfunction.js'

const ON_ARGS = ['on', 'aktif', 'enable']
const OFF_ARGS = ['off', 'nonaktif', 'disable']

const handler = async (m, { conn, args, command, usedPrefix }) => {
  const subCmd = (args[0] || '').trim().toLowerCase()

  // 2. Validate: reject unrecognized subcommands.
  if (subCmd && !ON_ARGS.includes(subCmd) && !OFF_ARGS.includes(subCmd) && subCmd !== 'status') {
    return await m.reply(
      `*Subperintah Tidak Valid*\n\n` +
      `Opsi \`${subCmd}\` tidak dikenali untuk perintah \`${usedPrefix}${command}\`.\n\n` +
      `*Perintah Tersedia:*\n` +
      `- \`${usedPrefix}${command}\` : Tampilkan info gempa terkini BMKG\n` +
      `- \`${usedPrefix}${command} on\` : Aktifkan notifikasi otomatis\n` +
      `- \`${usedPrefix}${command} off\` : Nonaktifkan notifikasi otomatis\n` +
      `- \`${usedPrefix}${command} status\` : Cek status notifikasi chat ini`
    )
  }

  // Subcommand: toggle or query automatic earthquake notifications for this chat.
  if (ON_ARGS.includes(subCmd)) {
    if (m.isGroup && !m.isAdmin && !m.isOwner) {
      return await m.reply(
        `*Izin Diperlukan*\n\n` +
        `Hanya admin grup yang dapat mengatur notifikasi gempa otomatis.`
      )
    }

    store.setGempaNotify(m.chat, true)
    return await m.reply(
      `*Notifikasi Gempa Diaktifkan*\n\n` +
      `Peringatan gempa BMKG secara real-time kini aktif untuk chat ini.\n` +
      `- ID Chat : \`${m.chat}\`\n` +
      `- Status : \`Aktif\``
    )
  }

  if (OFF_ARGS.includes(subCmd)) {
    if (m.isGroup && !m.isAdmin && !m.isOwner) {
      return await m.reply(
        `*Izin Diperlukan*\n\n` +
        `Hanya admin grup yang dapat mengatur notifikasi gempa otomatis.`
      )
    }

    store.setGempaNotify(m.chat, false)
    return await m.reply(
      `*Notifikasi Gempa Dinonaktifkan*\n\n` +
      `Peringatan gempa BMKG untuk chat ini telah dimatikan.\n` +
      `- ID Chat : \`${m.chat}\`\n` +
      `- Status : \`Nonaktif\``
    )
  }

  if (subCmd === 'status') {
    const isEnabled = store.getGempaNotify(m.chat)
    return await m.reply(
      `*Status Notifikasi Gempa*\n\n` +
      `- ID Chat : \`${m.chat}\`\n` +
      `- Status : \`${isEnabled ? 'Aktif' : 'Nonaktif'}\`\n\n` +
      `*Pengaturan:*\n` +
      `- Aktifkan : \`${usedPrefix}${command} on\`\n` +
      `- Matikan : \`${usedPrefix}${command} off\``
    )
  }

  // 3. Work: retrieve latest seismic telemetry and shakemap graphic from BMKG.
  const jsonBuffer = await fetchBuffer('https://data.bmkg.go.id/DataMKG/TEWS/autogempa.json')
  const data = JSON.parse(jsonBuffer.toString('utf-8'))
  const gempa = data?.Infogempa?.gempa

  if (!gempa) {
    throw new Error('Gagal membaca data gempa dari server BMKG.')
  }

  const shakemapUrl = `https://data.bmkg.go.id/DataMKG/TEWS/${gempa.Shakemap}`
  const imageBuffer = await fetchBuffer(shakemapUrl)

  // 4. Deliver: send HD shakemap image with seismic summary caption.
  const caption =
    `*Info Gempa Terkini BMKG*\n\n` +
    `- Waktu : \`${gempa.Tanggal}, ${gempa.Jam}\`\n` +
    `- Magnitudo : \`${gempa.Magnitude} SR\`\n` +
    `- Kedalaman : \`${gempa.Kedalaman}\`\n` +
    `- Koordinat : \`${gempa.Coordinates}\` (${gempa.Lintang}, ${gempa.Bujur})\n` +
    `- Lokasi : ${gempa.Wilayah}\n` +
    `- Potensi : ${gempa.Potensi}\n` +
    `- Dirasakan : ${gempa.Dirasakan || 'Tidak tercatat'}\n\n` +
    `*Sumber:* BMKG Indonesia`

  return await conn.sendMessage(
    m.chat,
    { image: imageBuffer, hd: true, caption },
    { quoted: m }
  )
}

handler.help = ['gempa', 'gempa <on|off|status>']
handler.tags = ['tools']
handler.command = ['gempa', 'bmkg', 'infogempa']

export default handler
