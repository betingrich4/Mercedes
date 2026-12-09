/**
 * @file plugins/owner/crm.js
 * Owner CRM debugging suite for Protobuf inspection, XML stanza extraction, and message replay.
 */

import { proto } from '@rexxhayanasi/elaina-baileys'
import crmstore from '../../utils/crmstore.js'

const ignoredTags = new Set(['device-identity', 'quality_control', 'enc', 'hsm', 'verified_name', 'multicast', 'reporting', 'unavailable', 'rcat'])
const ignoredAttributes = new Set(['id', 'from', 'to', 'participant', 'recipient', 'type', 'sts', 'verified_level', 'notify', 'addressing_mode', 'verified_name', 'participant_pn', 't', 'count'])
const VALID_FLAGS = new Set(['-raw', '-file', '-snip', '-nofilter'])

function loadBestNode(storeRef, messageId, chatId, msg) {
  if (!storeRef || !messageId) return null
  let node = storeRef.loadNode(messageId, chatId)
  if (node) return node

  const alternativeChats = [chatId, msg?.key?.remoteJid, msg?.key?.participant].filter(Boolean)
  for (const jid of [...new Set(alternativeChats)]) {
    if (jid === chatId) continue
    node = storeRef.loadNode(messageId, jid)
    if (node) return node
  }

  const raw = storeRef.loadNode(messageId)
  if (raw) return raw

  return null
}

function getNodeAttributes(node) {
  if (!node?.attrs || typeof node.attrs !== 'object' || Array.isArray(node.attrs)) return {}
  const attrs = { ...node.attrs }
  for (const key of ignoredAttributes) {
    delete attrs[key]
  }
  return attrs
}

function getNodeContent(node) {
  if (!node || !Array.isArray(node.content)) return []
  return node.content
}

function normalizeMessage(rmsg, chat) {
  const normalized = proto.WebMessageInfo.toObject(proto.WebMessageInfo.fromObject(rmsg), {
    enums: Number,
    longs: Number,
    bytes: String,
    defaults: false
  })
  return crmstore.decryptSecretEnvelope(normalized, chat)
}

function filterAdditionalNodes(nodes) {
  return (nodes || []).filter((v) => !ignoredTags.has(v?.tag))
}

function getRelayOptions(node = null) {
  const additionalAttributes = getNodeAttributes(node)
  const additionalNodes = filterAdditionalNodes(getNodeContent(node))
  const options = {}
  if (Object.keys(additionalAttributes).length) options.additionalAttributes = additionalAttributes
  if (additionalNodes.length) options.additionalNodes = additionalNodes
  return options
}

function stringify(obj) {
  return JSON.stringify(
    obj,
    (_, value) => {
      if (Buffer.isBuffer(value)) return value.toString('base64')
      if (value?.type === 'Buffer' && Array.isArray(value.data)) return Buffer.from(value.data).toString('base64')
      return value
    },
    2
  )
}

function indentBlock(str, level = 1) {
  const pad = '  '.repeat(level)
  return str.split('\n').map((line, i) => (i === 0 ? line : pad + line)).join('\n')
}

function stringifySnippet(obj) {
  const json = JSON.stringify(
    obj,
    (_, value) => {
      if (Buffer.isBuffer(value)) return value.toString('base64')
      if (value?.type === 'Buffer' && Array.isArray(value.data)) return Buffer.from(value.data).toString('base64')
      return value
    },
    2
  )
  return json.replace(/^(\s*)"([^"]+)":/gm, (_, indent, key) => `${indent}${key}:`)
}

function buildRelayScript(snippetMessage, options) {
  return `=> conn.relayMessage(\n  m.chat,\n  ${indentBlock(snippetMessage)},\n  ${indentBlock(options)}\n)`
}

function buildSendMessageScript(msg) {
  const m = msg.message || {}
  let content = {}

  if (m.conversation || m.extendedTextMessage?.text) {
    content = { text: m.conversation || m.extendedTextMessage.text }
  } else if (m.imageMessage) {
    content = { image: { url: 'https://example.com/image.jpg' }, caption: m.imageMessage.caption || '' }
  } else if (m.videoMessage) {
    content = { video: { url: 'https://example.com/video.mp4' }, caption: m.videoMessage.caption || '' }
  } else if (m.audioMessage) {
    content = { audio: { url: 'https://example.com/audio.mp3' }, ptt: Boolean(m.audioMessage.ptt) }
  } else if (m.stickerMessage) {
    content = { sticker: { url: 'https://example.com/sticker.webp' } }
  } else if (m.documentMessage) {
    content = { document: { url: 'https://example.com/file.pdf' }, fileName: m.documentMessage.fileName || 'file.pdf', mimetype: m.documentMessage.mimetype || 'application/pdf' }
  } else if (m.locationMessage) {
    content = { location: { degreesLatitude: m.locationMessage.degreesLatitude, degreesLongitude: m.locationMessage.degreesLongitude, name: m.locationMessage.name || '' } }
  } else if (m.contactMessage) {
    content = { contacts: { displayName: m.contactMessage.displayName, vcard: m.contactMessage.vcard } }
  } else {
    content = m
  }

  return `=> conn.sendMessage(m.chat, ${stringifySnippet(content)}, { quoted: m })`
}

