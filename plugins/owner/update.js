/**
 * @file plugins/owner/update.js
 * Owner command for checking updates, recode-safe upgrades, file locks, backups, and rollbacks.
 */

import {
  applyUpdate,
  checkForUpdates,
  getUpdateConfig,
  listBackups,
  normalizeRelPath,
  rollbackUpdate,
  saveUpdateConfigPatch,
  scheduleGracefulRestart
} from '../../utils/updater.js'

const VALID_MODES = ['safe', 'merge', 'core']

function formatFilePreview(files, limit = 8) {
  if (!Array.isArray(files) || files.length === 0) return ''
  const shown = files.slice(0, limit).map((f) => `- \`${f}\``)
  if (files.length > limit) {
    shown.push(`- dan \`${files.length - limit}\` berkas lainnya`)
  }
  return shown.join('\n')
}

function formatModeDescription(mode) {
  if (mode === 'merge') {
    return 'Gabung 3-arah otomatis untuk recode yang tidak bentrok, lewati konflik asli'
  }
  if (mode === 'core') {
    return 'Hanya perbarui file inti (`index.js`, `handler.js`, `utils/*`), folder `plugins/` tidak disentuh'
  }
  return 'Perbarui berkas bersih saja, lindungi dan lewati semua berkas hasil recode'
}

