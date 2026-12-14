/**
 * @file utils/store.js
 * Tuned SQLite WAL session, identity, group, chat, blacklist, view-once, and RAM cache store.
 */

import Database from 'better-sqlite3'
import fs from 'node:fs'
import path from 'node:path'
import {
  BufferJSON,
  useSqliteAuthState,
  jidNormalizedUser
} from '@rexxhayanasi/elaina-baileys'
import { canPersistAuthCreds, migrateLegacyAuthCreds } from './pairingGuard.js'

function serializeMessageJson(message) {
  return JSON.stringify(message, BufferJSON.replacer)
}

function reviveLegacyBuffers(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 12) return value
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return value
  if (value.type === 'Buffer') {
    if (typeof value.data === 'string') return Buffer.from(value.data, 'base64')
    if (Array.isArray(value.data)) return Buffer.from(value.data)
  }
  if (Array.isArray(value)) {
    return value.map((item) => reviveLegacyBuffers(item, depth + 1))
  }
  const keys = Object.keys(value)
  if (keys.length > 0 && keys.every((k) => /^\d+$/.test(k))) {
    return Buffer.from(keys.sort((a, b) => Number(a) - Number(b)).map((k) => Number(value[k])))
  }
  for (const key of keys) {
    value[key] = reviveLegacyBuffers(value[key], depth + 1)
  }
  return value
}

function deserializeMessageJson(raw) {
  if (!raw) return undefined
  const parsed = JSON.parse(raw, BufferJSON.reviver)
  return reviveLegacyBuffers(parsed)
}

const DB_DIR = process.env.MERCEDES_SESSION_DIR || './database/session'
try {
  if (!fs.existsSync(DB_DIR)) {
    fs.mkdirSync(DB_DIR, { recursive: true })
  }
} catch (err) {
  console.error(`[FATAL] Failed to create database directory at ${DB_DIR}:`, err.message)
  process.exit(1)
}

const DB_PATH = path.join(DB_DIR, 'session.db')

const db = new Database(DB_PATH)
db.pragma('journal_mode = WAL')
db.pragma('synchronous = NORMAL')
db.pragma('busy_timeout = 5000')
db.pragma('temp_store = MEMORY')
db.pragma('cache_size = -64000')
db.pragma('mmap_size = 268435456')

db.exec(`
  CREATE TABLE IF NOT EXISTS contacts (
    jid TEXT PRIMARY KEY,
    name TEXT,
    notify TEXT,
    phone TEXT,
    updatedAt INTEGER
  );

  CREATE TABLE IF NOT EXISTS lid_mappings (
    lid TEXT PRIMARY KEY,
    pn TEXT,
    updatedAt INTEGER
  );

  CREATE TABLE IF NOT EXISTS messages (
    id TEXT,
    remoteJid TEXT,
    participant TEXT,
    fromMe INTEGER,
    message TEXT,
    timestamp INTEGER,
    PRIMARY KEY (remoteJid, id)
  );

  CREATE TABLE IF NOT EXISTS groups (
    id TEXT PRIMARY KEY,
    subject TEXT,
    metadata TEXT,
    updatedAt INTEGER
  );

  CREATE TABLE IF NOT EXISTS users (
    jid TEXT PRIMARY KEY,
    name TEXT,
    age INTEGER,
    registeredAt INTEGER,
    warnedAt INTEGER
  );

  CREATE TABLE IF NOT EXISTS blacklist (
    targetJid TEXT PRIMARY KEY,
    type TEXT,
    reason TEXT,
    blacklistedAt INTEGER,
    expiresAt INTEGER
  );

  CREATE TABLE IF NOT EXISTS gempa_subscribers (
    chatJid TEXT PRIMARY KEY,
    enabled INTEGER,
    updatedAt INTEGER
  );

  CREATE TABLE IF NOT EXISTS gempa_state (
    key TEXT PRIMARY KEY,
    value TEXT,
    updatedAt INTEGER
  );

  CREATE TABLE IF NOT EXISTS viewonce (
    id TEXT PRIMARY KEY,
    chat TEXT,
    mediaType TEXT,
    mimetype TEXT,
    caption TEXT,
    sender TEXT,
    data BLOB,
    cachedAt INTEGER
  );

  CREATE TABLE IF NOT EXISTS processed_messages (
    remoteJid TEXT NOT NULL,
    id TEXT NOT NULL,
    processedAt INTEGER NOT NULL,
    PRIMARY KEY (remoteJid, id)
  );

  CREATE TABLE IF NOT EXISTS call_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    callId TEXT NOT NULL UNIQUE,
    callerJid TEXT,
    callerPn TEXT,
    callerName TEXT,
    isVideo INTEGER DEFAULT 0,
    isGroup INTEGER DEFAULT 0,
    status TEXT,
    reason TEXT,
    durationSec INTEGER DEFAULT 0,
    summary TEXT,
    rawJson TEXT,
    createdAt INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS chats (
    jid TEXT PRIMARY KEY,
    type TEXT NOT NULL DEFAULT 'private',
    name TEXT,
    muted INTEGER NOT NULL DEFAULT 0,
    mutedUntil INTEGER NOT NULL DEFAULT 0,
    muteReason TEXT,
    bypassRegister INTEGER NOT NULL DEFAULT 0,
    whitelisted INTEGER NOT NULL DEFAULT 0,
    commandCount INTEGER NOT NULL DEFAULT 0,
    lastActiveAt INTEGER,
    updatedAt INTEGER
  );

  CREATE INDEX IF NOT EXISTS idx_messages_id ON messages(id);
  CREATE INDEX IF NOT EXISTS idx_messages_timestamp ON messages(timestamp);
  CREATE INDEX IF NOT EXISTS idx_processed_at ON processed_messages(processedAt);
  CREATE INDEX IF NOT EXISTS idx_call_logs_created ON call_logs(createdAt);
  CREATE INDEX IF NOT EXISTS idx_chats_type ON chats(type);
  CREATE INDEX IF NOT EXISTS idx_chats_last_active ON chats(lastActiveAt);
`)

/**
 * Adds a column to an existing SQLite table idempotently without losing prior data.
 */