function buildProtoInspectScript(msg) {
  const m = msg.message || {}
  const keys = Object.keys(m)
  const info = keys.map((k) => {
    const val = m[k]
    const valType = typeof val
    let detail = ''
    if (valType === 'object' && val !== null) {
      detail = `Objek dengan \`${Object.keys(val).length}\` field: \`${Object.keys(val).join('`, `')}\``
    } else {
      detail = `\`${String(val)}\``
    }
    return `- \`${k}\` (\`${valType}\`) : ${detail}`
  })
  return `*Inspeksi Skema Protobuf*\n\nField terdeteksi (\`${keys.length}\`):\n${info.join('\n')}`
}

function getLastChatRows(storeRef, m, limit) {
  return storeRef.db
    .prepare(
      `SELECT rowid, id, chat, sender, timestamp, data FROM messages WHERE chat = ? ORDER BY timestamp DESC, rowid DESC LIMIT ?`
    )
    .all(m.chat, limit)
    .reverse()
}

function formatTimestamp(timestamp) {
  if (!timestamp) return '--:--:--'
  const date = new Date(Number(timestamp) * 1000)
  if (Number.isNaN(date.getTime())) return '--:--:--'
  return new Intl.DateTimeFormat('id-ID', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
    timeZone: 'Asia/Jakarta'
  }).format(date)
}

function formatLastChat(rows) {
  const lines = [`╭──⇒ *Riwayat Chat Terakhir (${rows.length} Pesan)*`, '│']

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    const decoded = row?.data ? proto.WebMessageInfo.decode(row.data) : null
    const message = decoded ? proto.WebMessageInfo.toObject(decoded, { enums: Number, longs: Number, bytes: String, defaults: false }) : null

    const type = Object.keys(message?.message || {})[0] || '-'
    const sender = row.sender ? row.sender.split('@')[0] : 'Tidak diketahui'
    const textPreview = message?.message?.conversation || message?.message?.extendedTextMessage?.text || type

    lines.push(`│ ⇒ \`${String(i + 1).padStart(2, '0')}\` \`${formatTimestamp(row.timestamp)}\` \`${sender}\``)
    lines.push(`│   \`${type}\` | \`#${row.rowid}\``)
    lines.push(`│   ${String(textPreview).replace(/\n/g, ' ').slice(0, 100)}`)
    if (i !== rows.length - 1) lines.push('│')
  }

  lines.push('│')
  lines.push(`╰────────────⇒ \`${rows[0]?.chat || '-'}\``)
  return lines.join('\n')
}

