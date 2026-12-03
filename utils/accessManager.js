import fs from 'node:fs'
import { jidNormalizedUser, areJidsSameUser } from '@rexxhayanasi/elaina-baileys'
import store from './store.js'
import { getConfig, invalidateConfigCache } from './myfunction.js'

const CONFIG_PATH = './config.json'

export function isDefaultGroupBlacklistEnabled() {
  const cfg = getConfig()
  return cfg.defaultGroupBlacklist !== false
}

export function setDefaultGroupBlacklistEnabled(enabled) {
  const raw = fs.existsSync(CONFIG_PATH) ? JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) : {}
  raw.defaultGroupBlacklist = Boolean(enabled)
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(raw, null, 2) + '\n', 'utf8')
  invalidateConfigCache()
  return raw.defaultGroupBlacklist
}

export function blacklistTarget(identity, type, reason, durationMs = 0, blacklistedBy = null) {
  const effectiveType = identity.isGroup ? 'chat' : (type || 'user')
  const result = store.addBlacklist(identity.primaryJid, effectiveType, reason, durationMs, {
    altJid: identity.altJid,
    targetName: identity.name,
    blacklistedBy
  })
  // Permanent blacklist on a group also revokes any previous explicit whitelist.
  if (identity.isGroup && (!durationMs || durationMs <= 0)) {
    store.setChatWhitelist(identity.primaryJid, false, {
      type: 'group',
      name: identity.name
    })
  }
  return result
}

export function unblacklistTarget(identity) {
  const removal = store.removeBlacklistEntry(identity.primaryJid, identity.altJid)
  const defaultGroupMode = isDefaultGroupBlacklistEnabled()

  if (identity.isGroup && defaultGroupMode) {
    const wasWhitelisted = store.isChatWhitelisted(identity.primaryJid)
    store.setChatWhitelist(identity.primaryJid, true, {
      type: 'group',
      name: identity.name
    })
    return {
      changed: removal.removed || !wasWhitelisted,
      removedExplicit: removal.removed,
      whitelistedNow: true,
      alreadyAllowed: !removal.removed && wasWhitelisted,
      entry: removal.entry
    }
  }

  return {
    changed: removal.removed,
    removedExplicit: removal.removed,
    whitelistedNow: false,
    alreadyAllowed: false,
    entry: removal.entry
  }
}

export const MAX_DURATION_MS = 3650 * 24 * 60 * 60 * 1000 // 10 tahun
export const PERMANENT_KEYWORDS = new Set(['0', 'perm', 'permanent', 'permanen'])
export const CURRENT_CHAT_KEYWORDS = new Set(['here', 'sini', 'this', 'ini'])

const COMPOUND_DURATION_FULL_RE = /^(?:\d+[smhdw])+$/i
const COMPOUND_DURATION_PART_RE = /(\d+)([smhdw])/gi
const UNIT_MS = {
  s: 1000,
  m: 60 * 1000,
  h: 60 * 60 * 1000,
  d: 24 * 60 * 60 * 1000,
  w: 7 * 24 * 60 * 60 * 1000
}

// ─── DURATION PARSING & FORMATTING ────────────────────────────────────────────
export function parseDuration(raw) {
  if (!raw || !String(raw).trim()) {
    return { ok: true, ms: 0, isPermanent: true }
  }

  const clean = String(raw).trim().toLowerCase()
  if (PERMANENT_KEYWORDS.has(clean)) {
    return { ok: true, ms: 0, isPermanent: true }
  }

  if (!COMPOUND_DURATION_FULL_RE.test(clean)) {
    return { ok: false, reason: 'format', raw }
  }

  const seenUnits = new Set()
  let totalMs = 0
  let match = null
  COMPOUND_DURATION_PART_RE.lastIndex = 0

  while ((match = COMPOUND_DURATION_PART_RE.exec(clean)) !== null) {
    const val = Number.parseInt(match[1], 10)
    const unit = match[2].toLowerCase()
    if (!Number.isFinite(val) || val <= 0 || seenUnits.has(unit)) {
      return { ok: false, reason: 'format', raw }
    }
    seenUnits.add(unit)
    totalMs += val * UNIT_MS[unit]
  }

  if (totalMs <= 0) {
    return { ok: false, reason: 'format', raw }
  }
  if (totalMs > MAX_DURATION_MS) {
    return { ok: false, reason: 'max_exceeded', raw, maxDays: 3650 }
  }

  return { ok: true, ms: totalMs, isPermanent: false }
}