const handler = async (m, { args, command, usedPrefix }) => {
  const sub = (args[0] || 'check').toLowerCase()
  const cfg = getUpdateConfig()

  // Subcommand: check local vs upstream version and detect modified files.
  if (sub === 'check' || sub === 'cek' || sub === 'status') {
    const modeArg = (args[1] || '').toLowerCase()
    if (modeArg && !VALID_MODES.includes(modeArg)) {
      return await m.reply(
        `*Mode Tidak Valid*\n\n` +
        `Mode \`${modeArg}\` tidak dikenali.\n\n` +
        `*Opsi Valid:*\n` +
        `- \`safe\` : lewati semua berkas hasil recode\n` +
        `- \`merge\` : gabung 3-arah otomatis jika tidak bentrok\n` +
        `- \`core\` : hanya perbarui mesin inti (tanpa \`plugins/\`)\n\n` +
        `*Contoh:*\n` +
        `\`${usedPrefix}${command} check safe\``
      )
    }

    const info = await checkForUpdates({ force: true, mode: modeArg || cfg.mode })
    const { plan } = info

    const lines = [
      `*Pengecekan Versi Base*`,
      ``,
      `- Repositori : \`${info.repo}\` (\`${info.branch}\`)`,
      `- Versi Lokal : \`v${info.localVersion}\` (\`${info.localCommitShort}\`)`,
      `- Versi Terbaru : \`v${info.remoteVersion}\` (\`${info.remoteCommitShort}\`)`,
      `- Status : \`${info.hasUpdate ? 'Pembaruan Tersedia' : 'Sudah Terbaru'}\``,
      `- Mode Update : \`${info.mode}\``,
      `- Auto-Apply : \`${cfg.autoApply ? 'Aktif' : 'Nonaktif'}\``
    ]

    if (info.hasUpdate) {
      lines.push(
        ``,
        `*Ringkasan Rencana Pembaruan:*`,
        `- Aman diperbarui : \`${plan.safeUpdate.length}\` berkas`,
        `- Berkas baru : \`${plan.newFiles.length}\` berkas`,
        `- Recode terlindungi : \`${plan.recodedConflicts.length}\` berkas`,
        `- Dikunci (ignore) : \`${plan.lockedFiles.length}\` berkas`
      )
      if (plan.skippedCoreMode.length > 0) {
        lines.push(`- Dilewati (mode core) : \`${plan.skippedCoreMode.length}\` berkas`)
      }
      if (plan.configMerge) {
        lines.push(`- Konfigurasi : \`config.json\` (smart-merge key baru saja)`)
      }
      if (plan.packageMerge) {
        lines.push(`- Dependensi : \`package.json\` (pertahankan paket kustom)`)
      }

      if (info.commitsAhead.length > 0) {
        lines.push(``, `*Perubahan Terbaru:*`)
        for (const c of info.commitsAhead.slice(0, 6)) {
          lines.push(`- \`${c.sha}\` ${c.message}`)
        }
        if (info.commitsAhead.length > 6) {
          lines.push(`- dan \`${info.commitsAhead.length - 6}\` commit lainnya`)
        }
      }

      if (plan.recodedConflicts.length > 0) {
        lines.push(
          ``,
          `*Berkas Recode Terdeteksi (Tidak Akan Ditimpa):*`,
          formatFilePreview(plan.recodedConflicts, 8)
        )
      }

      lines.push(
        ``,
        `*Tindakan:*`,
        `- Terapkan aman : \`${usedPrefix}${command} apply\``,
        `- Gabung 3-arah : \`${usedPrefix}${command} apply merge\``,
        `- Inti saja : \`${usedPrefix}${command} apply core\``
      )
    } else {
      lines.push(
        ``,
        `*Pengaturan & Bantuan:*`,
        `- Ubah mode : \`${usedPrefix}${command} mode <safe|merge|core>\``,
        `- Auto-apply : \`${usedPrefix}${command} auto <on|off>\``,
        `- Kunci berkas : \`${usedPrefix}${command} ignore <list|add|del> [path]\``,
        `- Riwayat backup : \`${usedPrefix}${command} backups\``,
        `- Rollback : \`${usedPrefix}${command} rollback [id]\``
      )
    }

    return await m.reply(lines.join('\n'))
  }

  // Subcommand: apply upstream update with backup snapshots and syntax verification.
  if (sub === 'apply' || sub === 'install' || sub === 'terapkan') {
    const modeArg = (args[1] || '').toLowerCase()
    if (modeArg && !VALID_MODES.includes(modeArg)) {
      return await m.reply(
        `*Mode Tidak Valid*\n\n` +
        `Mode \`${modeArg}\` tidak dikenali.\n\n` +
        `*Opsi Valid:*\n` +
        `- \`safe\` : perbarui berkas bersih saja, lindungi semua recode\n` +
        `- \`merge\` : gabung 3-arah jika tidak bentrok, lindungi konflik\n` +
        `- \`core\` : perbarui mesin inti saja tanpa menyentuh \`plugins/\`\n\n` +
        `*Contoh:*\n` +
        `\`${usedPrefix}${command} apply safe\``
      )
    }

    const res = await applyUpdate({ mode: modeArg || cfg.mode })

    if (res.upToDate) {
      return await m.reply(
        `*Sudah Versi Terbaru*\n\n` +
        `Base bot sudah berada di versi terbaru \`v${res.check.localVersion}\` (\`${res.check.localCommitShort}\`).`
      )
    }

    const lines = [
      `*Pembaruan Base Selesai*`,
      ``,
      `- Versi : \`v${res.fromVersion}\` -> \`v${res.toVersion}\``,
      `- Commit : \`${res.fromCommit}\` -> \`${res.toCommit}\``,
      `- Mode : \`${res.mode}\``,
      `- Diperbarui : \`${res.updatedFiles.length}\` berkas`,
      `- Digabung 3-arah : \`${res.mergedFiles.length}\` berkas`,
      `- Ditambahkan : \`${res.addedFiles.length}\` berkas`,
      `- Dihapus : \`${res.removedFiles.length}\` berkas`,
      `- Recode Dilindungi : \`${res.skippedRecoded.length}\` berkas`,
      `- Backup ID : \`${res.backupId}\``
    ]

    if (res.configAddedKeys.length > 0) {
      lines.push(`- Key Config Baru : \`${res.configAddedKeys.join(', ')}\``)
    }
    if (res.changedDeps.length > 0) {
      lines.push(`- Paket Diperbarui : \`${res.changedDeps.length}\` dependensi`)
    }
    if (res.skippedRecoded.length > 0) {
      lines.push(
        ``,
        `*Berkas Recode Dilindungi (Tidak Ditimpa):*`,
        formatFilePreview(res.skippedRecoded, 8)
      )
      if (res.pendingDirRel) {
        lines.push(`- Salinan versi baru disimpan di \`${res.pendingDirRel}\` untuk tinjauan manual.`)
      }
    }

    lines.push(
      ``,
      res.needsRestart
        ? `Pembaruan menyentuh mesin inti. Bot akan restart otomatis dalam \`2\` detik. Gunakan \`${usedPrefix}${command} rollback\` bila perlu mengembalikan keadaan sebelumnya.`
        : `Pembaruan selesai diterapkan tanpa perlu restart penuh. Gunakan \`${usedPrefix}${command} rollback\` bila perlu mengembalikan keadaan sebelumnya.`
    )

    await m.reply(lines.join('\n'))
    if (res.needsRestart) {
      scheduleGracefulRestart(1800)
    }
    return
  }

  // Subcommand: set default recode-protection update mode in config.json.
  if (sub === 'mode') {
    const nextMode = (args[1] || '').toLowerCase()
    if (!nextMode) {
      return await m.reply(
        `*Mode Pembaruan Base*\n\n` +
        `- Mode Aktif : \`${cfg.mode}\`\n` +
        `- Perilaku : ${formatModeDescription(cfg.mode)}\n\n` +
        `*Opsi Mode:*\n` +
        `- \`safe\` : lewati semua berkas hasil recode\n` +
        `- \`merge\` : gabung 3-arah otomatis untuk perubahan non-bentrok\n` +
        `- \`core\` : perbarui file inti saja, abaikan \`plugins/\`\n\n` +
        `*Format:*\n` +
        `\`${usedPrefix}${command} mode <safe|merge|core>\``
      )
    }
    if (!VALID_MODES.includes(nextMode)) {
      return await m.reply(
        `*Mode Tidak Valid*\n\n` +
        `Mode \`${nextMode}\` tidak dikenali. Pilihan yang tersedia: \`safe\`, \`merge\`, \`core\`.\n\n` +
        `*Contoh:*\n` +
        `\`${usedPrefix}${command} mode merge\``
      )
    }

    saveUpdateConfigPatch({ mode: nextMode })
    return await m.reply(
      `*Mode Pembaruan Diperbarui*\n\n` +
      `- Mode Baru : \`${nextMode}\`\n` +
      `- Perilaku : ${formatModeDescription(nextMode)}`
    )
  }

  // Subcommand: toggle automatic update application upon detection.
  if (sub === 'auto' || sub === 'autoapply') {
    const toggle = (args[1] || '').toLowerCase()
    if (!toggle) {
      return await m.reply(
        `*Pengaturan Auto-Apply*\n\n` +
        `- Status Cek Versi : \`${cfg.enabled ? 'Aktif' : 'Nonaktif'}\`\n` +
        `- Auto-Apply : \`${cfg.autoApply ? 'Aktif' : 'Nonaktif'}\`\n` +
        `- Mode : \`${cfg.mode}\`\n` +
        `- Interval Cek : \`${cfg.checkIntervalHours}\` jam\n\n` +
        `*Format:*\n` +
        `\`${usedPrefix}${command} auto <on|off>\``
      )
    }
    if (!['on', 'off'].includes(toggle)) {
      return await m.reply(
        `*Opsi Tidak Valid*\n\n` +
        `Nilai \`${toggle}\` tidak dikenali. Gunakan \`on\` atau \`off\`.\n\n` +
        `*Contoh:*\n` +
        `\`${usedPrefix}${command} auto on\``
      )
    }

    const enabled = toggle === 'on'
    saveUpdateConfigPatch({ autoApply: enabled })
    return await m.reply(
      `*Auto-Apply ${enabled ? 'Diaktifkan' : 'Dinonaktifkan'}*\n\n` +
      `- Auto-Apply : \`${enabled ? 'Aktif' : 'Nonaktif'}\`\n` +
      `- Mode Proteksi : \`${cfg.mode}\`\n` +
      `- Keterangan : ${enabled ? 'Pembaruan baru akan diterapkan otomatis sesuai mode proteksi recode.' : 'Bot hanya mengirim notifikasi versi baru tanpa mengubah berkas otomatis.'}`
    )
  }

  // Subcommand: manage locked file paths excluded from updater writes.
  if (sub === 'ignore' || sub === 'lock') {
    const action = (args[1] || 'list').toLowerCase()
    const currentList = Array.isArray(cfg.ignoreFiles) ? [...cfg.ignoreFiles] : []

    if (action === 'list') {
      const listText = currentList.length > 0
        ? currentList.map((p) => `- \`${p}\``).join('\n')
        : `- Belum ada berkas terkunci`
      return await m.reply(
        `*Daftar Berkas Terkunci (Ignore)*\n\n` +
        `${listText}\n\n` +
        `*Format:*\n` +
        `- Tambah : \`${usedPrefix}${command} ignore add <path>\`\n` +
        `- Hapus : \`${usedPrefix}${command} ignore del <path>\`\n\n` +
        `*Contoh:*\n` +
        `\`${usedPrefix}${command} ignore add plugins/general/menu.js\``
      )
    }

    if (action !== 'add' && action !== 'del' && action !== 'remove') {
      return await m.reply(
        `*Subperintah Tidak Valid*\n\n` +
        `Aksi \`${action}\` tidak dikenali. Gunakan \`list\`, \`add\`, atau \`del\`.\n\n` +
        `*Contoh:*\n` +
        `\`${usedPrefix}${command} ignore add plugins/general/menu.js\``
      )
    }

    const rawTarget = args.slice(2).join(' ').trim()
    const targetPath = normalizeRelPath(rawTarget)
    if (!targetPath) {
      return await m.reply(
        `*Path Berkas Diperlukan*\n\n` +
        `Masukkan path relatif berkas atau folder yang ingin dikunci.\n\n` +
        `*Format:*\n` +
        `\`${usedPrefix}${command} ignore ${action} <path>\`\n\n` +
        `*Contoh:*\n` +
        `\`${usedPrefix}${command} ignore ${action} plugins/general/menu.js\``
      )
    }

    if (action === 'add') {
      if (currentList.includes(targetPath)) {
        return await m.reply(
          `*Sudah Terdaftar*\n\n` +
          `Path \`${targetPath}\` sudah ada di daftar kunci pembaruan.`
        )
      }
      currentList.push(targetPath)
      saveUpdateConfigPatch({ ignoreFiles: currentList })
      return await m.reply(
        `*Berkas Dikunci*\n\n` +
        `- Path : \`${targetPath}\`\n` +
        `- Total Terkunci : \`${currentList.length}\`\n\n` +
        `Updater tidak akan menimpa berkas ini saat pembaruan berjalan.`
      )
    }

    if (targetPath === 'config.json') {
      return await m.reply(
        `*Berkas Dilindungi Sistem*\n\n` +
        `\`config.json\` selalu dilindungi dan hanya digabung secara aman (smart-merge).`
      )
    }
    const idx = currentList.indexOf(targetPath)
    if (idx === -1) {
      return await m.reply(
        `*Path Tidak Ditemukan*\n\n` +
        `Path \`${targetPath}\` tidak ada dalam daftar kunci pembaruan.`
      )
    }
    currentList.splice(idx, 1)
    saveUpdateConfigPatch({ ignoreFiles: currentList })
    return await m.reply(
      `*Kunci Berkas Dihapus*\n\n` +
      `- Path : \`${targetPath}\`\n` +
      `- Sisa Terkunci : \`${currentList.length}\``
    )
  }

  // Subcommand: list available update rollback backup snapshots.
  if (sub === 'backups' || sub === 'backup') {
    const backups = listBackups()
    if (backups.length === 0) {
      return await m.reply(
        `*Riwayat Backup Kosong*\n\n` +
        `Belum ada snapshot backup pembaruan yang tersimpan.`
      )
    }

    const items = backups.map((b, i) => {
      const dateStr = b.createdAt ? new Date(b.createdAt).toLocaleString('id-ID') : '-'
      const touched = (b.modifiedFiles?.length || 0) + (b.createdFiles?.length || 0) + (b.removedFiles?.length || 0)
      return (
        `${i + 1}. \`${b.id}\`\n` +
        `   - Transisi : \`v${b.fromVersion || '?'}\` -> \`v${b.toVersion || '?'}\` (\`${b.mode || 'safe'}\`)\n` +
        `   - Berkas : \`${touched}\` berkas | Waktu : \`${dateStr}\``
      )
    })

    return await m.reply(
      `*Daftar Snapshot Backup*\n\n` +
      `${items.join('\n')}\n\n` +
      `*Rollback:*\n` +
      `\`${usedPrefix}${command} rollback\` (terbaru) atau \`${usedPrefix}${command} rollback <id>\``
    )
  }

  // Subcommand: restore files from a stored backup snapshot.
  if (sub === 'rollback' || sub === 'restore') {
    const targetId = (args[1] || '').trim() || null
    const res = await rollbackUpdate(targetId)

    await m.reply(
      `*Rollback Berhasil*\n\n` +
      `- Backup ID : \`${res.backupId}\`\n` +
      `- Versi Dipulihkan : \`v${res.restoredVersion}\`\n` +
      `- Berkas Dikembalikan : \`${res.modifiedCount + res.removedRestoredCount}\` berkas\n` +
      `- Berkas Baru Dihapus : \`${res.createdDeletedCount}\` berkas\n\n` +
      (res.needsRestart
        ? `Bot akan restart otomatis dalam \`2\` detik untuk memuat ulang berkas inti.`
        : `Seluruh berkas telah dipulihkan tanpa perlu restart penuh.`)
    )

    if (res.needsRestart) {
      scheduleGracefulRestart(1800)
    }
    return
  }

  // 1. Guard: display full subcommand guide on unrecognized actions.
  return await m.reply(
    `*Subperintah Tidak Valid*\n\n` +
    `Subperintah \`${sub}\` tidak dikenali.\n\n` +
    `*Daftar Subperintah:*\n` +
    `- \`${usedPrefix}${command} check [safe|merge|core]\` : cek versi dan berkas recode\n` +
    `- \`${usedPrefix}${command} apply [safe|merge|core]\` : terapkan pembaruan aman\n` +
    `- \`${usedPrefix}${command} mode <safe|merge|core>\` : atur strategi proteksi recode\n` +
    `- \`${usedPrefix}${command} auto <on|off>\` : atur auto-apply otomatis\n` +
    `- \`${usedPrefix}${command} ignore <list|add|del> [path]\` : kunci berkas kustom\n` +
    `- \`${usedPrefix}${command} backups\` : lihat snapshot backup\n` +
    `- \`${usedPrefix}${command} rollback [id]\` : kembalikan versi sebelum update`
  )
}

handler.help = [
  'update check',
  'update apply [safe|merge|core]',
  'update mode <safe|merge|core>',
  'update auto <on|off>',
  'update ignore <list|add|del> [path]',
  'update backups',
  'update rollback [id]'
]
handler.tags = ['owner']
handler.command = ['update', 'cekversi', 'version', 'autoupdate']
handler.owner = true

export default handler
