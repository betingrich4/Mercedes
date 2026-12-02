import Database from 'better-sqlite3'
import fs from 'node:fs'
import path from 'node:path'
import {
  useSqliteAuthState,
  jidNormalizedUser
} from '@rexxhayanasi/elaina-baileys'

// ─── ENSURE TARGET DIRECTORY EXISTS ──────────────────────────────────────────
const DB_DIR = './database/session'
if (!fs.existsSync(DB_DIR)) {
  fs.mkdirSync(DB_DIR, { recursive: true })
}

const DB_PATH = path.join(DB_DIR, 'session.db')

// ─── INITIALIZE SQLITE DATABASE (TUNED WAL MODE FOR HIGH CONCURRENCY) ─────────
const db = new Database(DB_PATH)
db.pragma('journal_mode = WAL')
db.pragma('synchronous = NORMAL')
db.pragma('busy_timeout = 5000')
db.pragma('temp_store = MEMORY')
db.pragma('cache_size = -64000')
db.pragma('mmap_size = 268435456')

// ─── DDL: SCHEMA DEFINITIONS ──────────────────────────────────────────────────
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

  CREATE INDEX IF NOT EXISTS idx_messages_id ON messages(id);
  CREATE INDEX IF NOT EXISTS idx_messages_timestamp ON messages(timestamp);
  CREATE INDEX IF NOT EXISTS idx_processed_at ON processed_messages(processedAt);
  CREATE INDEX IF NOT EXISTS idx_call_logs_created ON call_logs(createdAt);
