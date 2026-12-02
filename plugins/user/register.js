import store from '../../utils/store.js'
import { getConfig } from '../../utils/myfunction.js'

const handler = async (m, { text, usedPrefix, command }) => {
  const config = getConfig()
  const botName = config.botName || 'Marimo'

  // 1. GUARD — cek apakah pengguna sudah terdaftar sebelumnya.
  const registeredUser = store.getUser(m.sender)
  if (registeredUser && registeredUser.registeredAt) {
    return await m.reply(
      config.messages?.permission?.registered ||
      `*Sudah Terdaftar*\n\nAkun kamu sudah terdaftar di sistem ${botName}.`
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
      `\`${usedPrefix}${command} Budi.20\``
    )
  }

  // 2. VALIDATE — pisahkan nama & umur lalu validasi tiap field secara terpisah.
  const rawParts = cleanText.includes('.')
    ? cleanText.split('.').map((p) => p.trim())
    : cleanText.split(/\s+/)

  if (rawParts.length < 2 || rawParts.length > 2) {
    return await m.reply(
      `*Format Registrasi Tidak Valid*\n\n` +
      `Pisahkan nama dan umur menggunakan titik \`.\` atau satu spasi.\n\n` +
      `*Format:*\n` +
      `\`${usedPrefix}${command} nama.umur\`\n\n` +
      `*Contoh:*\n` +
      `\`${usedPrefix}${command} Budi.20\``
    )
  }

  const [name, ageRaw] = rawParts

  if (name.length < 2 || name.length > 32) {
    return await m.reply(
      `*Nama Tidak Valid*\n\n` +
      `Panjang nama harus antara \`2\` hingga \`32\` karakter.\n` +
      `- Input kamu : \`${name.length}\` karakter`
    )
  }

  if (!/^\d+$/.test(ageRaw)) {
    return await m.reply(
      `*Umur Tidak Valid*\n\n` +
      `Umur harus berupa angka bulat antara \`5\` hingga \`100\`.\n\n` +
      `*Contoh:*\n` +
      `\`${usedPrefix}${command} ${name}.20\``
    )
  }

  const age = parseInt(ageRaw, 10)
  if (age < 5 || age > 100) {
    return await m.reply(
      `*Umur Di Luar Batas*\n\n` +
      `Umur yang diperbolehkan adalah \`5\` hingga \`100\` tahun.\n` +
      `- Input kamu : \`${age}\` tahun`
    )
  }

  // 3. WORK — simpan profil pengguna ke database SQLite.
  store.registerUser(m.sender, name, age)

  // 4. DELIVER — kirim konfirmasi registrasi berhasil.
  return await m.reply(
    `*Registrasi Berhasil*\n\n` +
    `Akun kamu telah aktif di sistem ${botName}.\n\n` +
    `*Detail Akun:*\n` +
    `- Nama : \`${name}\`\n` +
    `- Umur : \`${age} tahun\`\n` +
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
