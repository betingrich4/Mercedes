import { jidNormalizedUser } from '@rexxhayanasi/elaina-baileys'
import logger from './utils/logger.js'
import store from './utils/store.js'
import { executePlugin } from './utils/errorHandler.js'
import { smsg, getConfig, downloadMedia, cacheViewOnce } from './utils/myfunction.js'

const VIEWONCE_MEDIA_TYPES = ['imageMessage', 'videoMessage', 'audioMessage']
const BOT_START_TIME = Date.now()

// ─── CACHE VIEW-ONCE MEDIA ON ARRIVAL ─────────────────────────────────────────
// WhatsApp revokes access to view-once media once opened by recipients,
// so we download and cache its buffer in memory immediately on message ingress.
async function cacheIncomingViewOnce(m) {
  const type = m.type
  if (!VIEWONCE_MEDIA_TYPES.includes(type)) return

  try {
    const mediaType = type.replace('Message', '')
    const buffer = await downloadMedia(m.msg, mediaType)

    cacheViewOnce(m.key.id, {
      buffer,
      mediaType,
      mimetype: m.msg?.[type]?.mimetype,
      caption: m.msg?.[type]?.caption || '',
      sender: m.sender,
      chat: m.chat
    })
  } catch (err) {
    logger.error('ViewOnce Cache Failure', err)
  }
}

const groupCache = new Map()