function ensureTableColumn(tableName, columnName, columnDef) {
  const cols = db.prepare(`PRAGMA table_info(${tableName})`).all()
  if (!cols.some((c) => c.name === columnName)) {
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnDef}`)
  }
}

ensureTableColumn('contacts', 'username', 'TEXT')
ensureTableColumn('users', 'pn', 'TEXT')
ensureTableColumn('users', 'lid', 'TEXT')
ensureTableColumn('users', 'lastSeenAt', 'INTEGER')
ensureTableColumn('users', 'commandCount', 'INTEGER NOT NULL DEFAULT 0')
ensureTableColumn('users', 'updatedAt', 'INTEGER')

ensureTableColumn('blacklist', 'altJid', 'TEXT')
ensureTableColumn('blacklist', 'targetName', 'TEXT')
ensureTableColumn('blacklist', 'blacklistedBy', 'TEXT')
ensureTableColumn('blacklist', 'updatedAt', 'INTEGER')
ensureTableColumn('chats', 'whitelisted', 'INTEGER NOT NULL DEFAULT 0')

db.exec(`
  CREATE INDEX IF NOT EXISTS idx_contacts_username ON contacts(username);
  CREATE INDEX IF NOT EXISTS idx_users_pn ON users(pn);
  CREATE INDEX IF NOT EXISTS idx_users_lid ON users(lid);
  CREATE INDEX IF NOT EXISTS idx_users_registered ON users(registeredAt);
  CREATE INDEX IF NOT EXISTS idx_blacklist_alt ON blacklist(altJid);
  CREATE INDEX IF NOT EXISTS idx_blacklist_type ON blacklist(type);
  CREATE INDEX IF NOT EXISTS idx_blacklist_expires ON blacklist(expiresAt);
`)

const stmts = {
  upsertContact: db.prepare(`
    INSERT INTO contacts (jid, name, notify, phone, username, updatedAt)
    VALUES (@jid, @name, @notify, @phone, @username, @updatedAt)
    ON CONFLICT(jid) DO UPDATE SET
      name = coalesce(excluded.name, contacts.name),
      notify = coalesce(excluded.notify, contacts.notify),
      phone = coalesce(excluded.phone, contacts.phone),
      username = coalesce(excluded.username, contacts.username),
      updatedAt = excluded.updatedAt
  `),
  clearContactUsername: db.prepare(`UPDATE contacts SET username = NULL, updatedAt = ? WHERE jid = ?`),
  getContactByUsername: db.prepare(`SELECT * FROM contacts WHERE lower(username) = lower(?) LIMIT 1`),

  upsertLid: db.prepare(`
    INSERT INTO lid_mappings (lid, pn, updatedAt)
    VALUES (@lid, @pn, @updatedAt)
    ON CONFLICT(lid) DO UPDATE SET
      pn = excluded.pn,
      updatedAt = excluded.updatedAt
  `),

  insertMessage: db.prepare(`
    INSERT OR REPLACE INTO messages (id, remoteJid, participant, fromMe, message, timestamp)
    VALUES (@id, @remoteJid, @participant, @fromMe, @message, @timestamp)
  `),

  getMessage: db.prepare(`
    SELECT message FROM messages WHERE remoteJid = ? AND id = ? LIMIT 1
  `),

  getMessageById: db.prepare(`
    SELECT message FROM messages WHERE id = ? LIMIT 1
  `),

  upsertGroup: db.prepare(`
    INSERT INTO groups (id, subject, metadata, updatedAt)
    VALUES (@id, @subject, @metadata, @updatedAt)
    ON CONFLICT(id) DO UPDATE SET
      subject = excluded.subject,
      metadata = excluded.metadata,
      updatedAt = excluded.updatedAt
  `),

  getContact: db.prepare(`SELECT * FROM contacts WHERE jid = ? LIMIT 1`),
  getGroup: db.prepare(`SELECT * FROM groups WHERE id = ? LIMIT 1`),
  markGroupStale: db.prepare(`UPDATE groups SET updatedAt = 0 WHERE id = ?`),
  markAllGroupsStale: db.prepare(`UPDATE groups SET updatedAt = 0`),
  listGroups: db.prepare(`SELECT * FROM groups ORDER BY updatedAt DESC`),
  getPnFromLid: db.prepare(`SELECT pn FROM lid_mappings WHERE lid = ? LIMIT 1`),
  getLidFromPn: db.prepare(`SELECT lid FROM lid_mappings WHERE pn = ? LIMIT 1`),
  getLidMappingsCount: db.prepare(`SELECT COUNT(*) as count FROM lid_mappings`),

  registerUser: db.prepare(`
    INSERT INTO users (jid, pn, lid, name, age, registeredAt, warnedAt, lastSeenAt, commandCount, updatedAt)
    VALUES (@jid, @pn, @lid, @name, @age, @registeredAt, @warnedAt, @lastSeenAt, @commandCount, @updatedAt)
    ON CONFLICT(jid) DO UPDATE SET
      pn = coalesce(excluded.pn, users.pn),
      lid = coalesce(excluded.lid, users.lid),
      name = excluded.name,
      age = excluded.age,
      registeredAt = coalesce(users.registeredAt, excluded.registeredAt),
      warnedAt = NULL,
      lastSeenAt = coalesce(excluded.lastSeenAt, users.lastSeenAt),
      updatedAt = excluded.updatedAt
  `),

  touchUser: db.prepare(`
    INSERT INTO users (jid, pn, lid, name, age, registeredAt, warnedAt, lastSeenAt, commandCount, updatedAt)
    VALUES (@jid, @pn, @lid, NULL, NULL, NULL, NULL, @lastSeenAt, @cmdInc, @updatedAt)
    ON CONFLICT(jid) DO UPDATE SET
      pn = coalesce(excluded.pn, users.pn),
      lid = coalesce(excluded.lid, users.lid),
      lastSeenAt = excluded.lastSeenAt,
      commandCount = users.commandCount + excluded.commandCount,
      updatedAt = excluded.updatedAt
  `),

  getUserByAny: db.prepare(`
    SELECT * FROM users
    WHERE jid = ? OR pn = ? OR lid = ?
    ORDER BY (registeredAt IS NOT NULL) DESC, coalesce(updatedAt, registeredAt, lastSeenAt, 0) DESC
    LIMIT 1
  `),
  getUser: db.prepare(`SELECT * FROM users WHERE jid = ? LIMIT 1`),
  listUsers: db.prepare(`
    SELECT * FROM users
    ORDER BY (registeredAt IS NOT NULL) DESC, coalesce(lastSeenAt, registeredAt, updatedAt, warnedAt, 0) DESC
  `),
  deleteUserByJid: db.prepare(`DELETE FROM users WHERE jid = ?`),
  clearUserRegistration: db.prepare(`
    UPDATE users SET name = NULL, age = NULL, registeredAt = NULL, warnedAt = NULL, updatedAt = ?
    WHERE jid = ?
  `),
  clearUserWarning: db.prepare(`UPDATE users SET warnedAt = NULL, updatedAt = ? WHERE jid = ?`),
  getRegisteredUsersCount: db.prepare(`SELECT COUNT(*) as count FROM users WHERE registeredAt IS NOT NULL`),
  getUsersCount: db.prepare(`SELECT COUNT(*) as count FROM users WHERE registeredAt IS NOT NULL`),
  getTotalTrackedUsersCount: db.prepare(`SELECT COUNT(*) as count FROM users`),
  setWarnedTime: db.prepare(`
    INSERT INTO users (jid, pn, lid, name, age, registeredAt, warnedAt, lastSeenAt, commandCount, updatedAt)
    VALUES (@jid, @pn, @lid, NULL, NULL, NULL, @warnedAt, @now, 0, @now)
    ON CONFLICT(jid) DO UPDATE SET
      pn = coalesce(excluded.pn, users.pn),
      lid = coalesce(excluded.lid, users.lid),
      warnedAt = excluded.warnedAt,
      updatedAt = excluded.updatedAt
  `),

  addBlacklist: db.prepare(`
    INSERT INTO blacklist (targetJid, altJid, targetName, type, reason, blacklistedBy, blacklistedAt, expiresAt, updatedAt)
    VALUES (@targetJid, @altJid, @targetName, @type, @reason, @blacklistedBy, @blacklistedAt, @expiresAt, @updatedAt)
    ON CONFLICT(targetJid) DO UPDATE SET
      altJid = coalesce(excluded.altJid, blacklist.altJid),
      targetName = coalesce(excluded.targetName, blacklist.targetName),
      type = excluded.type,
      reason = excluded.reason,
      blacklistedBy = coalesce(excluded.blacklistedBy, blacklist.blacklistedBy),
      blacklistedAt = excluded.blacklistedAt,
      expiresAt = excluded.expiresAt,
      updatedAt = excluded.updatedAt
  `),

  removeBlacklist: db.prepare(`DELETE FROM blacklist WHERE targetJid = ?`),
  removeBlacklistByAny: db.prepare(`DELETE FROM blacklist WHERE targetJid = ? OR altJid = ?`),
  deleteExpiredBlacklists: db.prepare(`DELETE FROM blacklist WHERE expiresAt > 0 AND expiresAt <= ?`),
  clearAllBlacklists: db.prepare(`DELETE FROM blacklist`),
  clearBlacklistsByType: db.prepare(`DELETE FROM blacklist WHERE type = ?`),
  getBlacklist: db.prepare(`SELECT * FROM blacklist WHERE targetJid = ? LIMIT 1`),
  getBlacklistByAny: db.prepare(`SELECT * FROM blacklist WHERE targetJid = ? OR altJid = ? LIMIT 1`),
  listBlacklists: db.prepare(`SELECT * FROM blacklist ORDER BY blacklistedAt DESC`),
  getBlacklistCount: db.prepare(`SELECT COUNT(*) as count FROM blacklist WHERE expiresAt = 0 OR expiresAt > ?`),
  getContactsCount: db.prepare(`SELECT COUNT(*) as count FROM contacts`),
  getGroupsCount: db.prepare(`SELECT COUNT(*) as count FROM groups`),

  upsertChatActivity: db.prepare(`
    INSERT INTO chats (jid, type, name, muted, mutedUntil, muteReason, bypassRegister, commandCount, lastActiveAt, updatedAt)
    VALUES (@jid, @type, @name, 0, 0, NULL, 0, @cmdInc, @now, @now)
    ON CONFLICT(jid) DO UPDATE SET
      type = excluded.type,
      name = coalesce(excluded.name, chats.name),
      commandCount = chats.commandCount + excluded.commandCount,
      lastActiveAt = excluded.lastActiveAt,
      updatedAt = excluded.updatedAt
  `),
  setChatMute: db.prepare(`
    INSERT INTO chats (jid, type, name, muted, mutedUntil, muteReason, bypassRegister, commandCount, lastActiveAt, updatedAt)
    VALUES (@jid, @type, @name, @muted, @mutedUntil, @muteReason, 0, 0, @now, @now)
    ON CONFLICT(jid) DO UPDATE SET
      type = coalesce(excluded.type, chats.type),
      name = coalesce(excluded.name, chats.name),
      muted = excluded.muted,
      mutedUntil = excluded.mutedUntil,
      muteReason = excluded.muteReason,
      updatedAt = excluded.updatedAt
  `),
  setChatBypassRegister: db.prepare(`
    INSERT INTO chats (jid, type, name, muted, mutedUntil, muteReason, bypassRegister, whitelisted, commandCount, lastActiveAt, updatedAt)
    VALUES (@jid, @type, @name, 0, 0, NULL, @bypassRegister, 0, 0, @now, @now)
    ON CONFLICT(jid) DO UPDATE SET
      type = coalesce(excluded.type, chats.type),
      name = coalesce(excluded.name, chats.name),
      bypassRegister = excluded.bypassRegister,
      updatedAt = excluded.updatedAt
  `),
  setChatWhitelist: db.prepare(`
    INSERT INTO chats (jid, type, name, muted, mutedUntil, muteReason, bypassRegister, whitelisted, commandCount, lastActiveAt, updatedAt)
    VALUES (@jid, @type, @name, 0, 0, NULL, 0, @whitelisted, 0, @now, @now)
    ON CONFLICT(jid) DO UPDATE SET
      type = coalesce(excluded.type, chats.type),
      name = coalesce(excluded.name, chats.name),
      whitelisted = excluded.whitelisted,
      updatedAt = excluded.updatedAt
  `),
  clearExpiredChatMutes: db.prepare(`
    UPDATE chats SET muted = 0, mutedUntil = 0, muteReason = NULL, updatedAt = ?
    WHERE muted = 1 AND mutedUntil > 0 AND mutedUntil <= ?
  `),
  getChat: db.prepare(`SELECT * FROM chats WHERE jid = ? LIMIT 1`),
  listChats: db.prepare(`SELECT * FROM chats ORDER BY coalesce(lastActiveAt, updatedAt, 0) DESC`),
  getChatsCount: db.prepare(`SELECT COUNT(*) as count FROM chats`),
  getActiveMutedChatsCount: db.prepare(`
    SELECT COUNT(*) as count FROM chats
    WHERE muted = 1 AND (mutedUntil = 0 OR mutedUntil > ?)
  `),

  upsertGempaSubscriber: db.prepare(`
    INSERT INTO gempa_subscribers (chatJid, enabled, updatedAt)
    VALUES (@chatJid, @enabled, @updatedAt)
    ON CONFLICT(chatJid) DO UPDATE SET
      enabled = excluded.enabled,
      updatedAt = excluded.updatedAt
  `),

  getGempaSubscriber: db.prepare(`SELECT * FROM gempa_subscribers WHERE chatJid = ? LIMIT 1`),
  listGempaSubscribers: db.prepare(`SELECT chatJid FROM gempa_subscribers WHERE enabled = 1`),

  getGempaState: db.prepare(`SELECT value FROM gempa_state WHERE key = ? LIMIT 1`),
  setGempaState: db.prepare(`
    INSERT INTO gempa_state (key, value, updatedAt)
    VALUES (@key, @value, @updatedAt)
    ON CONFLICT(key) DO UPDATE SET
      value = excluded.value,
      updatedAt = excluded.updatedAt
  `),

  upsertViewOnce: db.prepare(`
    INSERT INTO viewonce (id, chat, mediaType, mimetype, caption, sender, data, cachedAt)
    VALUES (@id, @chat, @mediaType, @mimetype, @caption, @sender, @data, @cachedAt)
    ON CONFLICT(id) DO UPDATE SET
      data = excluded.data,
      cachedAt = excluded.cachedAt
  `),

  getViewOnce: db.prepare(`SELECT * FROM viewonce WHERE id = ? LIMIT 1`),
  deleteViewOnce: db.prepare(`DELETE FROM viewonce WHERE cachedAt < ?`),

  hasProcessedMsg: db.prepare(`SELECT 1 FROM processed_messages WHERE remoteJid = ? AND id = ? LIMIT 1`),
  insertProcessedMsg: db.prepare(`
    INSERT OR IGNORE INTO processed_messages (remoteJid, id, processedAt)
    VALUES (?, ?, ?)
  `),
  deleteOldProcessedMsgs: db.prepare(`DELETE FROM processed_messages WHERE processedAt < ?`),

  upsertCallLog: db.prepare(`
    INSERT INTO call_logs (
      callId, callerJid, callerPn, callerName, isVideo, isGroup,
      status, reason, durationSec, summary, rawJson, createdAt, updatedAt
    ) VALUES (
      @callId, @callerJid, @callerPn, @callerName, @isVideo, @isGroup,
      @status, @reason, @durationSec, @summary, @rawJson, @createdAt, @updatedAt
    )
    ON CONFLICT(callId) DO UPDATE SET
      callerJid = coalesce(excluded.callerJid, call_logs.callerJid),
      callerPn = coalesce(excluded.callerPn, call_logs.callerPn),
      callerName = coalesce(excluded.callerName, call_logs.callerName),
      isVideo = excluded.isVideo,
      isGroup = excluded.isGroup,
      status = excluded.status,
      reason = coalesce(excluded.reason, call_logs.reason),
      durationSec = excluded.durationSec,
      summary = excluded.summary,
      rawJson = excluded.rawJson,
      updatedAt = excluded.updatedAt
  `),
  getCallLogById: db.prepare(`SELECT * FROM call_logs WHERE id = ? LIMIT 1`),
  getCallLogByCallId: db.prepare(`SELECT * FROM call_logs WHERE callId = ? LIMIT 1`),
  getLatestCallLog: db.prepare(`SELECT * FROM call_logs ORDER BY updatedAt DESC, id DESC LIMIT 1`),
  listCallLogs: db.prepare(`SELECT * FROM call_logs ORDER BY updatedAt DESC, id DESC LIMIT ?`),
  countCallLogs: db.prepare(`SELECT COUNT(*) as count FROM call_logs`),
  pruneCallLogs: db.prepare(`
    DELETE FROM call_logs WHERE id NOT IN (
      SELECT id FROM call_logs ORDER BY updatedAt DESC, id DESC LIMIT ?
    )
  `)
}

// Bounded LRU RAM caches keep hot group metadata and message lookups off SQLite disk reads.
const GROUP_META_RAM_MAX = 300
const GROUP_META_RAM_TTL_MS = 5 * 60 * 1000
const MSG_RAM_MAX = 2000
const MSG_RAM_TTL_MS = 30 * 60 * 1000

const groupMetaRamCache = new Map()
const messageRamCache = new Map()
const messageByIdRamCache = new Map()

function setBoundedEntry(map, key, value, maxSize) {
  if (map.has(key)) map.delete(key)
  else if (map.size >= maxSize) {
    const oldestKey = map.keys().next().value
    map.delete(oldestKey)
  }
  map.set(key, value)
}

function setGroupMetaRam(groupId, data) {
  const normId = normalizeJidSafe(groupId)
  if (!normId || !data) return
  setBoundedEntry(groupMetaRamCache, normId, { data, ts: Date.now() }, GROUP_META_RAM_MAX)
}

function getGroupMetaRam(groupId, maxAgeMs = GROUP_META_RAM_TTL_MS) {
  const normId = normalizeJidSafe(groupId)
  if (!normId) return null
  const entry = groupMetaRamCache.get(normId)
  if (!entry) return null
  const effectiveTtl = maxAgeMs > 0 ? Math.min(GROUP_META_RAM_TTL_MS, maxAgeMs) : GROUP_META_RAM_TTL_MS
  if (Date.now() - entry.ts > effectiveTtl) {
    groupMetaRamCache.delete(normId)
    return null
  }
  return entry.data
}

function deleteGroupMetaRam(groupId) {
  const normId = normalizeJidSafe(groupId)
  if (!normId) return
  groupMetaRamCache.delete(normId)
}

function setMessageRam(remoteJid, id, message) {
  if (!id || !message) return
  const normJid = remoteJid || ''
  const now = Date.now()
  if (normJid) {
    setBoundedEntry(messageRamCache, `${normJid}:${id}`, { message, ts: now }, MSG_RAM_MAX)
  }
  setBoundedEntry(messageByIdRamCache, id, { message, ts: now }, MSG_RAM_MAX)
}

function getMessageRam(remoteJid, id) {
  if (!id) return undefined
  const key = `${remoteJid || ''}:${id}`
  const entry = messageRamCache.get(key)
  if (!entry) return undefined
  if (Date.now() - entry.ts > MSG_RAM_TTL_MS) {
    messageRamCache.delete(key)
    return undefined
  }
  return entry.message
}

function getMessageByIdRam(id) {
  if (!id) return undefined
  const entry = messageByIdRamCache.get(id)
  if (!entry) return undefined
  if (Date.now() - entry.ts > MSG_RAM_TTL_MS) {
    messageByIdRamCache.delete(id)
    return undefined
  }
  return entry.message
}

const MSG_FLUSH_INTERVAL_MS = 1500
const MSG_FLUSH_BATCH_SIZE = 50
const pendingMessageWrites = new Map()
let msgFlushTimer = null

const flushMessagesTx = db.transaction((rows) => {
  for (const row of rows) {
    stmts.insertMessage.run(row)
  }
})

function flushPendingMessages() {
  if (msgFlushTimer) {
    clearTimeout(msgFlushTimer)
    msgFlushTimer = null
  }
  if (pendingMessageWrites.size === 0) return 0
  const batch = [...pendingMessageWrites.values()]
  pendingMessageWrites.clear()
  try {
    flushMessagesTx(batch)
    return batch.length
  } catch {
    return 0
  }
}

function queueMessagePersist(remoteJid, id, message, { participant = null, fromMe = false, timestamp = Math.floor(Date.now() / 1000) } = {}) {
  if (!remoteJid || !id || !message) return
  setMessageRam(remoteJid, id, message)
  pendingMessageWrites.set(`${remoteJid}:${id}`, {
    id,
    remoteJid,
    participant: participant || null,
    fromMe: fromMe ? 1 : 0,
    message: serializeMessageJson(message),
    timestamp: Number(timestamp || Math.floor(Date.now() / 1000))
  })
  if (pendingMessageWrites.size >= MSG_FLUSH_BATCH_SIZE) {
    flushPendingMessages()
    return
  }
  if (!msgFlushTimer) {
    msgFlushTimer = setTimeout(() => {
      flushPendingMessages()
    }, MSG_FLUSH_INTERVAL_MS)
    msgFlushTimer.unref?.()
  }
}

const msgRetryMap = new Map()
/**
 * Bounded retry counter cache passed to Baileys to prevent unbounded memory growth.
 */
export const msgRetryCounterCache = {
  get: (key) => msgRetryMap.get(key),
  set: (key, value) => {
    msgRetryMap.set(key, value)
    if (msgRetryMap.size > 2000) {
      const firstKey = msgRetryMap.keys().next().value
      msgRetryMap.delete(firstKey)
    }
  },
  del: (key) => msgRetryMap.delete(key),
  flushAll: () => msgRetryMap.clear()
}

// RAM + SQLite deduplication prevents replay of already-executed commands after reconnects.
const processedMsgSet = new Set()
const MAX_PROCESSED_KEYS = 5000

/**
 * Checks whether a message ID was already processed using RAM first and optionally SQLite.
 */
export function isMessageProcessed(remoteJid, id, checkDisk = true) {
  if (!id) return false
  const jid = remoteJid || ''
  const key = `${jid}:${id}`
  if (processedMsgSet.has(key)) return true
  if (!checkDisk) return false
  try {
    const row = stmts.hasProcessedMsg.get(jid, id)
    if (row) {
      processedMsgSet.add(key)
      return true
    }
  } catch {}
  return false
}

/**
 * Records a processed message ID in the bounded RAM set and optionally persists it to SQLite.
 */
export function markMessageProcessed(remoteJid, id, persist = true) {
  if (!id) return
  const jid = remoteJid || ''
  const key = `${jid}:${id}`
  processedMsgSet.add(key)
  if (processedMsgSet.size > MAX_PROCESSED_KEYS) {
    const firstKey = processedMsgSet.keys().next().value
    processedMsgSet.delete(firstKey)
  }
  if (!persist) return
  try {
    stmts.insertProcessedMsg.run(jid, id, Date.now())
  } catch {}
}

/**
 * Removes old processed-message rows beyond `maxAgeMs` to keep SQLite compact.
 */
export function pruneProcessedMessages(maxAgeMs = 7 * 24 * 60 * 60 * 1000) {
  try {
    return stmts.deleteOldProcessedMsgs.run(Date.now() - maxAgeMs).changes
  } catch {
    return 0
  }
}

function normalizeJidSafe(jid) {
  if (!jid || typeof jid !== 'string') return ''
  const trimmed = jid.trim()
  if (!trimmed) return ''
  try {
    return jidNormalizedUser(trimmed)
  } catch {
    return trimmed
  }
}

function saveLidPairInternal(jidA, jidB, now = Date.now()) {
  const a = normalizeJidSafe(jidA)
  const b = normalizeJidSafe(jidB)
  if (!a || !b || a === b) return false
  let lid = null
  let pn = null
  if (a.endsWith('@lid') && b.endsWith('@s.whatsapp.net')) {
    lid = a
    pn = b
  } else if (b.endsWith('@lid') && a.endsWith('@s.whatsapp.net')) {
    lid = b
    pn = a
  }
  if (!lid || !pn) return false
  try {
    stmts.upsertLid.run({ lid, pn, updatedAt: now })
    return true
  } catch {
    return false
  }
}

function collectIdentityAliases(jid, extraAlt = null) {
  const set = new Set()
  const queue = [normalizeJidSafe(jid), normalizeJidSafe(extraAlt)].filter(Boolean)

  for (const item of queue) {
    if (set.has(item)) continue
    set.add(item)
    if (item.endsWith('@lid')) {
      const row = stmts.getPnFromLid.get(item)
      if (row?.pn) set.add(normalizeJidSafe(row.pn))
    } else if (item.endsWith('@s.whatsapp.net')) {
      const row = stmts.getLidFromPn.get(item)
      if (row?.lid) set.add(normalizeJidSafe(row.lid))
    }
  }

  return [...set]
}

function splitPnLidFromAliases(aliases, fallbackPn = null, fallbackLid = null) {
  let pn = normalizeJidSafe(fallbackPn) || null
  let lid = normalizeJidSafe(fallbackLid) || null
  for (const j of aliases) {
    if (!pn && j.endsWith('@s.whatsapp.net')) pn = j
    if (!lid && j.endsWith('@lid')) lid = j
  }
  return { pn, lid }
}

function findUserRowByAliases(aliases) {
  for (const alias of aliases) {
    const row = stmts.getUserByAny.get(alias, alias, alias)
    if (row) return row
  }
  return null
}

function findBlacklistRowByAliases(aliases) {
  const now = Date.now()
  for (const alias of aliases) {
    const row = stmts.getBlacklistByAny.get(alias, alias)
    if (!row) continue
    if (row.expiresAt > 0 && now >= row.expiresAt) {
      stmts.removeBlacklist.run(row.targetJid)
      continue
    }
    return row
  }
  return null
}

/**
 * Primary SQLite + RAM persistence controller for auth state, identities, groups, users, bans, and logs.
 */
export const store = {
  db,
  msgRetryCounterCache,
  isMessageProcessed,
  markMessageProcessed,
  pruneProcessedMessages,

  getAuthState: async () => {
    const auth = await useSqliteAuthState({ database: db })
    if (migrateLegacyAuthCreds(auth.state.creds)) {
      try {
        await auth.saveCreds()
      } catch {}
    }
    const rawSaveCreds = auth.saveCreds
    return {
      ...auth,
      saveCreds: async () => {
        // Never persist incomplete mid-pairing credentials (me.id without account).
        if (!canPersistAuthCreds(auth.state.creds)) {
          return
        }
        return await rawSaveCreds()
      }
    }
  },

  // Never prune live Signal pre-keys mid-session or decryption fails with 500 badSession disconnects.
  pruneSessionKeys: async () => {
    try {
      const threeDaysAgo = Math.floor(Date.now() / 1000) - (3 * 24 * 60 * 60)
      db.prepare('DELETE FROM messages WHERE timestamp < ?').run(threeDaysAgo)
    } catch {}
  },

  close: () => {
    flushPendingMessages()
    try {
      db.pragma('wal_checkpoint(TRUNCATE)')
    } catch {}
    try {
      db.close()
    } catch {}
  },

  bind: (ev) => {
    ev.on('contacts.upsert', (contacts) => {
      const now = Date.now()
      const tx = db.transaction((items) => {
        for (const c of items) {
          const jid = jidNormalizedUser(c.id)
          const phone = jid.endsWith('@s.whatsapp.net') ? jid.split('@')[0] : null
          const cleanUsername = typeof c.username === 'string' && c.username.trim()
            ? c.username.trim().replace(/^@+/, '')
            : null
          stmts.upsertContact.run({
            jid,
            name: c.name || null,
            notify: c.notify || null,
            phone,
            username: cleanUsername,
            updatedAt: now
          })
        }
      })
      tx(contacts)
    })

    ev.on('contacts.update', (updates) => {
      const now = Date.now()
      const tx = db.transaction((items) => {
        for (const c of items) {
          if (!c?.id) continue
          const jid = jidNormalizedUser(c.id)
          const phone = jid.endsWith('@s.whatsapp.net') ? jid.split('@')[0] : null
          const cleanUsername = typeof c.username === 'string' && c.username.trim()
            ? c.username.trim().replace(/^@+/, '')
            : null
          stmts.upsertContact.run({
            jid,
            name: c.name || null,
            notify: c.notify || null,
            phone,
            username: cleanUsername,
            updatedAt: now
          })
        }
      })
      tx(updates)
    })

    ev.on('username.update', (update) => {
      if (!update?.id) return
      const jid = normalizeJidSafe(update.id)
      if (!jid) return
      const now = Date.now()
      if (update.operation === 'UsernameDeleteNotification' || update.username === null) {
        stmts.clearContactUsername.run(now, jid)
        return
      }
      if (typeof update.username === 'string' && update.username.trim()) {
        const cleanUsername = update.username.trim().replace(/^@+/, '')
        const phone = jid.endsWith('@s.whatsapp.net') ? jid.split('@')[0] : null
        stmts.upsertContact.run({
          jid,
          name: update.displayName || null,
          notify: null,
          phone,
          username: cleanUsername,
          updatedAt: now
        })
      }
    })

    ev.on('lid-mapping.update', ({ lid, pn }) => {
      saveLidPairInternal(lid, pn, Date.now())
    })

    ev.on('messages.upsert', ({ messages }) => {
      if (!Array.isArray(messages) || messages.length === 0) return
      const now = Date.now()
      for (const m of messages) {
        // Harvest PN <-> LID mappings carried on message keys.
        if (m?.key) {
          if (m.key.participant && m.key.participantAlt) {
            saveLidPairInternal(m.key.participant, m.key.participantAlt, now)
          }
          if (m.key.remoteJid && m.key.remoteJidAlt) {
            saveLidPairInternal(m.key.remoteJid, m.key.remoteJidAlt, now)
          }
        }
        if (m?.key?.remoteJid === 'status@broadcast') continue
        if (!m.message) continue
        // Skip high-frequency protocol and reaction noise to minimize WAL write pressure.
        const keys = Object.keys(m.message)
        if (
          keys.length > 0 &&
          keys.every((k) => k === 'protocolMessage' || k === 'reactionMessage' || k === 'messageContextInfo')
        ) {
          continue
        }
        queueMessagePersist(m.key.remoteJid, m.key.id, m.message, {
          participant: m.key.participant || null,
          fromMe: Boolean(m.key.fromMe),
          timestamp: Number(m.messageTimestamp || Math.floor(now / 1000))
        })
      }
    })

    ev.on('groups.upsert', (groups) => {
      const now = Date.now()
      const tx = db.transaction((list) => {
        for (const g of list) {
          stmts.upsertGroup.run({
            id: g.id,
            subject: g.subject || 'Unknown Group',
            metadata: JSON.stringify(g),
            updatedAt: now
          })
          setGroupMetaRam(g.id, g)
          stmts.upsertChatActivity.run({
            jid: normalizeJidSafe(g.id),
            type: 'group',
            name: g.subject || null,
            cmdInc: 0,
            now
          })
        }
      })
      tx(groups)
    })

    ev.on('groups.update', (updates) => {
      const now = Date.now()
      for (const g of updates) {
        if (!g.id) continue
        const existing = stmts.getGroup.get(g.id)
        const oldMeta = existing ? JSON.parse(existing.metadata) : {}
        const merged = { ...oldMeta, ...g }
        stmts.upsertGroup.run({
          id: g.id,
          subject: merged.subject || 'Unknown Group',
          metadata: JSON.stringify(merged),
          updatedAt: now
        })
        setGroupMetaRam(g.id, merged)
        stmts.upsertChatActivity.run({
          jid: normalizeJidSafe(g.id),
          type: 'group',
          name: merged.subject || null,
          cmdInc: 0,
          now
        })
      }
    })

    ev.on('group-participants.update', ({ id }) => {
      if (id) store.invalidateGroupMetadata(id)
    })
  },

  rememberMessage: (remoteJid, id, message, opts = {}) => {
    queueMessagePersist(remoteJid, id, message, opts)
  },

  flushPendingMessages: () => flushPendingMessages(),

  loadMessage: async (remoteJid, id) => {
    if (!id) return undefined
    const ramHit = getMessageRam(remoteJid, id)
    if (ramHit) return ramHit
    try {
      const row = remoteJid ? stmts.getMessage.get(remoteJid, id) : undefined
      if (row) {
        const msg = deserializeMessageJson(row.message)
        if (msg) setMessageRam(remoteJid, id, msg)
        return msg
      }
      // Fallback by message ID when retry receipts arrive under a different PN/LID JID format.
      const ramById = getMessageByIdRam(id)
      if (ramById) return ramById
      const rowById = stmts.getMessageById.get(id)
      if (!rowById) return undefined
      const msgById = deserializeMessageJson(rowById.message)
      if (msgById) setMessageRam(remoteJid, id, msgById)
      return msgById
    } catch {
      return undefined
    }
  },

  loadMessageById: async (id) => {
    const ramHit = getMessageByIdRam(id)
    if (ramHit) return ramHit
    try {
      if (!id) return undefined
      const row = stmts.getMessageById.get(id)
      if (!row) return undefined
      const msg = deserializeMessageJson(row.message)
      if (msg) setMessageRam('', id, msg)
      return msg
    } catch {
      return undefined
    }
  },

  saveLidMapping: (lid, pn) => {
    return saveLidPairInternal(lid, pn, Date.now())
  },

  getAllAliases: (jid, extraAlt = null) => {
    return collectIdentityAliases(jid, extraAlt)
  },

  getName: (jid, extraAlt = null) => {
    if (!jid) return 'Anonymous'
    const aliases = collectIdentityAliases(jid, extraAlt)
    for (const alias of aliases) {
      if (alias.endsWith('@g.us')) {
        const g = stmts.getGroup.get(alias)
        if (g?.subject && g.subject !== 'Unknown Group') return g.subject
      }
      const user = stmts.getUserByAny.get(alias, alias, alias)
      if (user?.name) return user.name
      const contact = stmts.getContact.get(alias)
      if (contact?.name || contact?.notify) return contact.name || contact.notify
    }
    const normalized = normalizeJidSafe(jid)
    const contact = stmts.getContact.get(normalized)
    return contact?.name || contact?.notify || contact?.phone || 'Anonymous'
  },

  getContact: (jid, extraAlt = null) => {
    const aliases = collectIdentityAliases(jid, extraAlt)
    for (const alias of aliases) {
      const row = stmts.getContact.get(alias)
      if (row) return row
    }
    return null
  },

  getUsername: (jid, extraAlt = null) => {
    const aliases = collectIdentityAliases(jid, extraAlt)
    for (const alias of aliases) {
      const row = stmts.getContact.get(alias)
      if (row?.username) return row.username
    }
    return null
  },

  findJidByUsername: (username) => {
    const clean = String(username || '').trim().replace(/^@+/, '')
    if (!clean) return null
    const row = stmts.getContactByUsername.get(clean)
    return row?.jid || null
  },

  getPn: (lid) => {
    const norm = normalizeJidSafe(lid)
    if (!norm) return null
    const row = stmts.getPnFromLid.get(norm)
    return row?.pn || null
  },

  getLid: (pn) => {
    const norm = normalizeJidSafe(pn)
    if (!norm) return null
    const row = stmts.getLidFromPn.get(norm)
    return row?.lid || null
  },

  getLidMappingsCount: () => {
    return stmts.getLidMappingsCount.get()?.count || 0
  },

  getGroupMetadata: (groupId, options = {}) => {
    if (!groupId) return null
    const normId = normalizeJidSafe(groupId)
    const maxAgeMs = Number(options?.maxAgeMs || 0)
    const ramHit = getGroupMetaRam(normId, maxAgeMs > 0 ? maxAgeMs : GROUP_META_RAM_TTL_MS)
    if (ramHit) return ramHit
    const row = stmts.getGroup.get(normId)
    if (!row?.metadata) return null
    if (maxAgeMs > 0 && (!row.updatedAt || Date.now() - Number(row.updatedAt) > maxAgeMs)) {
      return undefined
    }
    try {
      const parsed = JSON.parse(row.metadata)
      if (parsed) setGroupMetaRam(normId, parsed)
      return parsed
    } catch {
      return null
    }
  },

  invalidateGroupMetadata: (groupId) => {
    if (!groupId) {
      groupMetaRamCache.clear()
      try {
        stmts.markAllGroupsStale.run()
      } catch {}
      return
    }
    deleteGroupMetaRam(groupId)
    try {
      const normId = normalizeJidSafe(groupId)
      if (normId) stmts.markGroupStale.run(normId)
    } catch {}
  },

  pruneRamCaches: () => {
    const now = Date.now()
    for (const [k, v] of groupMetaRamCache.entries()) {
      if (now - v.ts > GROUP_META_RAM_TTL_MS) groupMetaRamCache.delete(k)
    }
    for (const [k, v] of messageRamCache.entries()) {
      if (now - v.ts > MSG_RAM_TTL_MS) messageRamCache.delete(k)
    }
    for (const [k, v] of messageByIdRamCache.entries()) {
      if (now - v.ts > MSG_RAM_TTL_MS) messageByIdRamCache.delete(k)
    }
  },

  checkpointWal: () => {
    try {
      db.pragma('wal_checkpoint(PASSIVE)')
    } catch {}
  },

  getGroupSubject: (groupId) => {
    if (!groupId) return null
    const row = stmts.getGroup.get(normalizeJidSafe(groupId))
    return row?.subject && row.subject !== 'Unknown Group' ? row.subject : null
  },

  saveGroupMetadata: (groupId, metadata) => {
    if (!groupId || !metadata) return
    const normId = normalizeJidSafe(groupId)
    setGroupMetaRam(normId, metadata)
    const now = Date.now()
    try {
      stmts.upsertGroup.run({
        id: normId,
        subject: metadata.subject || 'Unknown Group',
        metadata: JSON.stringify(metadata),
        updatedAt: now
      })
      stmts.upsertChatActivity.run({
        jid: normId,
        type: 'group',
        name: metadata.subject || null,
        cmdInc: 0,
        now
      })
    } catch {}
  },

  registerUser: (jid, name, age, extra = {}) => {
    const now = Date.now()
    const extraAlt = extra?.altJid || (extra?.pn && extra.pn !== jid ? extra.pn : extra?.lid) || null
    if (extra?.pn && extra?.lid) saveLidPairInternal(extra.lid, extra.pn, now)

    const aliases = collectIdentityAliases(jid, extraAlt)
    const { pn, lid } = splitPnLidFromAliases(aliases, extra?.pn, extra?.lid)
    const existing = findUserRowByAliases(aliases)
    const canonicalJid = existing?.jid || pn || normalizeJidSafe(jid)

    stmts.registerUser.run({
      jid: canonicalJid,
      pn: pn || existing?.pn || null,
      lid: lid || existing?.lid || null,
      name: name || 'User',
      age: Number(age) || 0,
      registeredAt: existing?.registeredAt || now,
      warnedAt: null,
      lastSeenAt: now,
      commandCount: existing?.commandCount || 0,
      updatedAt: now
    })
    return stmts.getUser.get(canonicalJid) || null
  },

  unregisterUser: (jid, extraAlt = null) => {
    if (!jid) return { removed: false, user: null }
    const aliases = collectIdentityAliases(jid, extraAlt)
    const existing = findUserRowByAliases(aliases)
    if (!existing || !existing.registeredAt) {
      return { removed: false, user: existing || null }
    }
    const now = Date.now()
    const tx = db.transaction(() => {
      for (const alias of aliases) {
        const row = stmts.getUserByAny.get(alias, alias, alias)
        if (row) stmts.clearUserRegistration.run(now, row.jid)
      }
      stmts.clearUserRegistration.run(now, existing.jid)
    })
    tx()
    return { removed: true, user: existing }
  },

  touchUserActivity: (jid, { altJid = null, pn = null, lid = null, isCommand = false } = {}) => {
    if (!jid) return null
    const now = Date.now()
    if (altJid) saveLidPairInternal(jid, altJid, now)
    if (pn && lid) saveLidPairInternal(lid, pn, now)

    const aliases = collectIdentityAliases(jid, altJid)
    const resolved = splitPnLidFromAliases(aliases, pn, lid)
    const existing = findUserRowByAliases(aliases)
    const canonicalJid = existing?.jid || resolved.pn || normalizeJidSafe(jid)

    stmts.touchUser.run({
      jid: canonicalJid,
      pn: resolved.pn || existing?.pn || null,
      lid: resolved.lid || existing?.lid || null,
      lastSeenAt: now,
      cmdInc: isCommand ? 1 : 0,
      updatedAt: now
    })
    return stmts.getUser.get(canonicalJid) || null
  },

  getUser: (jid, extraAlt = null) => {
    if (!jid) return null
    const aliases = collectIdentityAliases(jid, extraAlt)
    return findUserRowByAliases(aliases)
  },

  getUsersCount: () => {
    return stmts.getRegisteredUsersCount.get()?.count || 0
  },

  getRegisteredUsersCount: () => {
    return stmts.getRegisteredUsersCount.get()?.count || 0
  },

  getTotalTrackedUsersCount: () => {
    return stmts.getTotalTrackedUsersCount.get()?.count || 0
  },

  setUserWarnedTime: (jid, timestamp, extra = {}) => {
    if (!jid) return
    const now = Date.now()
    const extraAlt = extra?.altJid || null
    if (extraAlt) saveLidPairInternal(jid, extraAlt, now)
    const aliases = collectIdentityAliases(jid, extraAlt)
    const { pn, lid } = splitPnLidFromAliases(aliases, extra?.pn, extra?.lid)
    const existing = findUserRowByAliases(aliases)
    const canonicalJid = existing?.jid || pn || normalizeJidSafe(jid)

    stmts.setWarnedTime.run({
      jid: canonicalJid,
      pn: pn || existing?.pn || null,
      lid: lid || existing?.lid || null,
      warnedAt: timestamp,
      now
    })
  },

  getUserWarnedTime: (jid, extraAlt = null) => {
    if (!jid) return null
    const user = store.getUser(jid, extraAlt)
    return user?.warnedAt || null
  },

  resetUserWarning: (jid, extraAlt = null) => {
    if (!jid) return false
    const aliases = collectIdentityAliases(jid, extraAlt)
    const existing = findUserRowByAliases(aliases)
    if (!existing) return false
    stmts.clearUserWarning.run(Date.now(), existing.jid)
    return true
  },

  listUsers: ({ filter = 'all', search = '' } = {}) => {
    const now = Date.now()
    stmts.deleteExpiredBlacklists.run(now)

    const userRows = stmts.listUsers.all()
    const activeBans = stmts.listBlacklists.all().filter((b) => b.type === 'user')
    const byCanonical = new Map()

    for (const u of userRows) {
      const aliases = collectIdentityAliases(u.jid, u.lid || u.pn)
      const { pn, lid } = splitPnLidFromAliases(aliases, u.pn, u.lid)
      const contact = store.getContact(u.jid, pn || lid)
      const ban = findBlacklistRowByAliases(aliases)
      const entry = {
        jid: u.jid,
        pn: pn || (u.jid.endsWith('@s.whatsapp.net') ? u.jid : null),
        lid: lid || (u.jid.endsWith('@lid') ? u.jid : null),
        name: u.name || null,
        contactName: contact?.name || contact?.notify || null,
        username: store.getUsername(u.jid, pn || lid) || null,
        age: u.age || null,
        registered: Boolean(u.registeredAt),
        registeredAt: u.registeredAt || null,
        warnedAt: u.warnedAt || null,
        lastSeenAt: u.lastSeenAt || null,
        commandCount: Number(u.commandCount || 0),
        blacklist: ban || null
      }
      byCanonical.set(u.jid, entry)
    }

    // Append blacklisted users who do not yet have a record in the users table.
    for (const ban of activeBans) {
      const aliases = collectIdentityAliases(ban.targetJid, ban.altJid)
      const alreadyTracked = aliases.some((a) => {
        for (const u of byCanonical.values()) {
          if (u.jid === a || u.pn === a || u.lid === a) return true
        }
        return false
      })
      if (!alreadyTracked) {
        const { pn, lid } = splitPnLidFromAliases(aliases)
        const contact = store.getContact(ban.targetJid, ban.altJid)
        byCanonical.set(ban.targetJid, {
          jid: ban.targetJid,
          pn,
          lid,
          name: null,
          contactName: ban.targetName || contact?.name || contact?.notify || null,
          username: store.getUsername(ban.targetJid, ban.altJid) || null,
          age: null,
          registered: false,
          registeredAt: null,
          warnedAt: null,
          lastSeenAt: ban.blacklistedAt || null,
          commandCount: 0,
          blacklist: ban
        })
      }
    }

    let list = [...byCanonical.values()]
    const cleanFilter = String(filter || 'all').toLowerCase()
    if (cleanFilter === 'registered' || cleanFilter === 'terdaftar') {
      list = list.filter((u) => u.registered)
    } else if (cleanFilter === 'unregistered' || cleanFilter === 'belum') {
      list = list.filter((u) => !u.registered)
    } else if (cleanFilter === 'blacklist' || cleanFilter === 'banned') {
      list = list.filter((u) => Boolean(u.blacklist))
    }

    const q = String(search || '').trim().toLowerCase().replace(/^@+/, '')
    if (q) {
      list = list.filter((u) => {
        const hay = [u.name, u.contactName, u.username, u.jid, u.pn, u.lid, u.blacklist?.reason]
          .filter(Boolean)
          .join(' ')
          .toLowerCase()
        return hay.includes(q)
      })
    }

    return list
  },

  addBlacklist: (targetJid, type, reason, durationMs = 0, meta = {}) => {
    const now = Date.now()
    const normalized = normalizeJidSafe(targetJid)
    const extraAlt = normalizeJidSafe(meta?.altJid || '') || null
    if (extraAlt) saveLidPairInternal(normalized, extraAlt, now)

    const aliases = type === 'chat' ? [normalized] : collectIdentityAliases(normalized, extraAlt)
    const existing = findBlacklistRowByAliases(aliases)
    const { pn, lid } = type === 'chat'
      ? { pn: null, lid: null }
      : splitPnLidFromAliases(aliases)

    const canonicalTarget = existing?.targetJid || (type === 'chat' ? normalized : (pn || normalized))
    const resolvedAlt = type === 'chat'
      ? null
      : (canonicalTarget === pn ? lid : pn) || extraAlt || existing?.altJid || null
    const expiresAt = durationMs > 0 ? now + durationMs : 0

    // Remove duplicate alias rows before upserting the canonical target row.
    if (type !== 'chat') {
      for (const alias of aliases) {
        if (alias !== canonicalTarget) {
          stmts.removeBlacklist.run(alias)
        }
      }
    }

    stmts.addBlacklist.run({
      targetJid: canonicalTarget,
      altJid: resolvedAlt,
      targetName: meta?.targetName || existing?.targetName || null,
      type: type || 'user',
      reason: reason || 'Tidak ada alasan',
      blacklistedBy: meta?.blacklistedBy || null,
      blacklistedAt: now,
      expiresAt,
      updatedAt: now
    })

    const entry = stmts.getBlacklist.get(canonicalTarget)
    return {
      updated: Boolean(existing),
      previous: existing || null,
      entry
    }
  },

  removeBlacklistEntry: (targetJid, extraAlt = null) => {
    if (!targetJid) return { removed: false, entry: null, removedCount: 0 }
    const aliases = collectIdentityAliases(targetJid, extraAlt)
    const existing = findBlacklistRowByAliases(aliases)
    let removedCount = 0
    const tx = db.transaction(() => {
      for (const alias of aliases) {
        removedCount += stmts.removeBlacklistByAny.run(alias, alias).changes
      }
      if (existing) {
        removedCount += stmts.removeBlacklist.run(existing.targetJid).changes
      }
    })
    tx()
    return { removed: removedCount > 0, entry: existing || null, removedCount }
  },

  removeBlacklist: (targetJid, extraAlt = null) => {
    return store.removeBlacklistEntry(targetJid, extraAlt).removed
  },

  clearBlacklists: (scope = 'all') => {
    const now = Date.now()
    const clean = String(scope || 'all').toLowerCase()
    if (clean === 'expired') {
      return stmts.deleteExpiredBlacklists.run(now).changes
    }
    if (clean === 'user') {
      return stmts.clearBlacklistsByType.run('user').changes
    }
    if (clean === 'chat' || clean === 'grup' || clean === 'group') {
      return stmts.clearBlacklistsByType.run('chat').changes
    }
    return stmts.clearAllBlacklists.run().changes
  },

  getBlacklist: (targetJid, extraAlt = null) => {
    if (!targetJid) return null
    const aliases = collectIdentityAliases(targetJid, extraAlt)
    return findBlacklistRowByAliases(aliases)
  },

  listBlacklists: ({ type = 'all', mode = 'all', search = '' } = {}) => {
    const now = Date.now()
    stmts.deleteExpiredBlacklists.run(now)
    let active = stmts.listBlacklists.all()

    const cleanType = String(type || 'all').toLowerCase()
    if (cleanType === 'user') {
      active = active.filter((row) => row.type === 'user')
    } else if (cleanType === 'chat' || cleanType === 'grup' || cleanType === 'group') {
      active = active.filter((row) => row.type === 'chat')
    }

    const cleanMode = String(mode || 'all').toLowerCase()
    if (cleanMode === 'permanent' || cleanMode === 'permanen') {
      active = active.filter((row) => !row.expiresAt || row.expiresAt <= 0)
    } else if (cleanMode === 'temporary' || cleanMode === 'sementara') {
      active = active.filter((row) => row.expiresAt > 0)
    }

    const q = String(search || '').trim().toLowerCase()
    if (q) {
      active = active.filter((row) => {
        const liveName = row.type === 'chat'
          ? store.getGroupSubject(row.targetJid)
          : store.getName(row.targetJid, row.altJid)
        const hay = [row.targetJid, row.altJid, row.targetName, liveName, row.reason]
          .filter(Boolean)
          .join(' ')
          .toLowerCase()
        return hay.includes(q)
      })
    }

    return active
  },

  getBlacklistCount: () => {
    const now = Date.now()
    stmts.deleteExpiredBlacklists.run(now)
    return stmts.getBlacklistCount.get(now)?.count || 0
  },

  upsertChatActivity: (jid, { type = null, name = null, isCommand = false } = {}) => {
    if (!jid) return null
    const norm = normalizeJidSafe(jid)
    if (!norm || norm === 'status@broadcast' || norm.endsWith('@newsletter')) return null
    const resolvedType = type || (norm.endsWith('@g.us') ? 'group' : 'private')
    const now = Date.now()
    stmts.upsertChatActivity.run({
      jid: norm,
      type: resolvedType,
      name: name || null,
      cmdInc: isCommand ? 1 : 0,
      now
    })
    return stmts.getChat.get(norm) || null
  },

  getChat: (jid) => {
    if (!jid) return null
    const norm = normalizeJidSafe(jid)
    const row = stmts.getChat.get(norm)
    if (!row) return null
    if (row.muted === 1 && row.mutedUntil > 0 && Date.now() >= row.mutedUntil) {
      const now = Date.now()
      stmts.clearExpiredChatMutes.run(now, now)
      return stmts.getChat.get(norm) || null
    }
    return row
  },

  setChatMute: (jid, muted, { durationMs = 0, reason = '', type = null, name = null } = {}) => {
    if (!jid) return null
    const norm = normalizeJidSafe(jid)
    const now = Date.now()
    const resolvedType = type || (norm.endsWith('@g.us') ? 'group' : 'private')
    const mutedInt = muted ? 1 : 0
    const mutedUntil = muted && durationMs > 0 ? now + durationMs : 0
    stmts.setChatMute.run({
      jid: norm,
      type: resolvedType,
      name: name || null,
      muted: mutedInt,
      mutedUntil,
      muteReason: muted ? (reason || 'Dibisukan oleh pemilik bot') : null,
      now
    })
    return stmts.getChat.get(norm) || null
  },

  setChatBypassRegister: (jid, enabled, { type = null, name = null } = {}) => {
    if (!jid) return null
    const norm = normalizeJidSafe(jid)
    const now = Date.now()
    const resolvedType = type || (norm.endsWith('@g.us') ? 'group' : 'private')
    stmts.setChatBypassRegister.run({
      jid: norm,
      type: resolvedType,
      name: name || null,
      bypassRegister: enabled ? 1 : 0,
      now
    })
    return stmts.getChat.get(norm) || null
  },

  setChatWhitelist: (jid, enabled, { type = null, name = null } = {}) => {
    if (!jid) return null
    const norm = normalizeJidSafe(jid)
    const now = Date.now()
    const resolvedType = type || (norm.endsWith('@g.us') ? 'group' : 'private')
    stmts.setChatWhitelist.run({
      jid: norm,
      type: resolvedType,
      name: name || null,
      whitelisted: enabled ? 1 : 0,
      now
    })
    return stmts.getChat.get(norm) || null
  },

  isChatWhitelisted: (jid) => {
    if (!jid) return false
    const row = stmts.getChat.get(normalizeJidSafe(jid))
    return Boolean(row && row.whitelisted === 1)
  },

  listChats: ({ filter = 'all', search = '', defaultGroupBlacklist = false } = {}) => {
    const now = Date.now()
    stmts.deleteExpiredBlacklists.run(now)
    stmts.clearExpiredChatMutes.run(now, now)

    const chatRows = stmts.listChats.all()
    const groupRows = stmts.listGroups.all()
    const activeChatBans = stmts.listBlacklists.all().filter((b) => b.type === 'chat')
    const merged = new Map()

    for (const c of chatRows) {
      merged.set(c.jid, {
        jid: c.jid,
        type: c.type || (c.jid.endsWith('@g.us') ? 'group' : 'private'),
        name: c.name || null,
        participantCount: null,
        muted: Boolean(c.muted === 1),
        mutedUntil: c.mutedUntil || 0,
        muteReason: c.muteReason || null,
        bypassRegister: Boolean(c.bypassRegister === 1),
        whitelisted: Boolean(c.whitelisted === 1),
        defaultBlacklisted: false,
        commandCount: Number(c.commandCount || 0),
        lastActiveAt: c.lastActiveAt || c.updatedAt || 0,
        blacklist: null
      })
    }

    for (const g of groupRows) {
      const norm = normalizeJidSafe(g.id)
      let participantCount = null
      try {
        const meta = JSON.parse(g.metadata)
        if (Array.isArray(meta?.participants)) participantCount = meta.participants.length
      } catch {}
      const existing = merged.get(norm)
      if (existing) {
        existing.type = 'group'
        if (g.subject && g.subject !== 'Unknown Group') existing.name = g.subject
        existing.participantCount = participantCount
        if (!existing.lastActiveAt && g.updatedAt) existing.lastActiveAt = g.updatedAt
      } else {
        merged.set(norm, {
          jid: norm,
          type: 'group',
          name: g.subject && g.subject !== 'Unknown Group' ? g.subject : null,
          participantCount,
          muted: false,
          mutedUntil: 0,
          muteReason: null,
          bypassRegister: false,
          whitelisted: false,
          defaultBlacklisted: false,
          commandCount: 0,
          lastActiveAt: g.updatedAt || 0,
          blacklist: null
        })
      }
    }

    for (const ban of activeChatBans) {
      const norm = normalizeJidSafe(ban.targetJid)
      const existing = merged.get(norm)
      if (existing) {
        existing.blacklist = ban
        if (!existing.name && ban.targetName) existing.name = ban.targetName
      } else {
        merged.set(norm, {
          jid: norm,
          type: norm.endsWith('@g.us') ? 'group' : 'private',
          name: ban.targetName || null,
          participantCount: null,
          muted: false,
          mutedUntil: 0,
          muteReason: null,
          bypassRegister: false,
          whitelisted: false,
          defaultBlacklisted: false,
          commandCount: 0,
          lastActiveAt: ban.blacklistedAt || 0,
          blacklist: ban
        })
      }
    }

    // Populate effective ban and default-blacklist state for every tracked chat entry.
    for (const item of merged.values()) {
      if (!item.blacklist) {
        const ban = findBlacklistRowByAliases(
          item.type === 'group' ? [item.jid] : collectIdentityAliases(item.jid)
        )
        if (ban && (item.type === 'group' || ban.type === 'chat')) {
          item.blacklist = ban
        }
      }
      if (!item.name && item.type === 'private') {
        const resolvedName = store.getName(item.jid)
        if (resolvedName && resolvedName !== 'Anonymous') item.name = resolvedName
      }
      item.defaultBlacklisted = Boolean(
        defaultGroupBlacklist && item.type === 'group' && !item.whitelisted && !item.blacklist
      )
    }

    let list = [...merged.values()].sort((a, b) => (b.lastActiveAt || 0) - (a.lastActiveAt || 0))
    const cleanFilter = String(filter || 'all').toLowerCase()
    if (cleanFilter === 'group' || cleanFilter === 'grup') {
      list = list.filter((c) => c.type === 'group')
    } else if (cleanFilter === 'private' || cleanFilter === 'pribadi') {
      list = list.filter((c) => c.type === 'private')
    } else if (cleanFilter === 'blacklist' || cleanFilter === 'banned') {
      list = list.filter((c) => Boolean(c.blacklist || c.defaultBlacklisted))
    } else if (cleanFilter === 'whitelist' || cleanFilter === 'allowed' || cleanFilter === 'izin') {
      list = list.filter((c) => c.type === 'group' && c.whitelisted && !c.blacklist)
    } else if (cleanFilter === 'mute' || cleanFilter === 'muted') {
      list = list.filter((c) => c.muted)
    } else if (cleanFilter === 'bebas' || cleanFilter === 'bypass') {
      list = list.filter((c) => c.bypassRegister)
    }

    const q = String(search || '').trim().toLowerCase()
    if (q) {
      list = list.filter((c) => {
        const hay = [c.name, c.jid, c.blacklist?.reason, c.muteReason]
          .filter(Boolean)
          .join(' ')
          .toLowerCase()
        return hay.includes(q)
      })
    }

    return list
  },

  getChatSummaryCounts: (defaultGroupBlacklist = false) => {
    const all = store.listChats({ filter: 'all', defaultGroupBlacklist })
    const explicitBlacklisted = all.filter((c) => Boolean(c.blacklist)).length
    const defaultBlacklisted = all.filter((c) => c.defaultBlacklisted).length
    const whitelistedGroups = all.filter((c) => c.type === 'group' && c.whitelisted && !c.blacklist).length
    return {
      total: all.length,
      groups: all.filter((c) => c.type === 'group').length,
      privates: all.filter((c) => c.type === 'private').length,
      blacklisted: explicitBlacklisted + defaultBlacklisted,
      explicitBlacklisted,
      defaultBlacklisted,
      whitelistedGroups,
      muted: all.filter((c) => c.muted).length,
      bypassRegister: all.filter((c) => c.bypassRegister).length
    }
  },

  pruneExpiredAccessControls: () => {
    const now = Date.now()
    const bl = stmts.deleteExpiredBlacklists.run(now).changes
    const mutes = stmts.clearExpiredChatMutes.run(now, now).changes
    return { expiredBlacklists: bl, expiredMutes: mutes }
  },

  getContactsCount: () => {
    return stmts.getContactsCount.get()?.count || 0
  },

  getGroupsCount: () => {
    return stmts.getGroupsCount.get()?.count || 0
  },

  setGempaNotify: (chatJid, enabled) => {
    if (!chatJid) return
    const normalized = jidNormalizedUser(chatJid)
    stmts.upsertGempaSubscriber.run({
      chatJid: normalized,
      enabled: enabled ? 1 : 0,
      updatedAt: Date.now()
    })
  },

  getGempaNotify: (chatJid) => {
    if (!chatJid) return false
    const normalized = jidNormalizedUser(chatJid)
    const row = stmts.getGempaSubscriber.get(normalized)
    return Boolean(row && row.enabled === 1)
  },

  getGempaSubscribers: () => {
    const rows = stmts.listGempaSubscribers.all()
    return rows.map((r) => r.chatJid)
  },

  getLastGempaState: (key) => {
    const row = stmts.getGempaState.get(key)
    return row ? row.value : null
  },

  setLastGempaState: (key, value) => {
    stmts.setGempaState.run({
      key,
      value: String(value),
      updatedAt: Date.now()
    })
  },

  saveViewOnce: (id, payload) => {
    if (!id || !payload) return false
    const mediaType = payload.mediaType || 'image'
    const isText = mediaType === 'text'
    const data = isText
      ? Buffer.from(String(payload.text || ''), 'utf8')
      : payload.buffer

    if (!Buffer.isBuffer(data) || (isText && data.length === 0)) return false

    stmts.upsertViewOnce.run({
      id,
      chat: payload.chat || null,
      mediaType,
      mimetype: payload.mimetype || (isText ? 'text/plain' : null),
      caption: isText ? String(payload.text || '') : (payload.caption || ''),
      sender: payload.sender || null,
      data,
      cachedAt: Date.now()
    })
    return true
  },

  getViewOnce: (id) => {
    if (!id) return null
    const row = stmts.getViewOnce.get(id)
    if (!row?.data) return null
    if (row.mediaType === 'text') {
      return {
        mediaType: 'text',
        text: row.caption || Buffer.from(row.data).toString('utf8'),
        mimetype: row.mimetype || 'text/plain',
        sender: row.sender,
        chat: row.chat,
        cachedAt: row.cachedAt
      }
    }
    return {
      buffer: Buffer.from(row.data),
      mediaType: row.mediaType,
      mimetype: row.mimetype,
      caption: row.caption || '',
      sender: row.sender,
      chat: row.chat,
      cachedAt: row.cachedAt
    }
  },

  pruneViewOnce: (maxAgeMs = 24 * 60 * 60 * 1000) => {
    return stmts.deleteViewOnce.run(Date.now() - maxAgeMs).changes
  },

  saveCallLog: (entry) => {
    if (!entry?.callId) return null
    const now = Date.now()
    stmts.upsertCallLog.run({
      callId: String(entry.callId),
      callerJid: entry.callerJid || null,
      callerPn: entry.callerPn || null,
      callerName: entry.callerName || null,
      isVideo: entry.isVideo ? 1 : 0,
      isGroup: entry.isGroup ? 1 : 0,
      status: entry.status || 'unknown',
      reason: entry.reason || null,
      durationSec: Number(entry.durationSec) || 0,
      summary: entry.summary || '',
      rawJson: typeof entry.rawJson === 'string' ? entry.rawJson : JSON.stringify(entry.rawJson || {}),
      createdAt: entry.createdAt || now,
      updatedAt: now
    })
    stmts.pruneCallLogs.run(100)
    return stmts.getCallLogByCallId.get(String(entry.callId)) || null
  },

  getCallLogById: (id) => {
    if (!Number.isFinite(Number(id))) return null
    return stmts.getCallLogById.get(Number(id)) || null
  },

  getCallLogByCallId: (callId) => {
    if (!callId) return null
    return stmts.getCallLogByCallId.get(String(callId)) || null
  },

  getLatestCallLog: () => {
    return stmts.getLatestCallLog.get() || null
  },

  listCallLogs: (limit = 10) => {
    const safeLimit = Math.min(Math.max(Number(limit) || 10, 1), 50)
    return stmts.listCallLogs.all(safeLimit)
  },

  getCallLogsCount: () => {
    return stmts.countCallLogs.get()?.count || 0
  }
}

export default store