const handler = async (m, { conn, text, command, usedPrefix }) => {
  const args = String(text || '').trim().split(/\s+/).filter(Boolean)

  // Subcommand: list recent CRM-recorded messages with #rowid handles.
  if (command === 'lastchat') {
    if (args[0] && !/^\d+$/.test(args[0])) {
      return await m.reply(
        `*Jumlah Pesan Tidak Valid*\n\n` +
        `Masukkan angka bulat antara \`1\` hingga \`100\`.\n\n` +
        `*Contoh:*\n` +
        `\`${usedPrefix}${command} 15\``
      )
    }

    const parsed = Number(args[0] || 10)
    const limit = Math.min(Math.max(Number.isFinite(parsed) ? parsed : 10, 1), 100)
    const rows = getLastChatRows(crmstore, m, limit)

    if (!rows.length) {
      return await m.reply(
        `*Riwayat Chat Kosong*\n\n` +
        `Belum ada pesan yang tersimpan pada database CRM untuk chat ini.`
      )
    }
    return await m.reply(formatLastChat(rows))
  }

  // 2. Validate: reject unknown dash-prefixed flags.
  const unknownFlags = args.filter((tok) => tok.startsWith('-') && !VALID_FLAGS.has(tok.toLowerCase()))
  if (unknownFlags.length > 0) {
    return await m.reply(
      `*Flag Tidak Valid*\n\n` +
      `Flag \`${unknownFlags.join('`, `')}\` tidak dikenali.\n\n` +
      `*Flag Tersedia:*\n` +
      `- \`-raw\` : Ekspor JSON mentah lengkap\n` +
      `- \`-file\` : Kirim output sebagai berkas dokumen\n` +
      `- \`-snip\` : Kembalikan output sebagai potongan kode\n` +
      `- \`-nofilter\` : Pertahankan seluruh node stanza tanpa filter`
    )
  }

  const nonFlagArgs = args.filter((tok) => !tok.startsWith('-'))
  const rowMatch = nonFlagArgs[0]?.match(/^#(\d+)$/)

  if (nonFlagArgs[0] && !rowMatch) {
    return await m.reply(
      `*Argumen Target Tidak Valid*\n\n` +
      `Argumen \`${nonFlagArgs[0]}\` tidak valid.\n` +
      `Gunakan nomor baris dengan awalan \`#\` (mis. \`#12\`) atau balas pesan secara langsung.\n\n` +
      `*Contoh:*\n` +
      `- \`${usedPrefix}${command} #12\`\n` +
      `- Balas pesan dengan \`${usedPrefix}${command}\``
    )
  }

  const rowid = rowMatch ? Number(rowMatch[1]) : null

  let chatId
  let targetId
  let msgSource
  let rmsg

  if (rowid !== null) {
    const row = crmstore.db.prepare(`SELECT rowid, id, chat, sender, timestamp, data FROM messages WHERE rowid = ? LIMIT 1`).get(rowid)
    if (!row) {
      return await m.reply(
        `*Pesan Tidak Ditemukan*\n\n` +
        `Tidak ada pesan yang tersimpan dengan rowid \`#${rowid}\`.`
      )
    }
    rmsg = proto.WebMessageInfo.toObject(proto.WebMessageInfo.decode(row.data), { enums: Number, longs: Number, bytes: String, defaults: false })
    chatId = row.chat
    targetId = row.id
    msgSource = `rowid:#${rowid}`
  } else {
    // 1. Guard: display CRM debug guide when neither #rowid nor quoted message is given.
    if (!m.quoted) {
      return await m.reply(
        `*CRM Debug Suite*\n\n` +
        `Inspeksi payload Protobuf, node stanza XML, dan buat kode relay dari pesan WhatsApp.\n\n` +
        `*Perintah Tersedia:*\n` +
        `- \`${usedPrefix}crm\` : Buat kode \`conn.relayMessage\`\n` +
        `- \`${usedPrefix}fn\` : Buat kode \`conn.sendMessage\`\n` +
        `- \`${usedPrefix}crm2\` : Kirim berkas script + cuplikan kode\n` +
        `- \`${usedPrefix}insp\` : Inspeksi struktur JSON payload lengkap\n` +
        `- \`${usedPrefix}proto\` : Inspeksi daftar field Protobuf\n` +
        `- \`${usedPrefix}adn\` : Ekstrak \`additionalNodes\` stanza XML\n` +
        `- \`${usedPrefix}relay\` : Kirim ulang payload pesan secara langsung\n` +
        `- \`${usedPrefix}lastchat [jumlah]\` : Lihat riwayat chat beserta \`#rowid\`\n\n` +
        `*Flag Opsional:*\n` +
        `- \`-raw\`, \`-file\`, \`-snip\`, \`-nofilter\`\n\n` +
        `*Contoh:*\n` +
        `- Balas pesan dengan \`${usedPrefix}${command}\`\n` +
        `- \`${usedPrefix}${command} #12\``
      )
    }

    chatId = m.quoted.chat || m.chat
    targetId = m.quoted.id
    rmsg = crmstore.loadMessage(targetId, chatId) || m.quoted?.fakeObj
    msgSource = 'quotedObj'
  }

  const msg = rmsg ? normalizeMessage(rmsg, chatId) : null
  if (!msg?.message) {
    return await m.reply(
      `*Payload Pesan Tidak Valid*\n\n` +
      `Pesan target tidak memiliki struktur Protobuf yang dapat dibaca.`
    )
  }

  // 3. Work & 4. Deliver: resolve stanza nodes, format payload scripts, and dispatch requested view.
  const messageId = msg.key?.id || targetId
  const rawNode = loadBestNode(crmstore, messageId, chatId, msg)
  const nodeAttrs = getNodeAttributes(rawNode)
  const nodeContent = getNodeContent(rawNode)
  const type = Object.keys(msg.message).find((v) => !['messageContextInfo', 'senderKeyDistributionMessage'].includes(v)) || 'unknown'
  const additionalNodes = filterAdditionalNodes(nodeContent)
  const relayOptions = getRelayOptions(rawNode)
  const wantFile = args.some((tok) => tok.toLowerCase() === '-file')
  const noFilter = args.some((tok) => tok.toLowerCase() === '-nofilter')

  if (command === 'relay') {
    const newParentId = await conn.relayMessage(m.chat, structuredClone(msg.message), relayOptions)
    return await m.reply(
      `*Pesan Berhasil Di-Relay*\n\n` +
      `- ID Pesan Baru : \`${newParentId}\`\n` +
      `- Tipe : \`${type}\``
    )
  }

  const snippetMessage = stringifySnippet(msg.message)
  const relayCode = buildRelayScript(snippetMessage, stringifySnippet(relayOptions))
  const fnCode = buildSendMessageScript(msg)
  const protoReport = buildProtoInspectScript(msg)

  const metadata =
    `- Tipe : \`${type}\`\n` +
    `- Sumber : \`${msgSource || '-'}\`\n` +
    `- Chat : \`${chatId}\`\n` +
    `- ID : \`${messageId}\`\n` +
    `- Pengirim : \`${(msg.key?.participant || msg.key?.remoteJid || '-').split('@')[0]}\`\n` +
    `- Tag Node : \`${rawNode?.tag || '-'}\`\n` +
    `- Atribut : \`${Object.keys(nodeAttrs).length}\``

  if (command === 'fn') {
    if (wantFile) {
      return await conn.sendMessage(
        m.chat,
        { document: Buffer.from(fnCode), fileName: `${type}_sendMessage.js`, mimetype: 'application/javascript', caption: `*Cuplikan SendMessage*\n\n${metadata}` },
        { quoted: m }
      )
    }
    return await m.reply(`*Cuplikan SendMessage*\n\n${metadata}\n\n\`\`\`js\n${fnCode}\n\`\`\``)
  }

  if (command === 'proto') {
    return await m.reply(`${protoReport}\n\n*Metadata:*\n${metadata}`)
  }

  if (command === 'insp') {
    const rawPayload = { message: msg, node: rawNode, additionalAttributes: nodeAttrs, additionalNodes }
    const jsonStr = stringify(rawPayload)

    if (wantFile) {
      return await conn.sendMessage(
        m.chat,
        { document: Buffer.from(jsonStr), fileName: `${type}.json`, mimetype: 'application/json', caption: `*Inspeksi Payload Pesan*\n\n${metadata}` },
        { quoted: m }
      )
    }
    return await m.reply(`*Inspeksi Payload Pesan*\n\n${metadata}\n\n\`\`\`json\n${jsonStr.slice(0, 3500)}\n\`\`\``)
  }

  if (command === 'adn') {
    const adn = noFilter ? nodeContent : additionalNodes
    if (!adn.length) {
      return await m.reply(
        `*Tidak Ada Additional Nodes*\n\n` +
        `Tidak ada node stanza XML yang terekam untuk pesan \`${messageId}\`.`
      )
    }
    const adnStr = stringifySnippet(adn)
    if (wantFile) {
      return await conn.sendMessage(
        m.chat,
        { document: Buffer.from(adnStr), fileName: 'additionalNodes.json', mimetype: 'application/json', caption: `*Stanza AdditionalNodes*\n\n${metadata}` },
        { quoted: m }
      )
    }
    return await m.reply(`*Stanza AdditionalNodes*\n\n${metadata}\n\n\`\`\`json\n${adnStr.slice(0, 3500)}\n\`\`\``)
  }

  if (command === 'crm2') {
    const caption =
      `*Inspeksi Pesan CRM*\n\n` +
      `${metadata}\n\n` +
      `*Cuplikan Relay:*\n\`\`\`js\n${relayCode}\n\`\`\`\n\n` +
      `*Cuplikan SendMessage:*\n\`\`\`js\n${fnCode}\n\`\`\``

    return await conn.sendMessage(
      m.chat,
      {
        document: Buffer.from(relayCode),
        fileName: `${type}_relay.js`,
        mimetype: 'application/javascript',
        caption
      },
      { quoted: m }
    )
  }

  if (wantFile) {
    return await conn.sendMessage(
      m.chat,
      { document: Buffer.from(relayCode), fileName: `${type}.js`, mimetype: 'application/javascript', caption: `*Output Script Relay*\n\n${metadata}` },
      { quoted: m }
    )
  }

  return await m.reply(`*Output Script Relay*\n\n${metadata}\n\n\`\`\`js\n${relayCode}\n\`\`\``)
}

handler.help = ['crm', 'crm2', 'insp', 'adn', 'relay', 'lastchat', 'fn', 'proto']
handler.tags = ['owner']
handler.command = ['crm', 'crm2', 'insp', 'adn', 'relay', 'lastchat', 'fn', 'proto']
handler.owner = true

export default handler
