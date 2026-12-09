/**
 * @file plugins/general/menu.js
 * Displays bot profile, system info, and category command menus with cached CDN media.
 */

import fs from 'node:fs'
import path from 'node:path'
import {
  prepareWAMessageMedia,
  generateWAMessageFromContent
} from '@rexxhayanasi/elaina-baileys'
import {
  getSystemInfo,
  getTimeInfo,
  getConfig,
  getAudioDuration
} from '../../utils/myfunction.js'

// Cache media buffers and pre-uploaded CDN tokens in RAM for instant menu responses.
let cachedVideoBuffer = null
let cachedAudioBuffer = null
let cachedAudioDuration = 0
let preUploadedVideo = null
let preUploadedAudio = null

const box = (title, rows) => {
  let text = `╭──⇒ *${title}*\n│\n`
  for (const row of rows) {
    text += `│ ⇒ ${row}\n`
  }
  text += `╰────────────⇒`
  return text
}

const handler = async (m, { conn, args, command, usedPrefix, plugins }) => {
  const config = getConfig()
  const sys = getSystemInfo()
  const time = getTimeInfo()

  const pluginsRoot = './plugins'
  let categories = []

  if (fs.existsSync(pluginsRoot)) {
    categories = fs
      .readdirSync(pluginsRoot, { withFileTypes: true })
      .filter((dirent) => dirent.isDirectory())
      .map((dirent) => dirent.name.toLowerCase())
      .sort()
  }

  const categoryMap = new Map()
  for (const cat of categories) {
    categoryMap.set(cat, [])
  }

  for (const [pluginPath, module] of plugins.entries()) {
    const fn = module.default || module
    const rawCmd = fn.command || module.command
    if (!rawCmd) continue

    const relativePath = path.relative(pluginsRoot, pluginPath)
    const folderCategory = relativePath.split(path.sep)[0]?.toLowerCase()

    if (folderCategory && categoryMap.has(folderCategory)) {
      const cmdList = Array.isArray(rawCmd) ? rawCmd : [rawCmd]
      const stringCmds = cmdList.filter((c) => typeof c === 'string')
      categoryMap.get(folderCategory).push(...stringCmds)
    }
  }

  const requestedCategory = (args[0] || '').trim().toLowerCase()

  // 2. Validate: reject unregistered menu category names clearly.
  if (requestedCategory && !categoryMap.has(requestedCategory)) {
    const validList = categories.map((cat) => `- \`${cat}\``).join('\n')
    return await m.reply(
      `*Kategori Tidak Ditemukan*\n\n` +
      `Kategori \`${requestedCategory}\` tidak tersedia di menu.\n\n` +
      `*Kategori Tersedia:*\n` +
      `${validList}\n\n` +
      `*Contoh:*\n` +
      `\`${usedPrefix}${command} ${categories[0] || 'tools'}\``
    )
  }

  // 4. Deliver (category view): send command list for the requested category.
  if (requestedCategory) {
    const cmds = [...new Set(categoryMap.get(requestedCategory))].sort()
    const catTitle = requestedCategory.charAt(0).toUpperCase() + requestedCategory.slice(1)

    const rows = cmds.length === 0
      ? ['Belum ada perintah pada kategori ini.']
      : cmds.map((cmd) => `\`${usedPrefix}${cmd}\``)

    return await m.reply(box(`Menu ${catTitle}`, rows))
  }

  // 4. Deliver (main view): send bot profile, system specs, and category list.
  const prefixMode = config.prefix?.multi
    ? `Multi (\`${config.prefix.list.join('`, `')}\`)`
    : `Tunggal (\`${config.prefix?.single || '!'}\`)`

  const botBox = box(config.botName, [
    `Nama Bot : \`${config.botName}\``,
    `Versi : \`v${config.botVersion}\``,
    `Prefix : ${prefixMode}`,
    `Aktif : \`${sys.uptime}\``,
    `Waktu : \`${time.timeString}\``,
    `Tanggal : \`${time.dayName}, ${time.dateString}\``
  ])

  const systemBox = box('Info Sistem', [
    `Baileys : \`${sys.baileysName}\` (\`v${sys.baileyVersion}\`)`,
    `Platform : \`${sys.type} (${sys.arch})\``,
    `CPU : ${sys.cpuModel} (\`${sys.cpuCores} Core\`)`,
    `Memori : \`${sys.usedRam} / ${sys.totalRam}\``,
    `Node.js : \`${sys.nodeVersion}\``
  ])

  const menuBox = box(
    'Kategori Menu',
    categories.map((cat) => `\`${usedPrefix}${command} ${cat}\``)
  )

  const caption = `${botBox}\n\n${systemBox}\n\n${menuBox}`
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

  if (!cachedAudioBuffer) {
    const targetAudio = [
      path.join(mediaDir, 'menu_voice.ogg'),
      path.join(mediaDir, 'menu.opus')
    ].find((p) => fs.existsSync(p))

    if (targetAudio) {
      cachedAudioBuffer = fs.readFileSync(targetAudio)
      cachedAudioDuration = await getAudioDuration(targetAudio)
    }
  }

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

    await conn.relayMessage(m.chat, videoMsg.message, { messageId: videoMsg.key.id })
  } else {
    await m.reply(caption)
  }

  if (cachedAudioBuffer) {
    if (!preUploadedAudio) {
      const media = await prepareWAMessageMedia(
        {
          audio: cachedAudioBuffer,
          mimetype: 'audio/ogg; codecs=opus',
          ptt: true
        },
        { upload: conn.waUploadToServer }
      )
      preUploadedAudio = media.audioMessage
    }

    const audioMsg = generateWAMessageFromContent(
      m.chat,
      {
        audioMessage: {
          ...preUploadedAudio,
          ptt: true,
          seconds: cachedAudioDuration || preUploadedAudio.seconds || 0
        }
      },
      { userJid: conn.user.id }
    )

    await conn.relayMessage(m.chat, audioMsg.message, { messageId: audioMsg.key.id })
  }
}

handler.help = ['menu [kategori]', 'help [kategori]']
handler.tags = ['general']
handler.command = ['menu', 'help']

export default handler