export function isDurationToken(raw) {
  if (!raw) return false
  return parseDuration(raw).ok
}

export function formatDuration(ms) {
  if (!ms || ms <= 0) return 'Permanen'
  const totalSec = Math.floor(ms / 1000)
  const days = Math.floor(totalSec / 86400)
  const hours = Math.floor((totalSec % 86400) / 3600)
  const minutes = Math.floor((totalSec % 3600) / 60)
  const seconds = totalSec % 60

  const parts = []
  if (days > 0) parts.push(`${days} hari`)
  if (hours > 0) parts.push(`${hours} jam`)
  if (minutes > 0) parts.push(`${minutes} menit`)
  if (seconds > 0) parts.push(`${seconds} detik`)
  return parts.join(' ') || '< 1 detik'
}

export function formatRemaining(expiresAt) {
  if (!expiresAt || expiresAt <= 0) return 'Permanen'
  const diff = expiresAt - Date.now()
  if (diff <= 0) return 'Kedaluwarsa'
  return formatDuration(diff)
}

export function formatDateTimeId(ms) {
  if (!ms || ms <= 0) return '-'
  const d = new Date(ms)
  const formatted = new Intl.DateTimeFormat('id-ID', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).format(d)
  const offsetMin = d.getTimezoneOffset()
  const sign = offsetMin <= 0 ? '+' : '-'
  const hrs = Math.floor(Math.abs(offsetMin) / 60)
  return `${formatted} UTC${sign}${hrs}`
}

export function formatRelativeTimeId(ms) {
  if (!ms || ms <= 0) return 'Belum tercatat'
  const diff = Math.max(0, Date.now() - ms)
  if (diff < 60 * 1000) return 'Baru saja'
  const minutes = Math.floor(diff / (60 * 1000))
  if (minutes < 60) return `${minutes} menit lalu`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} jam lalu`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days} hari lalu`
  return formatDateTimeId(ms)
}

// ─── REGISTRATION VALIDATION (SHARED BY !register & !user add) ────────────────
export function validateRegistrationInput(rawText) {
  const clean = String(rawText || '').trim()
  if (!clean) {
    return { ok: false, code: 'empty' }
  }

  let name = ''
  let ageRaw = ''

  if (clean.includes('.')) {
    const dotIdx = clean.lastIndexOf('.')
    name = clean.slice(0, dotIdx).trim()
    ageRaw = clean.slice(dotIdx + 1).trim()
    if (!name || !ageRaw || ageRaw.includes('.')) {
      return { ok: false, code: 'format' }
    }
  } else {
    const tokens = clean.split(/\s+/)
    if (tokens.length !== 2) {
      return { ok: false, code: 'format' }
    }
    name = tokens[0].trim()
    ageRaw = tokens[1].trim()
  }

  if (/[\r\n\t]/.test(name)) {
    return { ok: false, code: 'format' }
  }
  if (name.length < 2 || name.length > 32) {
    return { ok: false, code: 'name_length', length: name.length }
  }
  if (!/^\d+$/.test(ageRaw)) {
    return { ok: false, code: 'age_format', name, ageRaw }
  }

  const age = Number.parseInt(ageRaw, 10)
  if (age < 5 || age > 100) {
    return { ok: false, code: 'age_range', name, age }
  }

  return { ok: true, name, age }
}

// ─── PHONE, JID & TARGET TOKEN PARSING ────────────────────────────────────────
export function normalizeJidSafe(jid) {
  if (!jid || typeof jid !== 'string') return ''
  const trimmed = jid.trim()
  if (!trimmed) return ''
  try {
    return jidNormalizedUser(trimmed)
  } catch {
    return trimmed
  }
}

