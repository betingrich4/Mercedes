/**
 * @file plugins/tools/playcall.js
 * Group VoIP call music player streaming YouTube audio via elaina-baileys VoIP engine.
 */

import {
  MAX_DURATION_SEC,
  MAX_AUDIO_BYTES,
  extractYouTubeVideoId,
  formatDurationClock,
  getPlayCallConflict,
  playYouTubeInGroupCall,
  skipGroupCallTrack,
  stopGroupCall,
  setGroupCallMute,
  getGroupCallStatus
} from '../../utils/voipPlayer.js'

const SUBCOMMAND_LIST = ['status', 'info', 'queue', 'skip', 'next', 'stop', 'end', 'leave', 'mute', 'unmute', 'now', 'replace', 'add']

function buildBusyOtherGroupReply(res, usedPrefix, command) {
  const statusLine = res.starting ? 'Sedang memulai sesi' : 'Sedang aktif'
  return (
    `*Berbincang Grup Lain Sedang Berjalan*\n\n` +
    `Bot hanya dapat menjalankan satu sesi Berbincang Grup aktif dalam satu waktu.\n` +
    `- Grup Aktif : \`${res.activeGroupName}\`\n` +
    `- Status : \`${statusLine}\`\n\n` +
    `Tunggu sesi tersebut selesai atau hentikan dari grup terkait dengan \`${usedPrefix}${command} stop\`.`
  )
}

function buildNoActiveCallReply(usedPrefix, command) {
  return (
    `*Tidak Ada Berbincang Grup Aktif*\n\n` +
    `Saat ini bot tidak sedang membuka sesi Berbincang Grup di chat ini.\n\n` +
    `*Format:*\n` +
    `\`${usedPrefix}${command} <tautan_youtube>\``
  )
}

