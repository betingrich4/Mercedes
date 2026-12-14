/**
 * @file utils/crmstore.js
 * SQLite WAL audit store for serialized protobuf messages, XML stanzas, and secret decryption.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { proto, jidNormalizedUser } from '@rexxhayanasi/elaina-baileys'

const dbPath = process.env.MERCEDES_CRM_DIR ? path.join(process.env.MERCEDES_CRM_DIR, 'crmdb.db') : './database/crmdb.db'

try {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true })
} catch (err) {
  console.error(`[FATAL] Failed to create CRM database directory at ${path.dirname(dbPath)}:`, err.message)
  process.exit(1)
}

const db = new Database(dbPath)

db.pragma('journal_mode = WAL')
db.pragma('synchronous = NORMAL')
db.pragma('busy_timeout = 5000')
db.pragma('temp_store = MEMORY')
db.pragma('cache_size = -32000')
db.pragma('mmap_size = 134217728')

db.exec(`
  CREATE TABLE IF NOT EXISTS messages (
    rowid INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL,
    chat TEXT NOT NULL,
    sender TEXT,
    timestamp INTEGER,
    data BLOB NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_messages_id ON messages(id);
  CREATE INDEX IF NOT EXISTS idx_messages_chat ON messages(chat);
  CREATE INDEX IF NOT EXISTS idx_messages_sender ON messages(sender);
  CREATE INDEX IF NOT EXISTS idx_messages_timestamp ON messages(timestamp);

  CREATE TABLE IF NOT EXISTS nodes (
    id TEXT NOT NULL,
    chat TEXT NOT NULL,
    data TEXT NOT NULL,
    created_at INTEGER DEFAULT (strftime('%s','now')),
    PRIMARY KEY(id, chat)
  );

  CREATE INDEX IF NOT EXISTS idx_nodes_chat ON nodes(chat);
  CREATE INDEX IF NOT EXISTS idx_nodes_id ON nodes(id);
`)

function serializeNode(value) {
  return JSON.stringify(value, (_, val) => {
    if (Buffer.isBuffer(val)) {
      return { type: 'Buffer', data: val.toString('base64') }
    }
    if (val instanceof Uint8Array) {
      return { type: 'Buffer', data: Buffer.from(val).toString('base64') }
    }
    return val
  })
}

function deserializeNode(value) {
  if (!value) return null
  return JSON.parse(value, (_, val) => {
    if (val && val.type === 'Buffer') {
      if (typeof val.data === 'string') return Buffer.from(val.data, 'base64')
      if (Array.isArray(val.data)) return Buffer.from(val.data)
    }
    return val
  })
}

const insertMessage = db.prepare(`
  INSERT INTO messages (id, chat, sender, timestamp, data)
  VALUES (?, ?, ?, ?, ?)
`)

const getMessage = db.prepare(`
  SELECT data FROM messages WHERE id = ? AND chat = ? ORDER BY rowid DESC LIMIT 1
`)

const getMessageById = db.prepare(`
  SELECT data FROM messages WHERE id = ? ORDER BY rowid DESC LIMIT 1
`)

const insertNodeStmt = db.prepare(`
  INSERT INTO nodes (id, chat, data) VALUES (?, ?, ?)
  ON CONFLICT(id, chat) DO UPDATE SET data = excluded.data, created_at = strftime('%s','now')
`)

const getNodeStmt = db.prepare(`
  SELECT data FROM nodes WHERE id = ? AND chat = ? ORDER BY created_at DESC LIMIT 1
`)

const getNodeByIdStmt = db.prepare(`
  SELECT data FROM nodes WHERE id = ? ORDER BY created_at DESC LIMIT 1
`)

/**
 * Encodes and inserts a single message protobuf payload into crmdb.
 */
export function saveMessage(message, chat) {
  if (!message || !chat) return false
  try {
    const id = message?.key?.id
    if (!id) return false

    const encoded = proto.WebMessageInfo.encode(message).finish()
    const sender = message.participant || message.key?.participant || message.key?.remoteJid || null

    insertMessage.run(
      id,
      chat,
      sender,
      Number(message.messageTimestamp || Math.floor(Date.now() / 1000)),
      Buffer.from(encoded)
    )
    return true
  } catch {
    return false
  }
}