export function normalizePhoneToJid(raw) {
  if (!raw || typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!/^[+\d][\d\s\-()]{5,22}$/.test(trimmed)) return null
  let digits = trimmed.replace(/[^0-9]/g, '')
  if (digits.startsWith('08') && digits.length >= 9 && digits.length <= 15) {
    digits = `62${digits.slice(1)}`
  }
  if (digits.length < 7 || digits.length > 15) return null
  return `${digits}@s.whatsapp.net`
}

export function parseTargetToken(token) {
  const clean = String(token || '').trim()
  if (!clean) return { kind: 'empty' }

  const lower = clean.toLowerCase()
  if (CURRENT_CHAT_KEYWORDS.has(lower)) {
    return { kind: 'current_chat', raw: clean }
  }

  const idxMatch = clean.match(/^#(\d+)$/)
  if (idxMatch) {
    const index = Number.parseInt(idxMatch[1], 10)
    if (!Number.isFinite(index) || index < 1) {
      return { kind: 'invalid_index', raw: clean }
    }
    return { kind: 'index', index, raw: clean }
  }

  if (clean.endsWith('@g.us')) {
    const norm = normalizeJidSafe(clean)
    if (!/^[\d-]+@g\.us$/.test(norm)) return { kind: 'invalid', raw: clean }
    return { kind: 'jid', jid: norm, type: 'chat', raw: clean }
  }

  if (clean.endsWith('@s.whatsapp.net') || clean.endsWith('@lid')) {
    const norm = normalizeJidSafe(clean)
    if (!/^\d+@(s\.whatsapp\.net|lid)$/.test(norm)) return { kind: 'invalid', raw: clean }
    return { kind: 'jid', jid: norm, type: 'user', raw: clean }
  }

  if (clean.startsWith('@') && clean.length >= 4 && clean.length <= 36) {
    const foundByUsername = store.findJidByUsername(clean)
    if (foundByUsername) {
      return { kind: 'jid', jid: foundByUsername, type: 'user', raw: clean }
    }
  }

  const phoneJid = normalizePhoneToJid(clean)
  if (phoneJid) {
    return { kind: 'jid', jid: phoneJid, type: 'user', raw: clean }
  }

  return { kind: 'invalid', raw: clean }
}

// ─── ASYNC PN <-> LID IDENTITY HYDRATION ──────────────────────────────────────
export async function resolveIdentity(sock, rawJid, extraAlt = null) {
  const inputJid = normalizeJidSafe(rawJid)
  const altNorm = normalizeJidSafe(extraAlt)

  if (!inputJid) {
    return {
      inputJid: '',
      primaryJid: '',
      pnJid: null,
      lidJid: null,
      altJid: null,
      aliases: [],
      phone: null,
      phoneDigits: '',
      name: null,
      isGroup: false,
      type: 'user'
    }
  }

  if (inputJid.endsWith('@g.us')) {
    let groupName = store.getGroupSubject(inputJid)
    if (!groupName && sock?.groupMetadata) {
      try {
        const meta = await sock.groupMetadata(inputJid)
        if (meta?.subject) {
          groupName = meta.subject
          store.saveGroupMetadata(inputJid, meta)
        }
      } catch {}
    }
    const chatRow = store.getChat(inputJid)
    return {
      inputJid,
      primaryJid: inputJid,
      pnJid: null,
      lidJid: null,
      altJid: null,
      aliases: [inputJid],
      phone: null,
      phoneDigits: '',
      name: groupName || chatRow?.name || null,
      isGroup: true,
      type: 'chat'
    }
  }

  if (altNorm) {
    store.saveLidMapping(inputJid, altNorm)
  }

  let pnJid = inputJid.endsWith('@s.whatsapp.net') ? inputJid : (altNorm.endsWith('@s.whatsapp.net') ? altNorm : null)
  let lidJid = inputJid.endsWith('@lid') ? inputJid : (altNorm.endsWith('@lid') ? altNorm : null)

  if (!pnJid && lidJid) {
    pnJid = store.getPn(lidJid)
    if (!pnJid && sock?.signalRepository?.lidMapping?.getPNForLID) {
      try {
        const fetched = await sock.signalRepository.lidMapping.getPNForLID(lidJid)
        if (fetched) {
          pnJid = normalizeJidSafe(fetched)
          store.saveLidMapping(lidJid, pnJid)
        }
      } catch {}
    }
  }

  if (!lidJid && pnJid) {
    lidJid = store.getLid(pnJid)
    if (!lidJid && sock?.signalRepository?.lidMapping?.getLIDForPN) {
      try {
        const fetched = await sock.signalRepository.lidMapping.getLIDForPN(pnJid)
        if (fetched) {
          lidJid = normalizeJidSafe(fetched)
          store.saveLidMapping(lidJid, pnJid)
        }
      } catch {}
    }
  }

  const aliases = store.getAllAliases(pnJid || inputJid, lidJid || altNorm)
  const primaryJid = pnJid || inputJid
  const altJid = primaryJid === pnJid ? (lidJid || null) : (pnJid || null)
  const phoneDigits = pnJid ? pnJid.replace(/[^0-9]/g, '') : ''
  const phone = phoneDigits ? `+${phoneDigits}` : null

  const rawName = store.getName(primaryJid, altJid)
  const name = rawName && rawName !== 'Anonymous' && rawName !== phoneDigits ? rawName : null
  const username = store.getUsername(primaryJid, altJid) || null

  return {
    inputJid,
    primaryJid,
    pnJid,
    lidJid,
    altJid,
    aliases,
    phone,
    phoneDigits,
    name,
    username,
    isGroup: false,
    type: 'user'
  }
}

export function isProtectedTarget(sock, identity) {
  if (!identity || identity.isGroup) return false
  const config = getConfig()
  const ownerNumbers = Array.isArray(config.ownerNumbers)
    ? config.ownerNumbers.map((n) => String(n).replace(/[^0-9]/g, '')).filter(Boolean)
    : []

  if (identity.phoneDigits && ownerNumbers.includes(identity.phoneDigits)) {
    return true
  }

  const botCandidates = [sock?.user?.id, sock?.user?.lid].filter(Boolean)
  for (const alias of identity.aliases || [identity.primaryJid]) {
    if (!alias) continue
    const digits = alias.replace(/[^0-9]/g, '')
    if (alias.endsWith('@s.whatsapp.net') && ownerNumbers.includes(digits)) {
      return true
    }
    for (const botJid of botCandidates) {
      try {
        if (areJidsSameUser(alias, botJid)) return true
      } catch {}
    }
  }

  return false
}

// ─── UNIFIED COMMAND TARGET RESOLVER ──────────────────────────────────────────
export function resolveCommandTarget(m, args, options = {}) {
  const {
    allowCurrentGroupFallback = false,
    allowCurrentChatFallback = false,
    allowDurationAsFirstArg = false,
    allowExplicitScopePrefix = false,
    indexList = null,
    indexToTarget = null
  } = options

  let workingArgs = Array.isArray(args) ? [...args] : []
  let forcedScope = null

  if (allowExplicitScopePrefix && workingArgs.length > 0) {
    const scopeTok = String(workingArgs[0]).trim().toLowerCase()
    if (scopeTok === 'user' || scopeTok === 'pengguna') {
      forcedScope = 'user'
      workingArgs = workingArgs.slice(1)
    } else if (scopeTok === 'chat' || scopeTok === 'grup' || scopeTok === 'group') {
      forcedScope = 'chat'
      workingArgs = workingArgs.slice(1)
    }
  }

  const firstArg = String(workingArgs[0] || '').trim()

  // 1. Explicit #index reference against a provided list.
  if (firstArg.startsWith('#') && Array.isArray(indexList)) {
    const parsed = parseTargetToken(firstArg)
    if (parsed.kind !== 'index') {
      return { ok: false, code: 'invalid_index', raw: firstArg }
    }
    if (parsed.index > indexList.length) {
      return {
        ok: false,
        code: 'index_out_of_range',
        raw: firstArg,
        index: parsed.index,
        maxIndex: indexList.length
      }
    }
    const item = indexList[parsed.index - 1]
    const extracted = indexToTarget ? indexToTarget(item) : { targetJid: item.targetJid || item.jid, altJid: item.altJid || null, type: item.type || 'user' }
    return {
      ok: true,
      targetJid: extracted.targetJid,
      altJid: extracted.altJid || null,
      type: forcedScope || extracted.type,
      restArgs: workingArgs.slice(1),
      fromIndex: parsed.index,
      indexItem: item
    }
  }

  // 2. Quoted sender (unless forcedScope === 'chat' or user passed explicit group/here target).
  if (m.quoted?.sender && forcedScope !== 'chat') {
    const firstParsed = parseTargetToken(firstArg)
    const firstIsExplicitDifferentTarget =
      firstParsed.kind === 'jid' || firstParsed.kind === 'current_chat'
    if (!firstIsExplicitDifferentTarget) {
      return {
        ok: true,
        targetJid: m.quoted.sender,
        altJid: null,
        type: 'user',
        restArgs: workingArgs
      }
    }
  }

  // 3. Explicit @mention.
  if (m.mentionedJid && m.mentionedJid.length > 0 && forcedScope !== 'chat') {
    const rest = firstArg.startsWith('@') ? workingArgs.slice(1) : workingArgs
    return {
      ok: true,
      targetJid: m.mentionedJid[0],
      altJid: null,
      type: 'user',
      restArgs: rest
    }
  }

  // 4. Parse first token (here/sini, @g.us, @lid, @s.whatsapp.net, phone number).
  if (firstArg) {
    const parsed = parseTargetToken(firstArg)

    if (parsed.kind === 'current_chat') {
      return {
        ok: true,
        targetJid: m.chat,
        altJid: null,
        type: 'chat',
        restArgs: workingArgs.slice(1)
      }
    }

    if (parsed.kind === 'jid') {
      if (forcedScope === 'chat' && parsed.type === 'user') {
        return { ok: true, targetJid: parsed.jid, altJid: null, type: 'chat', restArgs: workingArgs.slice(1) }
      }
      if (forcedScope === 'user' && parsed.type === 'chat') {
        return { ok: false, code: 'scope_mismatch', raw: firstArg, expected: 'user' }
      }
      return {
        ok: true,
        targetJid: parsed.jid,
        altJid: null,
        type: forcedScope || parsed.type,
        restArgs: workingArgs.slice(1)
      }
    }

    // In a group (or forcedScope === 'chat'), a duration token as first arg targets the current chat.
    if (
      allowDurationAsFirstArg &&
      isDurationToken(firstArg) &&
      (allowCurrentChatFallback || (allowCurrentGroupFallback && m.isGroup) || forcedScope === 'chat')
    ) {
      return {
        ok: true,
        targetJid: m.chat,
        altJid: null,
        type: 'chat',
        restArgs: workingArgs
      }
    }

    return { ok: false, code: 'invalid_target', raw: firstArg }
  }

  // 5. Empty arguments fallback to current group or current chat if enabled.
  if (forcedScope === 'chat' || allowCurrentChatFallback || (allowCurrentGroupFallback && m.isGroup)) {
    return {
      ok: true,
      targetJid: m.chat,
      altJid: null,
      type: 'chat',
      restArgs: []
    }
  }

  return { ok: false, code: 'missing_target' }
}

// ─── PAGINATION HELPER ────────────────────────────────────────────────────────
export function paginateList(items, pageRaw, pageSize = 10) {
  const list = Array.isArray(items) ? items : []
  const totalItems = list.length
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize))

  let page = 1
  if (pageRaw !== undefined && pageRaw !== null && String(pageRaw).trim() !== '') {
    const clean = String(pageRaw).trim()
    if (!/^\d+$/.test(clean)) {
      return { ok: false, code: 'invalid_page', raw: clean, totalPages }
    }
    page = Number.parseInt(clean, 10)
    if (page < 1 || page > totalPages) {
      return { ok: false, code: 'page_out_of_range', page, totalPages }
    }
  }

  const startIndex = (page - 1) * pageSize
  return {
    ok: true,
    page,
    totalPages,
    totalItems,
    startIndex,
    slice: list.slice(startIndex, startIndex + pageSize)
  }
}

