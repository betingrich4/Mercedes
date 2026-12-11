/**
 * @file handler.js
 * High-speed message dispatcher with O(1) command lookup, deduplication, and access checks.
 */

import { jidNormalizedUser } from '@rexxhayanasi/elaina-baileys'
import logger from './utils/logger.js'
import store from './utils/store.js'
import { executePlugin } from './utils/errorHandler.js'
import {
  smsg,
  getConfig,
  cacheViewOnceMessage,
  isUnavailableViewOnceStub,
  recordUnavailableViewOnce
} from './utils/myfunction.js'
import { evaluateIncomingAccess } from './utils/accessManager.js'

const BOT_START_TIME = Date.now()
let LAST_CONNECTED_AT = BOT_START_TIME
const STALE_MESSAGE_MAX_AGE_MS = 45 * 1000
const CLOCK_SKEW_TOLERANCE_MS = 10 * 1000
const GROUP_CACHE_TTL_MS = 5 * 60 * 1000

/**
 * Records the latest socket connection timestamp for stale message filtering.
 */
export function markSocketConnected() {
  LAST_CONNECTED_AT = Date.now()
}

let indexedPluginsRef = null
let indexedPluginsSize = -1
let commandIndexDirty = true
let stringCommandMap = new Map()
let regexCommandList = []

/**
 * Marks the O(1) command index dirty so it rebuilds on the next dispatch.
 */
export function invalidateCommandIndex() {
  commandIndexDirty = true
}

function buildCommandIndex(plugins) {
  const nextStringMap = new Map()
  const nextRegexList = []

  for (const module of plugins.values()) {
    const fn = module.default || module
    const cmd = fn.command || module.command
    if (!cmd) continue

    const entries = Array.isArray(cmd) ? cmd : [cmd]
    for (const entry of entries) {
      if (typeof entry === 'string') {
        const key = entry.toLowerCase()
        if (!nextStringMap.has(key)) nextStringMap.set(key, fn)
      } else if (entry instanceof RegExp) {
        nextRegexList.push({ pattern: entry, fn })
      }
    }
  }

  stringCommandMap = nextStringMap
  regexCommandList = nextRegexList
  indexedPluginsRef = plugins
  indexedPluginsSize = plugins.size
  commandIndexDirty = false
}

function resolveCommandPlugin(plugins, command) {
  if (commandIndexDirty || indexedPluginsRef !== plugins || indexedPluginsSize !== plugins.size) {
    buildCommandIndex(plugins)
  }

  const direct = stringCommandMap.get(command)
  if (direct) return direct

  for (let i = 0; i < regexCommandList.length; i++) {
    if (regexCommandList[i].pattern.test(command)) {
      return regexCommandList[i].fn
    }
  }
  return null
}

/**
 * Extracts a millisecond timestamp from numbers, bigints, strings, or protobuf Long objects.
 */
function extractTimestampMs(rawTs) {
  if (rawTs == null) return 0
  let sec = 0
  if (typeof rawTs === 'number') {
    sec = rawTs
  } else if (typeof rawTs === 'bigint') {
    sec = Number(rawTs)
  } else if (typeof rawTs === 'string') {
    sec = Number(rawTs)
  } else if (typeof rawTs === 'object') {
    if (typeof rawTs.toNumber === 'function') {
      sec = rawTs.toNumber()
    } else if (typeof rawTs.low === 'number') {
      sec = rawTs.low >>> 0
    }
  }
  if (!Number.isFinite(sec) || sec <= 0) return 0
  return sec > 1e12 ? sec : sec * 1000
}

/**
 * Pre-caches incoming View-Once messages asynchronously without blocking dispatch.
 */
async function cacheIncomingViewOnce(sock, rawM, m) {
  try {
    await cacheViewOnceMessage(sock, {
      ...rawM,
      sender: m.sender,
      chat: m.chat
    })
  } catch (err) {
    logger.error('ViewOnce Cache Failure', err)
  }
}

const MAX_GROUP_CACHE = 300
const GROUP_SUBJECT_WARM_COOLDOWN_MS = 5 * 60 * 1000
const groupCache = new Map()
const groupInFlight = new Map()
const groupSubjectWarmCooldown = new Map()

function setHandlerGroupCache(chat, data) {
  if (!chat || !data) return
  if (groupCache.has(chat)) groupCache.delete(chat)
  else if (groupCache.size >= MAX_GROUP_CACHE) {
    const oldest = groupCache.keys().next().value
    groupCache.delete(oldest)
  }
  groupCache.set(chat, { data, timestamp: Date.now() })
}