/**
 * Loads and decodes a stored message protobuf payload by ID and optional chat JID.
 */
export function loadMessage(id, chat) {
  if (!id) return null
  try {
    const row = chat ? getMessage.get(id, chat) : getMessageById.get(id)
    if (!row?.data) return null
    return proto.WebMessageInfo.decode(row.data)
  } catch {
    return null
  }
}

/**
 * Loads and decodes the latest stored message matching a message ID across any chat.
 */
export function loadMessageById(id) {
  if (!id) return null
  try {
    const row = getMessageById.get(id)
    if (!row?.data) return null
    return proto.WebMessageInfo.decode(row.data)
  } catch {
    return null
  }
}

/**
 * Persists a serialized binary stanza node into crmdb.
 */
export function saveNode(id, chat, node) {
  if (!id || !chat || !node) return false
  try {
    insertNodeStmt.run(String(id), String(chat), serializeNode(node))
    return true
  } catch {
    return false
  }
}

/**
 * Retrieves and deserializes a stored stanza node by message ID and optional JID.
 */
export function loadNode(messageId, jid) {
  if (!messageId) return null
  try {
    let row = jid ? getNodeStmt.get(String(messageId), String(jid)) : null
    if (!row?.data) row = getNodeByIdStmt.get(String(messageId))
    if (!row?.data) return null
    return deserializeNode(row.data)
  } catch {
    return null
  }
}

/**
 * Updates or creates an additional message node entry with custom attributes and content.
 */
export function saveAdditionalNode(id, chat, content, attrs = {}) {
  if (!id || !chat) return false
  try {
    const existing = getNodeStmt.get(String(id), String(chat))
    if (existing?.data) {
      const node = deserializeNode(existing.data)
      if (node && typeof node === 'object') {
        node.content = content
        node.attrs = { ...node.attrs, ...attrs }
        insertNodeStmt.run(String(id), String(chat), serializeNode(node))
        return true
      }
    }
    insertNodeStmt.run(
      String(id),
      String(chat),
      serializeNode({
        tag: 'message',
        attrs: {
          id: String(id),
          from: String(chat),
          t: String(Math.floor(Date.now() / 1000)),
          type: 'text',
          ...attrs
        },
        content
      })
    )
    return true
  } catch {
    return false
  }
}

if (!global.__crmStoreBoundConns) {
  global.__crmStoreBoundConns = new WeakSet()
}

const deleteOldMessagesStmt = db.prepare(`DELETE FROM messages WHERE timestamp < ?`)
const deleteOldNodesStmt = db.prepare(`DELETE FROM nodes WHERE created_at < ?`)

/**
 * Deletes stale messages and nodes older than `maxAgeDays` and checkpoints the WAL file.
 */
export function pruneOldRecords(maxAgeDays = 7) {
  const cutoffSec = Math.floor(Date.now() / 1000) - Math.max(1, Number(maxAgeDays) || 7) * 86400
  try {
    const msgs = deleteOldMessagesStmt.run(cutoffSec).changes
    const nodes = deleteOldNodesStmt.run(cutoffSec).changes
    if (msgs > 0 || nodes > 0) {
      try { db.pragma('wal_checkpoint(PASSIVE)') } catch {}
    }
    return { deletedMessages: msgs, deletedNodes: nodes }
  } catch {
    return { deletedMessages: 0, deletedNodes: 0 }
  }
}

const saveMessagesBatchTx = db.transaction((list) => {
  for (const message of list) {
    if (!message?.key?.id || !message?.message) continue
    const chat = message.key.remoteJid
    if (!chat || chat === 'status@broadcast') continue
    const keys = Object.keys(message.message)
    if (
      keys.length > 0 &&
      keys.every((k) => k === 'protocolMessage' || k === 'reactionMessage' || k === 'messageContextInfo')
    ) {
      continue
    }
    saveMessage(message, chat)
  }
})

/**
 * Binds `messages.upsert` listeners once per socket instance using transactional batch writes.
 */
