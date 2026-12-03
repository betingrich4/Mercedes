import store from '../../utils/store.js'
import { getConfig } from '../../utils/myfunction.js'
import { resolveIdentity, validateRegistrationInput } from '../../utils/accessManager.js'

const handler = async (m, { conn, text, usedPrefix, command }) => {
  const config = getConfig()
  const botName = config.botName || 'Marimo'
  const identity = await resolveIdentity(conn, m.sender, m.senderAlt)

  // 1. GUARD — cek registrasi lintas alias PN & LID.
  const registeredUser = store.getUser(identity.primaryJid, identity.altJid)
  if (registeredUser && registeredUser.registeredAt) {
    return await m.reply(
      config.messages?.permission?.registered ||
      `*Sudah Terdaftar*\n\n` +
      `Akun kamu sudah terdaftar di sistem ${botName}.\n\n` +
      `*Detail Akun:*\n` +
      `- Nama : \`${registeredUser.name}\`\n` +
      `- Umur : \`${registeredUser.age} tahun\`\n` +
      `- ID : \`${identity.primaryJid}\``
    )
  }

  const cleanText = (text || '').trim()

  // Tampilkan panduan bila argumen kosong.
  if (!cleanText) {
    return await m.reply(
      `*Registrasi Pengguna*\n\n` +
      `Daftarkan akun kamu agar dapat mengakses seluruh perintah ${botName}.\n\n` +
      `*Format:*\n` +
      `\`${usedPrefix}${command} nama.umur\`\n\n` +
      `*Ketentuan:*\n` +
      `- Panjang nama : \`2\`–\`32\` karakter\n` +
      `- Rentang umur : \`5\`–\`100\` tahun\n\n` +
      `*Contoh:*\n` +
      `- \`${usedPrefix}${command} Budi.20\`\n` +
      `- \`${usedPrefix}${command} Budi Santoso.20\``
    )
  }

  // 2. VALIDATE — gunakan validator terintegrasi yang sama dengan manajemen user.
  const validation = validateRegistrationInput(cleanText)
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
        `Umur harus berupa angka bulat antara \`5\` hingga \`100\`.\n\n` +
        `*Contoh:*\n` +
        `\`${usedPrefix}${command} ${validation.name}.20\``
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
      `*Format Registrasi Tidak Valid*\n\n` +
      `Pisahkan nama dan umur menggunakan titik \`.\` atau satu spasi.\n\n` +
      `*Format:*\n` +
      `\`${usedPrefix}${command} nama.umur\`\n\n` +
      `*Contoh:*\n` +
      `- \`${usedPrefix}${command} Budi.20\`\n` +
      `- \`${usedPrefix}${command} Budi Santoso.20\``
    )
  }

  const { name, age } = validation

  // 3. WORK — simpan profil pengguna ke database SQLite lengkap dengan PN & LID.
  store.registerUser(identity.primaryJid, name, age, {
    pn: identity.pnJid,
    lid: identity.lidJid,
    altJid: identity.altJid
  })

  // 4. DELIVER — kirim konfirmasi registrasi berhasil.
  return await m.reply(
    `*Registrasi Berhasil*\n\n` +
    `Akun kamu telah aktif di sistem ${botName}.\n\n` +
    `*Detail Akun:*\n` +
    `- Nama : \`${name}\`\n` +
    `- Umur : \`${age} tahun\`\n` +
    `- ID : \`${identity.primaryJid}\`\n` +
    `- Status : \`Terdaftar\`\n\n` +
    `Gunakan \`${usedPrefix}menu\` untuk melihat daftar perintah yang tersedia.`
  )
}

handler.help = ['register <nama>.<umur>']
handler.tags = ['user']
handler.command = ['register', 'reg']
handler.private = true
handler.unregistered = true

export default handler