export async function handleMessages(sock, rawM, plugins) {
  if (!rawM.message && !rawM.key?.isViewOnce) return

  const chat = rawM.key.remoteJid || ''
  if (chat === 'status@broadcast') return

  // ─── MESSAGE DEDUPLICATION & TIMESTAMP AGE GUARD ───────────────────────────
  const msgId = rawM.key?.id
  if (msgId && store.isMessageProcessed(chat, msgId)) return
  if (msgId) store.markMessageProcessed(chat, msgId)

  const m = smsg(sock, rawM)
  const config = getConfig()

  // ─── VIEW-ONCE CACHING (BEFORE AGE GUARD) ──────────────────────────────────
  // Must run before the offline-sync timestamp guard below, otherwise view-once
  // media delivered while the server was down is discarded and never cached.
  if (m.isViewOnce && !m.isFromMe) {
    await cacheIncomingViewOnce(m)
  }

  const msgTimestamp = Number(rawM.messageTimestamp || 0) * 1000
  if (msgTimestamp > 0) {
    const now = Date.now()
    // Ignore messages sent prior to bot startup (offline history synchronization)
    if (msgTimestamp < BOT_START_TIME - 15000) return
    // Ignore buffered messages delayed for more than 60 seconds
    if (now - msgTimestamp > 60000) return
  }

  let groupMetadata = null
  let isAdmin = false
  let isBotAdmin = false

  if (m.isGroup) {
    const cached = groupCache.get(chat)
    if (cached && Date.now() - cached.timestamp < 300000) {
      groupMetadata = cached.data
    } else {
      try {
        groupMetadata = await sock.groupMetadata(chat)
        groupCache.set(chat, { data: groupMetadata, timestamp: Date.now() })
      } catch {
        groupMetadata = null
      }
    }

    if (groupMetadata) {
      const participants = groupMetadata.participants || []
      const groupAdmins = participants
        .filter((p) => p.admin === 'admin' || p.admin === 'superadmin')
        .map((p) => jidNormalizedUser(p.id))

      const normalizedSender = jidNormalizedUser(m.sender)
      isAdmin = groupAdmins.includes(normalizedSender)
      isBotAdmin = groupAdmins.includes(m.botJid)
    }
  }

  m.isAdmin = isAdmin
  m.isBotAdmin = isBotAdmin
  m.groupMetadata = groupMetadata

  logger.message(rawM, sock, groupMetadata)

  const activePrefixes = config.prefix?.multi
    ? (Array.isArray(config.prefix?.list) && config.prefix.list.length > 0 ? config.prefix.list : ['!'])
    : [config.prefix?.single || '!']

  const trimmedBody = (m.body || '').trim()
  const matchedPrefix = activePrefixes.find((p) => trimmedBody.startsWith(p))
  if (!matchedPrefix) return

  const args = trimmedBody.slice(matchedPrefix.length).trim().split(/ +/)
  const command = args.shift().toLowerCase()
  const text = args.join(' ')

  let matchedPlugin = null
  for (const module of plugins.values()) {
    const fn = module.default || module
    const cmd = fn.command || module.command
    if (!cmd) continue

    let isMatch = false
    if (Array.isArray(cmd)) {
      isMatch = cmd.some((c) => (c instanceof RegExp ? c.test(command) : c?.toLowerCase() === command))
    } else if (typeof cmd === 'string') {
      isMatch = cmd.toLowerCase() === command
    } else if (cmd instanceof RegExp) {
      isMatch = cmd.test(command)
    }

    if (isMatch) {
      matchedPlugin = fn
      break
    }
  }

  if (!matchedPlugin) return

  m.isCommand = true
  m.commandName = command
  m.usedPrefix = matchedPrefix

  // ─── BLACKLIST CHECK (USER & CHAT) ──────────────────────────────────────────
  if (!m.isOwner) {
    const isChatBlacklisted = store.getBlacklist(m.chat)
    const isUserBlacklisted = store.getBlacklist(m.sender)
    if (isChatBlacklisted || isUserBlacklisted) {
      return
    }
  }

  // ─── USER REGISTRATION & DAILY WARNING RATE LIMIT ───────────────────────────
  const isRegisterCommand = ['register', 'reg'].includes(command) || matchedPlugin.unregistered === true
  if (!m.isOwner && !isRegisterCommand) {
    const registeredUser = store.getUser(m.sender)
    if (!registeredUser || !registeredUser.registeredAt) {
      const lastWarned = store.getUserWarnedTime(m.sender)
      const now = Date.now()
      const ONE_DAY = 24 * 60 * 60 * 1000

      if (lastWarned && now - Number(lastWarned) < ONE_DAY) {
        // Ignores user silently for 24 hours if already warned today
        return
      }

      // Record warning timestamp for today
      store.setUserWarnedTime(m.sender, now)

      const warningText =
        `*Registration Required*\n\n` +
        `You are not registered in habNoir system.\n` +
        `Please register in private chat to access bot commands.\n\n` +
        `Example in Private Chat:\n` +
        `${matchedPrefix}register name.age`

      if (m.isGroup) {
        await sock.sendMessage(m.sender, { text: warningText }).catch(() => {})
        return await m.reply(warningText)
      }

      return await m.reply(warningText)
    }
  }

  logger.command(m, {
    command,
    usedPrefix: matchedPrefix,
    args,
    groupMetadata
  })

  const permMsgs = config.messages?.permission || {}

  if (matchedPlugin.owner && !m.isOwner) {
    return await m.reply(permMsgs.owner || '[!] Access Denied: This command is reserved for the bot owner.')
  }
  if (matchedPlugin.group && !m.isGroup) {
    return await m.reply(permMsgs.group || '[!] Invalid Context: This command can only be used inside a group.')
  }
  if (matchedPlugin.private && !m.isPrivate) {
    return await m.reply(permMsgs.private || '[!] Invalid Context: This command can only be used in private chat.')
  }
  if (matchedPlugin.admin && !m.isAdmin) {
    return await m.reply(permMsgs.admin || '[!] Permission Required: You must be an administrator in this group.')
  }
  if (matchedPlugin.botAdmin && !m.isBotAdmin) {
    return await m.reply(permMsgs.botAdmin || '[!] Bot Permission Required: habNoir must be promoted to admin.')
  }

  await executePlugin(matchedPlugin, m, {
    conn: sock,
    sock,
    args,
    text,
    command,
    usedPrefix: matchedPrefix,
    plugins
  })
}

export default {
  handleMessages
}