export function bind(conn) {
  if (!conn) return conn
  if (global.__crmStoreBoundConns.has(conn)) return conn

  global.__crmStoreBoundConns.add(conn)

  conn.ev.on('messages.upsert', ({ messages }) => {
    if (!Array.isArray(messages) || messages.length === 0) return
    try {
      saveMessagesBatchTx(messages)
    } catch {}
  })

  return conn
}

const SECRET_CONTEXT = {
  EVENT_EDIT: 'Event Edit',
  MESSAGE_EDIT: 'Message Edit',
  POLL_EDIT: 'Poll Edit',
  POLL_ADD_OPTION: 'Poll Edit'
}

function secretEncTypeName(value) {
  if (typeof value === 'string') return value
  return proto.Message?.SecretEncryptedMessage?.SecretEncType?.[value] ?? value
}

function findMessageSecret(node, depth = 0, maxDepth = 12) {
  if (!node || typeof node !== 'object' || depth > maxDepth) return null
  if (node.messageContextInfo?.messageSecret) return node.messageContextInfo.messageSecret
  for (const value of Object.values(node)) {
    if (value && typeof value === 'object') {
      const found = findMessageSecret(value, depth + 1, maxDepth)
      if (found) return found
    }
  }
  return null
}

function loadTargetSecret(chat, targetKey) {
  try {
    const row = loadMessage(targetKey.id, chat)
    if (!row) return null

    const normalized = proto.WebMessageInfo.toObject(proto.WebMessageInfo.fromObject(row), {
      enums: Number,
      longs: Number,
      bytes: String,
      defaults: false
    })

    const secretB64 = findMessageSecret(normalized.message)
    if (!secretB64) return null

    const key = normalized.key || {}
    const senderJid = key.participant || targetKey.participant || key.remoteJid || targetKey.remoteJid
    if (!senderJid) return null

    return { messageSecret: Buffer.from(secretB64, 'base64'), senderJid }
  } catch {
    return null
  }
}

/**
 * Decrypts SecretEncryptedMessage envelopes using stored message secrets via HKDF + AES-256-GCM.
 */
export function decryptSecretEnvelope(msg, chat) {
  try {
    const secret = msg?.message?.secretEncryptedMessage
    if (!secret) return msg

    const type = secretEncTypeName(secret.secretEncType)
    const context = SECRET_CONTEXT[type]
    if (!context) return msg

    const targetKey = secret.targetMessageKey
    const targetId = targetKey?.id
    if (!targetId || !secret.encPayload || !secret.encIv) return msg

    const target = loadTargetSecret(chat, targetKey)
    if (!target?.messageSecret || target.messageSecret.length !== 32) return msg

    const senderJid = target.senderJid
    const info = Buffer.concat([
      Buffer.from(targetId, 'utf8'),
      Buffer.from(senderJid, 'utf8'),
      Buffer.from(senderJid, 'utf8'),
      Buffer.from(context, 'utf8')
    ])

    const key = crypto.hkdfSync('sha256', target.messageSecret, Buffer.alloc(0), info, 32)
    const encPayload = Buffer.from(secret.encPayload, 'base64')
    const encIv = Buffer.from(secret.encIv, 'base64')
    if (encIv.length !== 12 || encPayload.length < 16) return msg

    const authTag = encPayload.subarray(-16)
    const ciphertext = encPayload.subarray(0, -16)

    const decipher = crypto.createDecipheriv('aes-256-gcm', Buffer.from(key), encIv)
    decipher.setAuthTag(authTag)

    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()])
    const decoded = proto.Message.decode(plaintext)
    const decrypted = proto.Message.toObject(decoded, { enums: Number, longs: Number, bytes: String, defaults: false })

    return { ...msg, message: decrypted }
  } catch {
    return msg
  }
}

/**
 * Truncates the WAL journal and closes the crmdb SQLite handle cleanly.
 */
export function close() {
  try {
    db.pragma('wal_checkpoint(TRUNCATE)')
  } catch {}
  try {
    db.close()
  } catch {}
}

export const crmstore = {
  db,
  saveMessage,
  loadMessage,
  loadMessageById,
  saveNode,
  loadNode,
  saveAdditionalNode,
  decryptSecretEnvelope,
  pruneOldRecords,
  bind,
  close
}

export default crmstore