/**
 * Clears cached group metadata from both handler RAM cache and store RAM cache.
 */
export function invalidateGroupCache(chat) {
  if (!chat) {
    groupCache.clear()
    groupSubjectWarmCooldown.clear()
    store.invalidateGroupMetadata?.()
    return
  }
  groupCache.delete(chat)
  groupSubjectWarmCooldown.delete(chat)
  store.invalidateGroupMetadata?.(chat)
}

function getCachedGroupOnly(chat) {
  const cached = groupCache.get(chat)
  if (cached && Date.now() - cached.timestamp < GROUP_CACHE_TTL_MS) {
    return cached.data
  }
  const fromDb = store.getGroupMetadata(chat, { maxAgeMs: GROUP_CACHE_TTL_MS })
  if (fromDb) {
    setHandlerGroupCache(chat, fromDb)
    return fromDb
  }
  return null
}

/**
 * Resolves group metadata using TTL RAM cache and deduplicated in-flight network queries.
 */
async function resolveGroupMetadata(sock, chat) {
  const cached = groupCache.get(chat)
  if (cached && Date.now() - cached.timestamp < GROUP_CACHE_TTL_MS) {
    return cached.data
  }

  // Share a single pending IQ request when concurrent messages arrive for the same group.
  if (groupInFlight.has(chat)) {
    return await groupInFlight.get(chat)
  }

  const fetchPromise = (async () => {
    try {
      const data = await sock.groupMetadata(chat)
      if (data) {
        setHandlerGroupCache(chat, data)
        store.saveGroupMetadata(chat, data)
      }
      return data
    } catch {
      return store.getGroupMetadata(chat)
    } finally {
      groupInFlight.delete(chat)
    }
  })()

  groupInFlight.set(chat, fetchPromise)
  return await fetchPromise
}

/**
 * Resolves cached group subject for event logging without blocking on network metadata queries.
 */
function getGroupForLog(sock, chat) {
  const cached = getCachedGroupOnly(chat)
  if (cached) return cached

  const subject = store.getGroupSubject(chat)
  if (subject) return { id: chat, subject }

  if (sock?.user && !groupInFlight.has(chat)) {
    const now = Date.now()
    const lastAttempt = groupSubjectWarmCooldown.get(chat) || 0
    if (now - lastAttempt >= GROUP_SUBJECT_WARM_COOLDOWN_MS) {
      if (groupSubjectWarmCooldown.has(chat)) groupSubjectWarmCooldown.delete(chat)
      else if (groupSubjectWarmCooldown.size >= MAX_GROUP_CACHE) {
        groupSubjectWarmCooldown.delete(groupSubjectWarmCooldown.keys().next().value)
      }
      groupSubjectWarmCooldown.set(chat, now)
      resolveGroupMetadata(sock, chat).catch(() => {})
    }
  }
  return null
}

/**
 * Processes an incoming WhatsApp message, applying caching, access gates, and plugin execution.
 */