const handler = async (m, { conn, args, text, command, usedPrefix }) => {
  const cleanText = (text || '').trim()

  // 1. GUARD — tampilkan panduan lengkap ketika input kosong.
  if (!cleanText) {
    return await m.reply(
      `*Pemutar Audio Berbincang Grup*\n\n` +
      `Membuka sesi Berbincang Grup (Voice Chat senyap tanpa panggilan dering penuh) dan memutar audio YouTube ke stream grup.\n\n` +
      `*Format:*\n` +
      `- \`${usedPrefix}${command} <tautan_yt>\` : Buka Berbincang Grup atau tambah antrean\n` +
      `- \`${usedPrefix}${command} now <tautan_yt>\` : Putar langsung dan ganti antrean\n` +
      `- \`${usedPrefix}${command} status\` : Lihat status sesi dan antrean\n` +
      `- \`${usedPrefix}${command} skip\` : Lewati lagu yang sedang diputar\n` +
      `- \`${usedPrefix}${command} mute\` / \`unmute\` : Bisu atau bunyikan audio bot\n` +
      `- \`${usedPrefix}${command} stop\` : Akhiri sesi Berbincang Grup\n\n` +
      `*Ketentuan:*\n` +
      `- Hanya menerima tautan YouTube yang valid (\`youtube.com\` / \`youtu.be\`)\n` +
      `- Durasi maksimal \`${formatDurationClock(MAX_DURATION_SEC)}\` dan bukan siaran langsung aktif\n\n` +
      `*Contoh:*\n` +
      `\`${usedPrefix}${command} https://youtu.be/dQw4w9WgXcQ\``
    )
  }

  // 2. VALIDATE STRICT — tolak perintah jika bot sedang aktif atau memulai sesi di grup lain.
  const activeConflict = getPlayCallConflict(m.chat)
  if (activeConflict) {
    return await m.reply(buildBusyOtherGroupReply(activeConflict, usedPrefix, command))
  }

  const firstToken = String(args[0] || '').trim().toLowerCase()
  const restText = args.slice(1).join(' ').trim()

  // Subperintah: status / info / queue (tanpa tautan baru).
  if (firstToken === 'status' || firstToken === 'info' || (firstToken === 'queue' && !restText)) {
    const status = getGroupCallStatus(m.chat)
    if (!status.active) {
      return await m.reply(buildNoActiveCallReply(usedPrefix, command))
    }
    if (!status.sameGroup) {
      return await m.reply(buildBusyOtherGroupReply(status, usedPrefix, command))
    }

    const nowTitle = status.currentTrack?.title || 'Menunggu koneksi aktif'
    const nowDuration = status.currentTrack?.durationSec
      ? formatDurationClock(status.currentTrack.durationSec)
      : '-'
    const queueLines = status.queue.length
      ? status.queue
          .slice(0, 5)
          .map((item, idx) => `${idx + 1}. \`${item.title}\` (${formatDurationClock(item.durationSec)})`)
          .join('\n')
      : `- Antrean kosong`

    return await m.reply(
      `*Status Berbincang Grup*\n\n` +
      `- Status : \`${status.stateLabel}\`\n` +
      `- Peserta Terhubung : \`${status.connectedParticipants}\`\n` +
      `- Durasi Sesi : \`${formatDurationClock(status.elapsedSec)}\`\n` +
      `- Audio Bot : \`${status.muted ? 'Dibisukan' : 'Aktif'}\`\n` +
      `- Sedang Diputar : \`${nowTitle}\` (\`${nowDuration}\`)\n` +
      `- Total Antrean : \`${status.queue.length}\` lagu\n\n` +
      `*Daftar Antrean:*\n` +
      `${queueLines}`
    )
  }

  // Subperintah: skip / next.
  if (firstToken === 'skip' || firstToken === 'next') {
    const res = skipGroupCallTrack(m.chat)
    if (!res.ok) {
      if (res.reason === 'busy_other_group') {
        return await m.reply(buildBusyOtherGroupReply(res, usedPrefix, command))
      }
      if (res.reason === 'nothing_playing') {
        return await m.reply(
          `*Tidak Ada Lagu Aktif*\n\n` +
          `Audio sedang tidak memutar track apa pun untuk dilewati.\n` +
          `Gunakan \`${usedPrefix}${command} <tautan_yt>\` untuk memutar lagu.`
        )
      }
      return await m.reply(buildNoActiveCallReply(usedPrefix, command))
    }

    return await m.reply(
      `*Lagu Dilewati*\n\n` +
      `- Dilewati : \`${res.skippedTitle || 'Track sebelumnya'}\`\n` +
      `- Berikutnya : \`${res.nextTrack ? res.nextTrack.title : 'Tidak ada (antrean selesai)'}\``
    )
  }

  // Subperintah: stop / end / leave.
  if (firstToken === 'stop' || firstToken === 'end' || firstToken === 'leave') {
    const res = stopGroupCall(m.chat)
    if (!res.ok) {
      if (res.reason === 'busy_other_group') {
        return await m.reply(buildBusyOtherGroupReply(res, usedPrefix, command))
      }
      return await m.reply(buildNoActiveCallReply(usedPrefix, command))
    }

    return await m.reply(
      `*Berbincang Grup Dihentikan*\n\n` +
      `- ID Sesi : \`${res.callId}\`\n` +
      `- Durasi Aktif : \`${formatDurationClock(res.elapsedSec)}\`\n` +
      `- Track Terakhir : \`${res.lastTitle || '-'}\``
    )
  }

  // Subperintah: mute / unmute.
  if (firstToken === 'mute' || firstToken === 'unmute') {
    const targetMute = firstToken === 'mute'
    const res = await setGroupCallMute(m.chat, targetMute)
    if (!res.ok) {
      if (res.reason === 'busy_other_group') {
        return await m.reply(buildBusyOtherGroupReply(res, usedPrefix, command))
      }
      return await m.reply(buildNoActiveCallReply(usedPrefix, command))
    }

    return await m.reply(
      `*Audio Panggilan Diperbarui*\n\n` +
      `- Status Audio : \`${res.muted ? 'Dibisukan' : 'Aktif'}\`\n` +
      `- ID Panggilan : \`${res.callId}\``
    )
  }

  // 2. VALIDATE — pisahkan mode eksplisit (`now`/`replace`/`add`/`queue`) vs tautan langsung.
  const isReplace = firstToken === 'now' || firstToken === 'replace'
  const isExplicitAdd = firstToken === 'add' || firstToken === 'queue'
  const rawUrlInput = isReplace || isExplicitAdd ? restText : cleanText

  if ((isReplace || isExplicitAdd) && !rawUrlInput) {
    return await m.reply(
      `*Tautan YouTube Diperlukan*\n\n` +
      `Subperintah \`${firstToken}\` membutuhkan tautan video YouTube.\n\n` +
      `*Format:*\n` +
      `\`${usedPrefix}${command} ${firstToken} <tautan_yt>\`\n\n` +
      `*Contoh:*\n` +
      `\`${usedPrefix}${command} ${firstToken} https://youtu.be/dQw4w9WgXcQ\``
    )
  }

  const looksLikeUrl = /^(?:https?:\/\/|www\.|m\.|music\.|youtube\.com|youtu\.be)/i.test(rawUrlInput)
  const parsedYt = extractYouTubeVideoId(rawUrlInput)

  if (!parsedYt) {
    if (!isReplace && !isExplicitAdd && !looksLikeUrl && !cleanText.includes('/')) {
      return await m.reply(
        `*Subperintah Tidak Valid*\n\n` +
        `Opsi \`${firstToken}\` tidak dikenali untuk \`${usedPrefix}${command}\`.\n\n` +
        `*Perintah Tersedia:*\n` +
        `- \`${SUBCOMMAND_LIST.join('`, `')}\`\n` +
        `- Atau kirim langsung tautan YouTube\n\n` +
        `*Contoh:*\n` +
        `\`${usedPrefix}${command} https://youtu.be/dQw4w9WgXcQ\``
      )
    }

    return await m.reply(
      `*Tautan Tidak Valid*\n\n` +
      `Masukan \`${rawUrlInput}\` bukan tautan video YouTube yang valid.\n\n` +
      `*Format Didukung:*\n` +
      `- \`https://www.youtube.com/watch?v=...\`\n` +
      `- \`https://youtu.be/...\`\n` +
      `- \`https://music.youtube.com/watch?v=...\`\n\n` +
      `*Contoh:*\n` +
      `\`${usedPrefix}${command} https://youtu.be/dQw4w9WgXcQ\``
    )
  }

  // 3. WORK — resolusi audio YouTube dan mulai/gabung/antrekan di VoIP call grup.
  const result = await playYouTubeInGroupCall(conn, {
    groupJid: m.chat,
    groupMetadata: m.groupMetadata,
    url: parsedYt.canonicalUrl,
    requestedBy: m.pushName || m.senderNumber || '',
    requestedByJid: m.sender || '',
    requestedByAltJid: m.senderAlt || '',
    replaceCurrent: isReplace
  })

  if (!result.ok) {
    if (result.reason === 'busy_other_group') {
      return await m.reply(buildBusyOtherGroupReply(result, usedPrefix, command))
    }
    if (result.reason === 'busy_same_group') {
      return await m.reply(
        `*Permintaan Sebelumnya Masih Diproses*\n\n` +
        `Bot masih menyiapkan audio dan koneksi Berbincang Grup untuk grup ini. Tunggu beberapa saat sebelum mengirim perintah baru.`
      )
    }
    if (result.reason === 'no_remote_members') {
      return await m.reply(
        `*Tidak Ada Anggota Lain di Grup*\n\n` +
        `Bot membutuhkan minimal satu anggota lain di dalam grup untuk membuka sesi Berbincang Grup.`
      )
    }
    if (result.reason === 'duration_exceeded') {
      return await m.reply(
        `*Durasi Audio Melebihi Batas*\n\n` +
        `Durasi audio YouTube melebihi batas maksimal pemutaran panggilan grup.\n` +
        `- Durasi Audio : \`${formatDurationClock(result.durationSec)}\`\n` +
        `- Batas Maksimal : \`${formatDurationClock(result.maxDurationSec || MAX_DURATION_SEC)}\``
      )
    }
    if (result.reason === 'size_exceeded') {
      const maxMb = Math.round((result.maxBytes || MAX_AUDIO_BYTES) / (1024 * 1024))
      return await m.reply(
        `*Ukuran Audio Melebihi Batas*\n\n` +
        `Ukuran stream audio melebihi batas unduhan maksimal \`${maxMb}\` MB.`
      )
    }
    if (result.reason === 'live_not_supported') {
      return await m.reply(
        `*Siaran Langsung Tidak Didukung*\n\n` +
        `Siaran langsung (live stream) YouTube belum didukung untuk pemutaran panggilan suara.`
      )
    }
    if (result.reason === 'community_announce_not_supported') {
      return await m.reply(
        `*Grup Pengumuman Komunitas Tidak Didukung*\n\n` +
        `Saluran pengumuman komunitas tidak mendukung pembukaan Berbincang Grup.`
      )
    }
    if (result.reason === 'offer_rejected') {
      const sizeHint = result.participantTotal > 31
        ? ` pada grup besar (\`${result.participantTotal}\` anggota)`
        : ''
      const adminHint = result.announce
        ? `\n- Pastikan bot berstatus *Admin* karena grup ini mengaktifkan mode *Hanya Admin*`
        : ''
      const detail = result.code === '411'
        ? `Server WhatsApp menolak membuka Berbincang Grup baru (kode \`411\`) karena sudah ada Berbincang Grup aktif yang belum memiliki undangan ke sesi bot saat ini.\n\n` +
          `*Cara Mengatasi:*\n` +
          `- Akhiri dulu Berbincang Grup yang sedang berjalan, lalu kirim ulang \`${usedPrefix}${command} <tautan_yt>\` agar bot membuka ruang dan memutar audio\n` +
          `- Atau pastikan bot sudah online ketika Berbincang Grup dibuka agar bot otomatis menerima undangan dan bisa langsung bergabung`
        : result.code === '412'
          ? `Server WhatsApp menolak pembukaan Berbincang Grup${sizeHint} (kode \`412\` Precondition Failed). Umumnya terjadi karena grup besar melebihi batas/aturan Voice Chat server, masih ada sesi Voice Chat tersisa tanpa undangan bot, atau grup membatasi panggilan.\n\n` +
            `*Cara Mengatasi:*\n` +
            `- Pastikan tidak ada Berbincang Grup yang masih menggantung di grup ini${adminHint}\n` +
            `- Jika grup memiliki ratusan anggota, buka Voice Chat manual lebih dulu saat bot online agar bot otomatis bergabung`
          : `Server WhatsApp menolak permintaan Berbincang Grup (kode \`${result.code}\`).`
      return await m.reply(
        `*Gagal Memulai Berbincang Grup*\n\n` +
        `${detail}`
      )
    }
    return await m.reply(
      `*Audio Tidak Tersedia*\n\n` +
      `${result.message || 'Audio YouTube tidak dapat diproses saat ini.'}`
    )
  }

  const { track } = result
  const durationLabel = track.durationSec > 0 ? formatDurationClock(track.durationSec) : 'Tidak diketahui'

  // 4. DELIVER — kirim informasi pemutaran panggilan grup.
  if (result.action === 'queued') {
    return await m.reply(
      `*Ditambahkan ke Antrean Panggilan*\n\n` +
      `- Judul : \`${track.title}\`\n` +
      `- Kanal : \`${track.author}\`\n` +
      `- Durasi : \`${durationLabel}\`\n` +
      `- Posisi Antrean : \`#${result.position}\``
    )
  }

  if (result.action === 'replaced') {
    return await m.reply(
      `*Audio Panggilan Diganti*\n\n` +
      `- Judul : \`${track.title}\`\n` +
      `- Kanal : \`${track.author}\`\n` +
      `- Durasi : \`${durationLabel}\`\n` +
      `- ID Panggilan : \`${result.callId}\``
    )
  }

  if (result.action === 'joined') {
    return await m.reply(
      `*Berhasil Bergabung ke Berbincang Grup*\n\n` +
      `Grup ini sudah memiliki sesi Berbincang Grup aktif, sehingga bot langsung bergabung dan memutar audio ke stream.\n` +
      `- Judul : \`${track.title}\`\n` +
      `- Kanal : \`${track.author}\`\n` +
      `- Durasi : \`${durationLabel}\`\n` +
      `- ID Sesi : \`${result.callId}\`\n\n` +
      `Gunakan \`${usedPrefix}${command} skip\` untuk melewati lagu atau \`${usedPrefix}${command} stop\` untuk mengakhiri.`
    )
  }

  return await m.reply(
    `*Berbincang Grup Dimulai*\n\n` +
    `Bot telah membuka ruang Berbincang Grup (tarik panel bawah atau ketuk Gabung di bar obrolan). Audio akan otomatis diputar saat ada anggota yang bergabung.\n` +
    `- Judul : \`${track.title}\`\n` +
    `- Kanal : \`${track.author}\`\n` +
    `- Durasi : \`${durationLabel}\`\n` +
    `- Total Anggota : \`${result.participantCount}\` peserta\n` +
    `- ID Sesi : \`${result.callId}\`\n\n` +
    `Gunakan \`${usedPrefix}${command} skip\` untuk melewati lagu atau \`${usedPrefix}${command} stop\` untuk mengakhiri.`
  )
}

handler.help = [
  'playcall <tautan_yt>',
  'playcall now <tautan_yt>',
  'playcall skip',
  'playcall status',
  'playcall stop'
]
handler.tags = ['tools']
handler.command = ['playcall', 'pc']
handler.group = true

export default handler