`)

// ─── PREPARED STATEMENTS ──────────────────────────────────────────────────────
const stmts = {
  upsertContact: db.prepare(`
    INSERT INTO contacts (jid, name, notify, phone, updatedAt)
    VALUES (@jid, @name, @notify, @phone, @updatedAt)
    ON CONFLICT(jid) DO UPDATE SET
      name = coalesce(excluded.name, contacts.name),
      notify = coalesce(excluded.notify, contacts.notify),
      phone = coalesce(excluded.phone, contacts.phone),
      updatedAt = excluded.updatedAt
  `),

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
  getPnFromLid: db.prepare(`SELECT pn FROM lid_mappings WHERE lid = ? LIMIT 1`),
  getLidFromPn: db.prepare(`SELECT lid FROM lid_mappings WHERE pn = ? LIMIT 1`),

  registerUser: db.prepare(`
    INSERT INTO users (jid, name, age, registeredAt, warnedAt)
    VALUES (@jid, @name, @age, @registeredAt, @warnedAt)
    ON CONFLICT(jid) DO UPDATE SET
      name = excluded.name,
      age = excluded.age,
      registeredAt = excluded.registeredAt
  `),

  getUser: db.prepare(`SELECT * FROM users WHERE jid = ? LIMIT 1`),
  getUsersCount: db.prepare(`SELECT COUNT(*) as count FROM users`),
  setWarnedTime: db.prepare(`
    INSERT INTO users (jid, name, age, registeredAt, warnedAt)
    VALUES (?, NULL, NULL, NULL, ?)
    ON CONFLICT(jid) DO UPDATE SET warnedAt = excluded.warnedAt
  `),

  addBlacklist: db.prepare(`
    INSERT INTO blacklist (targetJid, type, reason, blacklistedAt, expiresAt)
    VALUES (@targetJid, @type, @reason, @blacklistedAt, @expiresAt)
    ON CONFLICT(targetJid) DO UPDATE SET
      type = excluded.type,
      reason = excluded.reason,
      blacklistedAt = excluded.blacklistedAt,
      expiresAt = excluded.expiresAt
  `),

  removeBlacklist: db.prepare(`DELETE FROM blacklist WHERE targetJid = ?`),
  getBlacklist: db.prepare(`SELECT * FROM blacklist WHERE targetJid = ? LIMIT 1`),
  listBlacklists: db.prepare(`SELECT * FROM blacklist ORDER BY blacklistedAt DESC`),
  getBlacklistCount: db.prepare(`SELECT COUNT(*) as count FROM blacklist`),
  getContactsCount: db.prepare(`SELECT COUNT(*) as count FROM contacts`),
  getGroupsCount: db.prepare(`SELECT COUNT(*) as count FROM groups`),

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

// ─── RETRY COUNTER CACHE (BAILEYS BUFFER GUARD) ──────────────────────────────
const msgRetryMap = new Map()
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

// ─── PERSISTENT MESSAGE DEDUPLICATION (RAM + SQLITE) ─────────────────────────
// Survives bot restarts and unstable-network reconnects so previously executed
// commands are never re-processed when WhatsApp replays queued stanzas.
const processedMsgSet = new Set()
const MAX_PROCESSED_KEYS = 5000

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

export function pruneProcessedMessages(maxAgeMs = 7 * 24 * 60 * 60 * 1000) {
  try {
    return stmts.deleteOldProcessedMsgs.run(Date.now() - maxAgeMs).changes
  } catch {
    return 0
  }
}

// ─── STORE CONTROLLER ─────────────────────────────────────────────────────────
export const store = {
  db,
  msgRetryCounterCache,
  isMessageProcessed,
  markMessageProcessed,
  pruneProcessedMessages,

  // 1. Session Storage via Elaina-Baileys built-in SQLite engine
  getAuthState: async () => {
    return await useSqliteAuthState({ database: db })
  },

  // Auto-prune expired messages safely WITHOUT touching live Signal pre-keys.
  // Deleting pre-keys mid-session breaks Signal decryption and triggers status 500 badSession disconnects.
  pruneSessionKeys: async () => {
    try {
      const threeDaysAgo = Math.floor(Date.now() / 1000) - (3 * 24 * 60 * 60)
      db.prepare('DELETE FROM messages WHERE timestamp < ?').run(threeDaysAgo)
    } catch {
      // Ignore background pruning errors
    }
  },

  close: () => {
    try {
      db.pragma('wal_checkpoint(TRUNCATE)')
    } catch {}
    try {
      db.close()
    } catch {}
  },

  // 2. Bind Socket Events to SQLite tables
  bind: (ev) => {
    ev.on('contacts.upsert', (contacts) => {
      const now = Date.now()
      const tx = db.transaction((items) => {
        for (const c of items) {
          const jid = jidNormalizedUser(c.id)
          const phone = jid.endsWith('@s.whatsapp.net') ? jid.split('@')[0] : null
          stmts.upsertContact.run({
            jid,
            name: c.name || null,
            notify: c.notify || null,
            phone,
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
          const jid = jidNormalizedUser(c.id)
          const phone = jid.endsWith('@s.whatsapp.net') ? jid.split('@')[0] : null
          stmts.upsertContact.run({
            jid,
            name: c.name || null,
            notify: c.notify || null,
            phone,
            updatedAt: now
          })
        }
      })
      tx(updates)
    })

    ev.on('lid-mapping.update', ({ lid, pn }) => {
      stmts.upsertLid.run({
        lid: jidNormalizedUser(lid),
        pn: jidNormalizedUser(pn),
        updatedAt: Date.now()
      })
    })

    ev.on('messages.upsert', ({ messages }) => {
      if (!Array.isArray(messages) || messages.length === 0) return
      const tx = db.transaction((list) => {
        for (const m of list) {
          if (!m.message) continue
          // Skip high-frequency protocol/reaction noise to cut SQLite WAL write load in half.
          const keys = Object.keys(m.message)
          if (
            keys.length > 0 &&
            keys.every((k) => k === 'protocolMessage' || k === 'reactionMessage' || k === 'messageContextInfo')
          ) {
            continue
          }
          stmts.insertMessage.run({
            id: m.key.id,
            remoteJid: m.key.remoteJid,
            participant: m.key.participant || null,
            fromMe: m.key.fromMe ? 1 : 0,
            message: JSON.stringify(m.message),
            timestamp: Number(m.messageTimestamp || Math.floor(Date.now() / 1000))
          })
        }
      })
      tx(messages)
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
      }
    })
  },

  // 3. Methods for reading data
  loadMessage: async (remoteJid, id) => {
    try {
      const row = stmts.getMessage.get(remoteJid, id)
      return row ? JSON.parse(row.message) : undefined
    } catch {
      return undefined
    }
  },

  loadMessageById: async (id) => {
    try {
      if (!id) return undefined
      const row = stmts.getMessageById.get(id)
      return row ? JSON.parse(row.message) : undefined
    } catch {
      return undefined
    }
  },

  getName: (jid) => {
    if (!jid) return 'Anonymous'
    const normalized = jidNormalizedUser(jid)
    const contact = stmts.getContact.get(normalized)
    return contact?.name || contact?.notify || contact?.phone || 'Anonymous'
  },

  getPn: (lid) => {
    const row = stmts.getPnFromLid.get(jidNormalizedUser(lid))
    return row?.pn || null
  },

  getLid: (pn) => {
    const row = stmts.getLidFromPn.get(jidNormalizedUser(pn))
    return row?.lid || null
  },

  getGroupMetadata: (groupId) => {
    const row = stmts.getGroup.get(groupId)
    return row ? JSON.parse(row.metadata) : null
  },

  saveGroupMetadata: (groupId, metadata) => {
    if (!groupId || !metadata) return
    try {
      stmts.upsertGroup.run({
        id: groupId,
        subject: metadata.subject || 'Unknown Group',
        metadata: JSON.stringify(metadata),
        updatedAt: Date.now()
      })
    } catch {}
  },

  // 4. User Management Methods
  registerUser: (jid, name, age) => {
    const normalized = jidNormalizedUser(jid)
    stmts.registerUser.run({
      jid: normalized,
      name: name || 'User',
      age: Number(age) || 0,
      registeredAt: Date.now(),
      warnedAt: null
    })
  },

  getUser: (jid) => {
    if (!jid) return null
    const normalized = jidNormalizedUser(jid)
    return stmts.getUser.get(normalized) || null
  },

  getUsersCount: () => {
    return stmts.getUsersCount.get()?.count || 0
  },

  setUserWarnedTime: (jid, timestamp) => {
    if (!jid) return
    const normalized = jidNormalizedUser(jid)
    stmts.setWarnedTime.run(normalized, timestamp)
  },

  getUserWarnedTime: (jid) => {
    if (!jid) return null
    const normalized = jidNormalizedUser(jid)
    const user = stmts.getUser.get(normalized)
    return user?.warnedAt || null
  },

  // 5. Blacklist Management Methods
  addBlacklist: (targetJid, type, reason, durationMs = 0) => {
    const normalized = jidNormalizedUser(targetJid)
    const now = Date.now()
    const expiresAt = durationMs > 0 ? now + durationMs : 0
    stmts.addBlacklist.run({
      targetJid: normalized,
      type: type || 'user',
      reason: reason || 'No reason specified',
      blacklistedAt: now,
      expiresAt
    })
  },

  removeBlacklist: (targetJid) => {
    if (!targetJid) return false
    const normalized = jidNormalizedUser(targetJid)
    const res = stmts.removeBlacklist.run(normalized)
    return res.changes > 0
  },

  getBlacklist: (targetJid) => {
    if (!targetJid) return null
    const normalized = jidNormalizedUser(targetJid)
    const row = stmts.getBlacklist.get(normalized)
    if (!row) return null

    if (row.expiresAt > 0 && Date.now() > row.expiresAt) {
      stmts.removeBlacklist.run(normalized)
      return null
    }

    return row
  },

  listBlacklists: () => {
    const rows = stmts.listBlacklists.all()
    const now = Date.now()
    const active = []
    for (const row of rows) {
      if (row.expiresAt > 0 && now > row.expiresAt) {
        stmts.removeBlacklist.run(row.targetJid)
      } else {
        active.push(row)
      }
    }
    return active
  },

  getBlacklistCount: () => {
    return stmts.getBlacklistCount.get()?.count || 0
  },

  getContactsCount: () => {
    return stmts.getContactsCount.get()?.count || 0
  },

  getGroupsCount: () => {
    return stmts.getGroupsCount.get()?.count || 0
  },

  // 6. BMKG Gempa Realtime Alert Subsystem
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

  // 7. Persistent View-Once Cache (supports text, image, video, audio, ptv, document, sticker)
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

  // 8. Forensic Call Debug Logs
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