export async function handleMessages(sock, rawM, plugins) {
  if (!rawM.message && !rawM.key?.isViewOnce) return

  const chat = rawM.key.remoteJid || ''
  if (chat === 'status@broadcast') return

  const msgId = rawM.key?.id
  // Skip SQLite lookup first using RAM-only deduplication for high-frequency duplicate frames.
  if (msgId && store.isMessageProcessed(chat, msgId, false)) return

  const m = smsg(sock, rawM)
  const config = getConfig()

  // Cache View-Once payloads before age filtering without writing processed locks so captioned !rvo still runs.
  if (m.isViewOnce) {
    if (isUnavailableViewOnceStub(rawM)) {
      recordUnavailableViewOnce(rawM)
    } else if (rawM.message && Object.keys(rawM.message).length > 0) {
      void cacheIncomingViewOnce(sock, rawM, m)
    }
  }

  const msgTimestamp = extractTimestampMs(rawM.messageTimestamp)
  if (!msgTimestamp) return

  const now = Date.now()
  const readyCutoff = Math.max(BOT_START_TIME, LAST_CONNECTED_AT) - CLOCK_SKEW_TOLERANCE_MS
  if (msgTimestamp < readyCutoff) return
  if (now - msgTimestamp > STALE_MESSAGE_MAX_AGE_MS) return

  const activePrefixes = config.prefix?.multi
    ? (Array.isArray(config.prefix?.list) && config.prefix.list.length > 0 ? config.prefix.list : ['!'])
    : [config.prefix?.single || '!']

  const trimmedBody = (m.body || '').trim()
  let matchedPrefix = null
  if (trimmedBody.length > 0) {
    for (let i = 0; i < activePrefixes.length; i++) {
      if (trimmedBody.startsWith(activePrefixes[i])) {
        matchedPrefix = activePrefixes[i]
        break
      }
    }
  }

  // Exit early on non-command messages to avoid unnecessary SQLite writes and group metadata queries.
  if (!matchedPrefix) {
    if (msgId) store.markMessageProcessed(chat, msgId, false)
    const cachedGroup = m.isGroup ? getGroupForLog(sock, chat) : null
    logger.message(rawM, sock, cachedGroup)
    return
  }

  const parts = trimmedBody.slice(matchedPrefix.length).trim().split(/ +/)
  const command = (parts.shift() || '').toLowerCase()
  if (!command) return

  const matchedPlugin = resolveCommandPlugin(plugins, command)
  if (!matchedPlugin) {
    if (msgId) store.markMessageProcessed(chat, msgId, false)
    const cachedGroup = m.isGroup ? getGroupForLog(sock, chat) : null
    logger.message(rawM, sock, cachedGroup)
    return
  }

  // Persist deduplication to SQLite only for matched commands to minimize WAL disk I/O.
  if (msgId) {
    if (store.isMessageProcessed(chat, msgId, true)) return
    store.markMessageProcessed(chat, msgId, true)
  }

  const args = parts
  const text = args.join(' ')

  // Resolve group metadata lazily only for group chats and refresh when admin privileges are checked.
  let groupMetadata = null
  let isAdmin = false
  let isBotAdmin = false

  if (m.isGroup) {
    const needsFreshMeta = Boolean(matchedPlugin.admin || matchedPlugin.botAdmin)
    groupMetadata = needsFreshMeta
      ? await resolveGroupMetadata(sock, chat)
      : (getCachedGroupOnly(chat) || await resolveGroupMetadata(sock, chat))

    if (groupMetadata) {
      const participants = groupMetadata.participants || []
      const senderAliases = new Set(store.getAllAliases(m.sender, m.senderAlt))
      const botAliases = new Set(store.getAllAliases(m.botJid, m.botLid))
      for (let i = 0; i < participants.length; i++) {
        const p = participants[i]
        if (p.admin === 'admin' || p.admin === 'superadmin') {
          const normId = jidNormalizedUser(p.id)
          const altId = p.jid ? jidNormalizedUser(p.jid) : ''
          if (senderAliases.has(normId) || (altId && senderAliases.has(altId))) isAdmin = true
          if (botAliases.has(normId) || (altId && botAliases.has(altId))) isBotAdmin = true
        }
      }
    }
  }

  m.isAdmin = isAdmin
  m.isBotAdmin = isBotAdmin
  m.groupMetadata = groupMetadata
  m.isCommand = true
  m.commandName = command
  m.usedPrefix = matchedPrefix

  const access = await evaluateIncomingAccess(sock, m, command, matchedPlugin, groupMetadata)
  if (!access.allowed) {
    if (access.reason === 'unregistered_warn' && access.warningText) {
      if (m.isGroup) {
        await sock.sendMessage(m.sender, { text: access.warningText }).catch(() => {})
      }
      return await m.reply(access.warningText)
    }
    return
  }

  logger.command(m, {
    command,
    usedPrefix: matchedPrefix,
    args,
    groupMetadata
  })

  const permMsgs = config.messages?.permission || {}

  if (matchedPlugin.owner && !m.isOwner) {
    return await m.reply(
      permMsgs.owner ||
      `*Akses Ditolak*\n\nPerintah ini hanya dapat digunakan oleh pemilik bot.`
    )
  }
  if (matchedPlugin.group && !m.isGroup) {
    return await m.reply(
      permMsgs.group ||
      `*Konteks Tidak Sesuai*\n\nPerintah ini hanya dapat digunakan di dalam grup.`
    )
  }
  if (matchedPlugin.private && !m.isPrivate) {
    return await m.reply(
      permMsgs.private ||
      `*Konteks Tidak Sesuai*\n\nPerintah ini hanya dapat digunakan di chat pribadi.`
    )
  }
  if (matchedPlugin.admin && !m.isAdmin) {
    return await m.reply(
      permMsgs.admin ||
      `*Izin Diperlukan*\n\nPerintah ini hanya dapat digunakan oleh admin grup.`
    )
  }
  if (matchedPlugin.botAdmin && !m.isBotAdmin) {
    return await m.reply(
      permMsgs.botAdmin ||
      `*Izin Bot Diperlukan*\n\nJadikan bot sebagai admin grup terlebih dahulu untuk menjalankan perintah ini.`
    )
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
  handleMessages,
  markSocketConnected,
  invalidateCommandIndex
}