// ─── INTEGRATED INCOMING ACCESS GATE (CALLED BY handler.js) ───────────────────
export async function evaluateIncomingAccess(sock, m, command, matchedPlugin, groupMetadata = null) {
  const config = getConfig()
  const now = Date.now()
  const senderAlt = m.senderAlt || null

  // Hydrate PN <-> LID and ensure owner detection works seamlessly on @lid too.
  const identity = await resolveIdentity(sock, m.sender, senderAlt)
  if (!m.isOwner && isProtectedTarget(sock, identity)) {
    m.isOwner = true
  }

  // Record lightweight chat & user activity on matched commands.
  const chatName = m.isGroup
    ? (groupMetadata?.subject || store.getGroupSubject(m.chat) || null)
    : (identity.name || m.pushName || null)
  store.upsertChatActivity(m.chat, {
    type: m.isGroup ? 'group' : 'private',
    name: chatName,
    isCommand: true
  })
  store.touchUserActivity(m.sender, {
    altJid: identity.altJid,
    pn: identity.pnJid,
    lid: identity.lidJid,
    isCommand: true
  })

  // Owners bypass blacklist, mute, and registration gates.
  if (m.isOwner) {
    return { allowed: true, identity }
  }

  // 1. Chat blacklist gate (explicit blacklist + default-deny policy for all non-whitelisted groups).
  const chatBan = store.getBlacklist(m.chat)
  if (chatBan) {
    return { allowed: false, reason: 'chat_blacklist', entry: chatBan, identity }
  }
  if (m.isGroup && isDefaultGroupBlacklistEnabled() && !store.isChatWhitelisted(m.chat)) {
    return { allowed: false, reason: 'group_default_blacklist', identity }
  }

  // 2. User blacklist gate across ALL PN <-> LID aliases.
  const userBan = store.getBlacklist(m.sender, identity.altJid)
  if (userBan) {
    return { allowed: false, reason: 'user_blacklist', entry: userBan, identity }
  }

  // 3. Chat mute gate (auto-expires mutedUntil).
  const chatSetting = store.getChat(m.chat)
  if (chatSetting?.muted === 1) {
    return { allowed: false, reason: 'chat_muted', chatSetting, identity }
  }

  // 4. Unified PN <-> LID registration gate (respects per-chat bypassRegister flag).
  const isRegisterCommand = ['register', 'reg'].includes(command) || matchedPlugin?.unregistered === true
  if (!isRegisterCommand && !chatSetting?.bypassRegister) {
    const registeredUser = store.getUser(m.sender, identity.altJid)
    if (!registeredUser || !registeredUser.registeredAt) {
      const lastWarned = store.getUserWarnedTime(m.sender, identity.altJid)
      const ONE_DAY = 24 * 60 * 60 * 1000

      if (lastWarned && now - Number(lastWarned) < ONE_DAY) {
        return { allowed: false, reason: 'unregistered_silent', identity }
      }

      store.setUserWarnedTime(m.sender, now, {
        altJid: identity.altJid,
        pn: identity.pnJid,
        lid: identity.lidJid
      })

      const prefix = m.usedPrefix || config.prefix?.single || '!'
      const warningText =
        `*Registrasi Diperlukan*\n\n` +
        `Akun kamu belum terdaftar di sistem ${config.botName || 'Marimo'}.\n` +
        `Daftar melalui chat pribadi untuk mengakses perintah bot.\n\n` +
        `*Format:*\n` +
        `\`${prefix}register nama.umur\`\n\n` +
        `*Contoh:*\n` +
        `\`${prefix}register Budi.20\``

      return {
        allowed: false,
        reason: 'unregistered_warn',
        warningText,
        identity
      }
    }
  }

  return { allowed: true, identity }
}

export default {
  MAX_DURATION_MS,
  PERMANENT_KEYWORDS,
  CURRENT_CHAT_KEYWORDS,
  isDefaultGroupBlacklistEnabled,
  setDefaultGroupBlacklistEnabled,
  blacklistTarget,
  unblacklistTarget,
  parseDuration,
  isDurationToken,
  formatDuration,
  formatRemaining,
  formatDateTimeId,
  formatRelativeTimeId,
  validateRegistrationInput,
  normalizeJidSafe,
  normalizePhoneToJid,
  parseTargetToken,
  resolveIdentity,
  isProtectedTarget,
  resolveCommandTarget,
  paginateList,
  evaluateIncomingAccess
}
