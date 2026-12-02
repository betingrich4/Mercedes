import fs from 'node:fs'
import { jidNormalizedUser, areJidsSameUser } from '@rexxhayanasi/elaina-baileys'
import store from './store.js'
import logger from './logger.js'
import { getConfig, invalidateConfigCache, safeFetch } from './myfunction.js'

const CONFIG_PATH = './config.json'
const FINALIZE_SETTLE_MS = 3000
const FINALIZE_MAX_WAIT_MS = 10000
const SESSION_STALE_MS = 30 * 60 * 1000
const DISPATCHED_TTL_MS = 30 * 60 * 1000
const GEO_CACHE_TTL_MS = 30 * 60 * 1000
const MAX_GEO_CACHE = 200
const MAX_RAW_STANZAS = 40

// Non-terminal reject reasons sent mid-ringing during E2E key/device negotiation.
const NON_TERMINAL_REJECT_REASONS = new Set([
  'enc',
  'e2e',
  'retry',
  'decryption_failed',
  'no_session'
])

const PLATFORM_LABELS = {
  android: 'Android',
  iphone: 'iOS',
  ios: 'iOS',
  smba: 'Android Business',
  smbi: 'iOS Business',
  web: 'WhatsApp Web',
  md: 'Desktop / Multi-Device',
  desktop: 'WhatsApp Desktop',
  macos: 'WhatsApp macOS',
  windows: 'WhatsApp Windows',
  uwp: 'WhatsApp Windows'
}

const NET_MEDIUM_LABELS = {
  '0': 'Tidak diketahui',
  '1': 'Seluler',
  '2': 'WiFi',
  '3': 'WiFi / Ethernet',
  '4': 'Seluler (3G/4G/5G)',
  cellular: 'Seluler',
  wifi: 'WiFi'
}

const REASON_LABELS = {
  timeout: 'Tidak Diangkat (Timeout)',
  reject: 'Ditolak',
  busy: 'Sedang Sibuk',
  declined: 'Ditolak',
  ended: 'Selesai Normal',
  normal: 'Selesai Normal',
  terminated: 'Selesai Normal',
  terminate: 'Diakhiri',
  uncallable: 'Tidak Dapat Dihubungi',
  network: 'Terputus Jaringan',
  peer_terminated: 'Diakhiri Lawan Bicara',
  remote_hangup: 'Diakhiri Lawan Bicara',
  local_hangup: 'Diakhiri Sendiri',
  missed: 'Panggilan Tak Terjawab',
  accepted_elsewhere: 'Diangkat di Perangkat Utama',
  rejected_elsewhere: 'Ditolak di Perangkat Utama',
  active_elsewhere: 'Aktif di Perangkat Lain',
  lonely: 'Ditutup (Tanpa Peserta)',
  enc: 'Negosiasi Enkripsi E2E'
}

const IP_ATTR_KEYS = new Set([
  'ip',
  'ip4',
  'ip6',
  'addr',
  'address',
  'host',
  'relay_ip',
  'relay-ip',
  'peer_ip',
  'peer-ip',
  'endpoint',
  'server'
])

const ENDPOINT_TAGS = new Set([
  'te',
  'te2',
  'rte',
  'relay',
  'relay_info',
  'transport',
  'endpoint',
  'peer',
  'ice'
])

// WeakSet prevents duplicate CB:call bindings on the same socket instance.
const boundSockets = new WeakSet()
const activeSessions = new Map()
const dispatchedCalls = new Map()
const geoCache = new Map()

// ─── CONFIG PERSISTENCE ───────────────────────────────────────────────────────
export function isCallDebugEnabled() {
  return Boolean(getConfig().callDebug)
}

export function setCallDebugEnabled(enabled) {
  const raw = fs.existsSync(CONFIG_PATH) ? JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) : {}
  raw.callDebug = Boolean(enabled)
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(raw, null, 2) + '\n', 'utf8')
  invalidateConfigCache()
  return raw.callDebug
}

export function resolveSelfChatJid(sock) {
  if (!sock?.user) return null
  if (sock.user.lid) return jidNormalizedUser(sock.user.lid)
  if (sock.user.id) return jidNormalizedUser(sock.user.id)
  return null
}

// ─── IP PARSING, CLASSIFICATION & GEOLOCATION ─────────────────────────────────
function isValidIpv4(ip) {
  const parts = String(ip || '').split('.')
  if (parts.length !== 4) return false
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return false
    const n = Number(p)
    if (n < 0 || n > 255) return false
  }
  return parts[0] !== '0'
}

function isValidIpv6(ip) {
  const str = String(ip || '')
  return str.includes(':') && /^[0-9a-fA-F:]+$/.test(str) && str.length >= 4 && str.length <= 45
}

export function classifyIp(ip) {
  const str = String(ip || '').trim().toLowerCase()
  if (!str) return 'invalid'

  if (str.includes(':')) {
    if (str === '::1' || str === '::' || str.startsWith('fe80:') || str.startsWith('fc') || str.startsWith('fd')) {
      return 'private'
    }
    if (str.startsWith('2a03:2880:') || str.includes('face:b00c')) {
      return 'meta_relay'
    }
    return 'public_peer'
  }

  if (!isValidIpv4(str)) return 'invalid'
  const [a, b, c] = str.split('.').map(Number)

  if (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    a >= 224
  ) {
    return 'private'
  }

  // Known Meta / Facebook / WhatsApp relay ASN prefixes.
  if (
    (a === 57 && b === 144) ||
    (a === 157 && b === 240) ||
    (a === 31 && b === 13) ||
    (a === 69 && b === 171) ||
    (a === 179 && b === 60) ||
    (a === 185 && b === 60 && c >= 216 && c <= 219) ||
    (a === 102 && b === 132) ||
    (a === 163 && b === 70) ||
    (a === 129 && b === 134) ||
    (a === 66 && b === 220) ||
    (a === 173 && b === 252) ||
    (a === 204 && b === 15 && c === 20)
  ) {
    return 'meta_relay'
  }

  return 'public_peer'
}

function formatIpv6Bytes(buf, offset) {
  const groups = []
  for (let i = 0; i < 16; i += 2) {
    groups.push(buf.readUInt16BE(offset + i).toString(16))
  }
  return groups.join(':').replace(/(^|:)0(:0)*(:|$)/, '::')
}

export function decodeBinaryEndpoint(rawBytes, sourceTag = 'te') {
  const buf = Buffer.isBuffer(rawBytes)
    ? rawBytes
    : rawBytes instanceof Uint8Array
      ? Buffer.from(rawBytes)
      : null
  if (!buf || buf.length < 6) return null

  // Standard WhatsApp <te> / <te2> IPv4 endpoint: 4 bytes IPv4 + 2 bytes big-endian port (6 bytes, or +1..2 flag bytes).
  if (buf.length === 6 || buf.length === 7 || buf.length === 8) {
    const ip = `${buf[0]}.${buf[1]}.${buf[2]}.${buf[3]}`
    const port = buf.readUInt16BE(4)
    if (isValidIpv4(ip) && port > 0) {
      return {
        ip,
        port,
        version: 4,
        kind: classifyIp(ip),
        source: sourceTag,
        byteLen: buf.length
      }
    }
    // Check 1-byte prefixed format when length is 7/8.
    if (buf.length >= 7) {
      const ipShift = `${buf[1]}.${buf[2]}.${buf[3]}.${buf[4]}`
      const portShift = buf.readUInt16BE(5)
      if (isValidIpv4(ipShift) && portShift > 0) {
        return {
          ip: ipShift,
          port: portShift,
          version: 4,
          kind: classifyIp(ipShift),
          source: sourceTag,
          byteLen: buf.length
        }
      }
    }
  }

  // IPv6 endpoint: 16 bytes IPv6 + 2 bytes big-endian port (18 bytes, or +1..2 flag bytes).
  if (buf.length >= 18 && buf.length <= 20) {
    const ip = formatIpv6Bytes(buf, 0)
    const port = buf.readUInt16BE(16)
    if (isValidIpv6(ip) && port > 0) {
      return {
        ip,
        port,
        version: 6,
        kind: classifyIp(ip),
        source: sourceTag,
        byteLen: buf.length
      }
    }
  }

  return null
}

export function extractEndpointsFromNode(node, found = []) {
  if (!node || typeof node !== 'object') return found
  const tag = String(node.tag || '').toLowerCase()
  const attrs = node.attrs || {}

  // 1. Inspect string IP attributes on any node.
  for (const [key, val] of Object.entries(attrs)) {
    const lowerKey = key.toLowerCase()
    if (!IP_ATTR_KEYS.has(lowerKey) || typeof val !== 'string') continue
    const cleanVal = val.trim()
    const ipv4Port = cleanVal.match(/^(\d{1,3}(?:\.\d{1,3}){3})(?::(\d{1,5}))?$/)
    if (ipv4Port && isValidIpv4(ipv4Port[1])) {
      found.push({
        ip: ipv4Port[1],
        port: ipv4Port[2] ? Number(ipv4Port[2]) : Number(attrs.port || 0) || null,
        version: 4,
        kind: classifyIp(ipv4Port[1]),
        source: `${tag}@${key}`
      })
      continue
    }
    if (isValidIpv6(cleanVal)) {
      found.push({
        ip: cleanVal,
        port: Number(attrs.port || 0) || null,
        version: 6,
        kind: classifyIp(cleanVal),
        source: `${tag}@${key}`
      })
    }
  }

  // 2. Inspect binary endpoint content inside <te>, <te2>, <relay>, <rte>, <transport>, etc.
  if (ENDPOINT_TAGS.has(tag) && (Buffer.isBuffer(node.content) || node.content instanceof Uint8Array)) {
    const decoded = decodeBinaryEndpoint(node.content, tag)
    if (decoded) {
      const isTurnPort = decoded.port === 3478 || decoded.port === 3480
      if (attrs.token || attrs.type === 'relay' || tag === 'te2' || tag === 'relay' || tag === 'rte' || isTurnPort) {
        if (decoded.kind === 'public_peer') {
          decoded.relayHint = true
        }
      }
      found.push(decoded)
    }
  }

  if (Array.isArray(node.content)) {
    for (const child of node.content) {
      extractEndpointsFromNode(child, found)
    }
  }

  return found
}

async function lookupIpGeo(ip) {
  if (!ip) return null
  const cached = geoCache.get(ip)
  if (cached && Date.now() - cached.ts < GEO_CACHE_TTL_MS) {
    return cached.data
  }

  const res = await safeFetch(
    `http://ip-api.com/json/${encodeURIComponent(ip)}?fields=status,country,regionName,city,isp,org,as,timezone,proxy,hosting,query`,
    { signal: AbortSignal.timeout(5000) }
  )
  if (!res?.ok) return null

  const json = await res.json().catch(() => null)
  if (!json || json.status !== 'success') return null

  const geo = {
    ip: json.query || ip,
    country: json.country || '',
    region: json.regionName || '',
    city: json.city || '',
    isp: json.isp || '',
    org: json.org || '',
    asn: json.as || '',
    timezone: json.timezone || '',
    proxy: Boolean(json.proxy),
    hosting: Boolean(json.hosting),
    isMetaIsp: /facebook|meta platforms|whatsapp/i.test(`${json.isp || ''} ${json.org || ''} ${json.as || ''}`)
  }

  geoCache.set(ip, { ts: Date.now(), data: geo })
  if (geoCache.size > MAX_GEO_CACHE) {
    const oldestKey = geoCache.keys().next().value
    geoCache.delete(oldestKey)
  }

  return geo
}

// ─── BINARY NODE SERIALIZER FOR RAW FORENSICS ─────────────────────────────────
export function serializeBinaryNode(node, depth = 0) {
  if (node == null || depth > 12) return null
  if (Buffer.isBuffer(node) || node instanceof Uint8Array) {
    const buf = Buffer.from(node)
    const decoded = decodeBinaryEndpoint(buf, 'bin')
    return {
      __bytes: buf.length,
      hex: buf.subarray(0, 64).toString('hex'),
      ...(decoded ? { decodedEndpoint: `${decoded.ip}:${decoded.port} (${decoded.kind})` } : {})
    }
  }
  if (typeof node !== 'object') return node

  const out = {
    tag: node.tag || '',
    attrs: node.attrs || {}
  }

  if (Array.isArray(node.content)) {
    out.content = node.content.map((child) => serializeBinaryNode(child, depth + 1))
  } else if (node.content !== undefined) {
    out.content = serializeBinaryNode(node.content, depth + 1)
  }

  return out
}

// ─── STANZA METADATA EXTRACTION & SESSION ACCUMULATOR ─────────────────────────
function walkChildren(node, visitor) {
  if (!node || typeof node !== 'object') return
  visitor(node)
  if (Array.isArray(node.content)) {
    for (const child of node.content) {
      walkChildren(child, visitor)
    }
  }
}

function getCallTagStatus(infoChild) {
  const tag = String(infoChild?.tag || '').toLowerCase()
  const attrs = infoChild?.attrs || {}
  if (tag === 'offer' || tag === 'offer_notice') return 'offer'
  if (tag === 'terminate') return attrs.reason === 'timeout' ? 'timeout' : 'terminate'
  return tag || 'unknown'
}

function isTerminalCallStanza(status, childAttrs) {
  if (status === 'terminate' || status === 'timeout') return true
  if (status === 'reject') {
    const reason = String(childAttrs?.reason || '').trim().toLowerCase()
    if (NON_TERMINAL_REJECT_REASONS.has(reason)) return false
    return true
  }
  return false
}

function isJidSelf(sock, jid) {
  if (!jid || !sock?.user) return false
  try {
    if (sock.user.id && areJidsSameUser(jid, sock.user.id)) return true
    if (sock.user.lid && areJidsSameUser(jid, sock.user.lid)) return true
  } catch {}
  return false
}

function createSession(callId, nowMs) {
  return {
    callId,
    chatId: null,
    from: null,
    callerPn: null,
    callerLid: null,
    groupJid: null,
    isVideo: false,
    isGroup: false,
    offline: false,
    platform: null,
    appVersion: null,
    deviceClass: null,
    ownPlatform: null,
    ownAppVersion: null,
    networkMedium: null,
    audioCodecs: new Set(),
    videoCodecs: new Set(),
    encInfo: new Set(),
    capabilities: new Set(),
    latenciesMs: [],
    endpoints: new Map(),
    ownEndpoints: new Map(),
    offeredAt: null,
    acceptedAt: null,
    endedAt: null,
    terminateDurationSec: null,
    status: 'unknown',
    reason: null,
    timeline: [],
    stanzas: [],
    createdAt: nowMs,
    updatedAt: nowMs,
    terminalSeenAt: null,
    dispatched: false,
    finalizeTimer: null
  }
}

function harvestCallNode(session, node, sock = null) {
  const now = Date.now()
  session.updatedAt = now

  const rootAttrs = node?.attrs || {}
  const children = Array.isArray(node?.content) ? node.content : []
  const infoChild = children[0]
  if (!infoChild || typeof infoChild !== 'object') return null

  const childAttrs = infoChild.attrs || {}
  const status = getCallTagStatus(infoChild)
  const isTerminal = isTerminalCallStanza(status, childAttrs)
  const stanzaTs = rootAttrs.t ? Number(rootAttrs.t) * 1000 : now
  const fromSelf = isJidSelf(sock, rootAttrs.from || childAttrs.from)

  // Preserve terminal status/reason once a terminal stanza has arrived so trailing <accept> does not clobber it.
  if (isTerminal || !session.terminalSeenAt) {
    session.status = status
  }

  if (rootAttrs.from && !session.chatId && !isJidSelf(sock, rootAttrs.from)) {
    session.chatId = rootAttrs.from
  }
  if (rootAttrs.offline) session.offline = true

  const candidateJids = [
    childAttrs['call-creator'],
    childAttrs.from,
    rootAttrs.from
  ].filter((jid) => jid && !isJidSelf(sock, jid))

  for (const candidate of candidateJids) {
    if (!session.from) session.from = candidate
    if (candidate.endsWith('@lid') && !session.callerLid) {
      session.callerLid = jidNormalizedUser(candidate)
    } else if (candidate.endsWith('@s.whatsapp.net') && !session.callerPn) {
      session.callerPn = jidNormalizedUser(candidate)
    }
  }

  if (childAttrs.caller_pn && !isJidSelf(sock, childAttrs.caller_pn)) {
    session.callerPn = jidNormalizedUser(childAttrs.caller_pn)
  }

  if (childAttrs.type === 'group' || childAttrs['group-jid']) {
    session.isGroup = true
    if (childAttrs['group-jid']) session.groupJid = childAttrs['group-jid']
  }

  // Platform, client version & device metadata (strictly separate peer vs own device).
  const rawPlatform =
    childAttrs.platform ||
    childAttrs.caller_platform ||
    rootAttrs.platform ||
    childAttrs.os ||
    null
  const rawVersion =
    childAttrs.version ||
    childAttrs.app_version ||
    childAttrs.client_version ||
    rootAttrs.version ||
    null

  if (fromSelf) {
    if (rawPlatform && !session.ownPlatform) session.ownPlatform = String(rawPlatform)
    if (rawVersion && !session.ownAppVersion) session.ownAppVersion = String(rawVersion)
  } else {
    if (rawPlatform && !session.platform) session.platform = String(rawPlatform)
    if (rawVersion && !session.appVersion) session.appVersion = String(rawVersion)
    if (childAttrs.device_class && !session.deviceClass) {
      session.deviceClass = String(childAttrs.device_class)
    }
  }

  // Relay latency metrics.
  if (status === 'relaylatency') {
    const rawLat = childAttrs.latency || childAttrs.latency_ms || childAttrs['latency-ms']
    const latNum = Number(rawLat)
    if (Number.isFinite(latNum) && latNum >= 0) {
      session.latenciesMs.push(latNum)
    }
  }

  // Lifecycle timing & terminate metadata.
  if (status === 'offer' && !session.offeredAt) {
    session.offeredAt = stanzaTs
  } else if (status === 'accept' && !session.acceptedAt) {
    session.acceptedAt = stanzaTs
  } else if (isTerminal) {
    session.endedAt = stanzaTs
    const nextReason = childAttrs.reason || status
    // Prefer a specific terminate reason over generic 'reject'/'terminate'.
    if (!session.reason || status === 'terminate' || status === 'timeout') {
      session.reason = nextReason
    }
    if (childAttrs.duration !== undefined) {
      const rawDur = Number(childAttrs.duration)
      if (Number.isFinite(rawDur) && rawDur >= 0) {
        // WhatsApp terminate duration is commonly in milliseconds when large, or seconds.
        session.terminateDurationSec = rawDur > 36000 ? Math.round(rawDur / 1000) : Math.round(rawDur)
      }
    }
  }

  // Deep-scan all nested child nodes for codecs, network medium, encryption, capabilities & endpoints.
  walkChildren(infoChild, (sub) => {
    const t = String(sub.tag || '').toLowerCase()
    const a = sub.attrs || {}

    if (t === 'video') {
      session.isVideo = true
      const codec = [a.enc, a.orientation ? `orient=${a.orientation}` : ''].filter(Boolean).join(' ')
      if (codec) session.videoCodecs.add(codec)
    } else if (t === 'audio') {
      const codec = [a.enc, a.rate ? `${a.rate}Hz` : ''].filter(Boolean).join('/')
      if (codec) session.audioCodecs.add(codec)
    } else if (t === 'net') {
      if (a.medium !== undefined && (!fromSelf || session.networkMedium === null)) {
        session.networkMedium = String(a.medium)
      }
    } else if (t === 'enc') {
      const encLabel = [a.type || 'enc', a.v ? `v${a.v}` : ''].filter(Boolean).join(' ')
      if (encLabel) session.encInfo.add(encLabel)
    } else if (t === 'capability') {
      if (a.ver) session.capabilities.add(`cap v${a.ver}`)
    } else if (t === 'group_info') {
      session.isGroup = true
    }

    if (!fromSelf) {
      if (a.platform && !session.platform) session.platform = String(a.platform)
      if (a.version && !session.appVersion) session.appVersion = String(a.version)
    } else {
      if (a.platform && !session.ownPlatform) session.ownPlatform = String(a.platform)
      if (a.version && !session.ownAppVersion) session.ownAppVersion = String(a.version)
    }
  })

  // Extract transport endpoints & IP candidates (separate peer vs own device).
  const eps = extractEndpointsFromNode(node)
  const targetMap = fromSelf ? session.ownEndpoints : session.endpoints
  for (const ep of eps) {
    const key = `${ep.ip}:${ep.port || 0}`
    if (!targetMap.has(key)) {
      targetMap.set(key, { ...ep, owner: fromSelf ? 'self' : 'peer' })
    }
  }

  session.timeline.push({
    status,
    tag: String(infoChild.tag || ''),
    at: stanzaTs,
    ...(fromSelf ? { fromSelf: true } : {}),
    ...(childAttrs.reason ? { reason: childAttrs.reason } : {})
  })

  if (session.stanzas.length < MAX_RAW_STANZAS) {
    session.stanzas.push({
      receivedAt: now,
      stanza: serializeBinaryNode(node)
    })
  }

  return { status, isTerminal }
}

function formatCompactTimeline(timeline) {
  if (!Array.isArray(timeline) || timeline.length === 0) return ''
  const groups = []
  for (const step of timeline) {
    const label = step.reason && step.status === 'reject'
      ? `${step.status}(${step.reason})`
      : step.status
    const last = groups[groups.length - 1]
    if (last && last.label === label) {
      last.count += 1
    } else {
      groups.push({ label, count: 1 })
    }
  }
  return groups
    .map((g) => (g.count > 1 ? `\`${g.label} x${g.count}\`` : `\`${g.label}\``))
    .join(' -> ')
}

// ─── FORMATTING HELPERS (INDONESIAN STANDARD) ─────────────────────────────────
function formatDurationId(totalSec) {
  const sec = Math.max(0, Math.round(Number(totalSec) || 0))
  if (sec <= 0) return '0 detik'
  const hours = Math.floor(sec / 3600)
  const minutes = Math.floor((sec % 3600) / 60)
  const seconds = sec % 60
  const parts = []
  if (hours > 0) parts.push(`${hours} jam`)
  if (minutes > 0) parts.push(`${minutes} menit`)
  if (seconds > 0 || parts.length === 0) parts.push(`${seconds} detik`)
  return parts.join(' ')
}

function formatDateTimeId(ms) {
  const d = new Date(ms || Date.now())
  const formatted = new Intl.DateTimeFormat('id-ID', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).format(d)
  const offsetMin = d.getTimezoneOffset()
  const sign = offsetMin <= 0 ? '+' : '-'
  const hrs = Math.floor(Math.abs(offsetMin) / 60)
  return `${formatted} UTC${sign}${hrs}`
}

function friendlyPlatform(raw) {
  if (!raw) return null
  const key = String(raw).trim().toLowerCase()
  return PLATFORM_LABELS[key] || raw
}

function friendlyReason(reason, status) {
  const key = String(reason || status || '').trim().toLowerCase()
  return REASON_LABELS[key] || (reason || status || 'Tidak diketahui')
}

function resolveCallerIdentity(session) {
  const rawJid = session.from || session.chatId || ''
  let pnJid = session.callerPn || null
  let lidJid = session.callerLid || null

  if (!pnJid && rawJid.endsWith('@s.whatsapp.net')) {
    pnJid = jidNormalizedUser(rawJid)
  }
  if (!lidJid && rawJid.endsWith('@lid')) {
    lidJid = jidNormalizedUser(rawJid)
  }
  if (!pnJid && lidJid) {
    const mappedPn = store.getPn(lidJid)
    if (mappedPn) pnJid = jidNormalizedUser(mappedPn)
  }
  if (!lidJid && pnJid) {
    const mappedLid = store.getLid(pnJid)
    if (mappedLid) lidJid = jidNormalizedUser(mappedLid)
  }

  let name = null
  for (const jid of [pnJid, lidJid, rawJid].filter(Boolean)) {
    const candidate = store.getName(jid)
    if (candidate && candidate !== 'Anonymous' && candidate !== jid) {
      name = candidate
      break
    }
  }

  const phoneDigits = pnJid ? pnJid.replace(/[^0-9]/g, '') : ''
  const formattedPhone = phoneDigits ? `+${phoneDigits}` : null

  return {
    name,
    phone: formattedPhone,
    pnJid,
    lidJid,
    primaryJid: pnJid || lidJid || rawJid || '-'
  }
}

async function buildCallDebugReport(session, logRowId = null) {
  const identity = resolveCallerIdentity(session)

  // Compute call & ring durations.
  let ringSec = 0
  let talkSec = 0
  if (session.offeredAt && session.acceptedAt && session.acceptedAt >= session.offeredAt) {
    ringSec = Math.round((session.acceptedAt - session.offeredAt) / 1000)
  } else if (session.offeredAt && session.endedAt && !session.acceptedAt && session.endedAt >= session.offeredAt) {
    ringSec = Math.round((session.endedAt - session.offeredAt) / 1000)
  }

  if (session.terminateDurationSec && session.terminateDurationSec > 0) {
    talkSec = session.terminateDurationSec
  } else if (session.acceptedAt && session.endedAt && session.endedAt >= session.acceptedAt) {
    talkSec = Math.round((session.endedAt - session.acceptedAt) / 1000)
  }

  // Classify & geolocate extracted transport endpoints (peer first, then relays).
  const allPeerEndpoints = [...session.endpoints.values()]
  const allOwnEndpoints = [...session.ownEndpoints.values()]
  const publicPeers = []
  const metaRelays = []
  const privateIps = []

  const directPeerIps = allPeerEndpoints
    .filter((e) => e.kind === 'public_peer' && !e.relayHint)
    .map((e) => e.ip)
  const relayIps = allPeerEndpoints
    .filter((e) => e.kind === 'meta_relay' || e.relayHint)
    .map((e) => e.ip)
  const uniqueIps = [...new Set([...directPeerIps, ...relayIps])].slice(0, 5)

  const geoResults = new Map()
  await Promise.all(
    uniqueIps.map(async (ip) => {
      const geo = await lookupIpGeo(ip)
      if (geo) geoResults.set(ip, geo)
    })
  )

  for (const ep of allPeerEndpoints) {
    if (ep.kind === 'private') {
      privateIps.push(ep)
      continue
    }
    const geo = geoResults.get(ep.ip) || null
    const isMeta = ep.kind === 'meta_relay' || ep.relayHint || Boolean(geo?.isMetaIsp)
    if (isMeta) {
      metaRelays.push({ ...ep, geo })
    } else {
      publicPeers.push({ ...ep, geo })
    }
  }

  const lines = []
  lines.push(logRowId ? `*Call Debug (#${logRowId})*` : `*Call Debug*`)
  lines.push('')

  // 1. Identity block
  lines.push('*Identitas:*')
  if (identity.name) lines.push(`- Kontak : ${identity.name}`)
  if (identity.phone) lines.push(`- Nomor : \`${identity.phone}\``)
  lines.push(`- JID : \`${identity.primaryJid}\``)
  if (identity.lidJid && identity.lidJid !== identity.primaryJid) {
    lines.push(`- LID : \`${identity.lidJid}\``)
  }
  if (session.isGroup && session.groupJid) {
    const groupMeta = store.getGroupMetadata(session.groupJid)
    const groupLabel = groupMeta?.subject ? `${groupMeta.subject} (\`${session.groupJid}\`)` : `\`${session.groupJid}\``
    lines.push(`- Grup : ${groupLabel}`)
  }
  if (session.platform || session.appVersion) {
    const plat = friendlyPlatform(session.platform) || 'Tidak diketahui'
    const ver = session.appVersion ? ` (\`v${session.appVersion}\`)` : ''
    lines.push(`- Platform Lawan : \`${plat}\`${ver}`)
  } else {
    lines.push(`- Platform Lawan : \`Tidak disertakan server\``)
  }
  if (session.ownPlatform || session.ownAppVersion) {
    const ownPlat = friendlyPlatform(session.ownPlatform) || 'Tidak diketahui'
    const ownVer = session.ownAppVersion ? ` (\`v${session.ownAppVersion}\`)` : ''
    lines.push(`- Perangkat Sendiri : \`${ownPlat}\`${ownVer}`)
  }

  // 2. Call summary block
  const callType = `${session.isVideo ? 'Video' : 'Suara'} (${session.isGroup ? 'Grup' : 'Pribadi'})`
  const reasonLabel = friendlyReason(session.reason, session.status)
  const rawReasonSuffix = session.reason && session.reason !== reasonLabel ? ` (\`${session.reason}\`)` : ''

  lines.push('')
  lines.push('*Panggilan:*')
  lines.push(`- ID : \`${session.callId}\``)
  lines.push(`- Tipe : \`${callType}\``)
  lines.push(`- Hasil : ${reasonLabel}${rawReasonSuffix}`)
  if (ringSec > 0) lines.push(`- Durasi Dering : \`${formatDurationId(ringSec)}\``)
  if (talkSec > 0 || session.reason !== 'accepted_elsewhere') {
    lines.push(`- Durasi Call : \`${formatDurationId(talkSec)}\``)
  }
  lines.push(`- Waktu : \`${formatDateTimeId(session.endedAt || session.updatedAt)}\``)

  // 3. Signaling & codec diagnostics
  lines.push('')
  lines.push('*Jaringan & Signaling:*')
  if (session.networkMedium !== null) {
    const medLabel = NET_MEDIUM_LABELS[session.networkMedium.toLowerCase()] || 'Lainnya'
    lines.push(`- Media Jaringan : \`${medLabel}\` (\`medium=${session.networkMedium}\`)`)
  }
  if (session.audioCodecs.size > 0) {
    lines.push(`- Codec Audio : \`${[...session.audioCodecs].join('`, `')}\``)
  }
  if (session.videoCodecs.size > 0) {
    lines.push(`- Codec Video : \`${[...session.videoCodecs].join('`, `')}\``)
  }
  if (session.encInfo.size > 0 || session.capabilities.size > 0) {
    const secItems = [...session.encInfo, ...session.capabilities]
    lines.push(`- Protokol : \`${secItems.join('`, `')}\``)
  }
  if (session.latenciesMs.length > 0) {
    const latest = session.latenciesMs[session.latenciesMs.length - 1]
    const min = Math.min(...session.latenciesMs)
    const avg = Math.round(session.latenciesMs.reduce((a, b) => a + b, 0) / session.latenciesMs.length)
    lines.push(`- Latency Relay : \`${latest} ms\` (min \`${min} ms\`, rata-rata \`${avg} ms\`)`)
  }
  const flow = formatCompactTimeline(session.timeline)
  lines.push(`- Alur Stanza : ${flow || `\`${session.status}\``} (\`${session.stanzas.length}\` paket)`)

  // 4. Endpoints & IP Geolocation block
  lines.push('')
  lines.push('*Endpoint & Geolocation:*')

  if (publicPeers.length > 0) {
    const primary = publicPeers[0]
    const epStr = primary.port ? `${primary.ip}:${primary.port}` : primary.ip
    lines.push(`- IP Peer : \`${epStr}\` (\`${primary.source}\`)`)
    if (primary.geo) {
      const g = primary.geo
      if (g.isp) lines.push(`- ISP : ${g.isp}`)
      if (g.asn) lines.push(`- ASN : \`${g.asn}\``)
      const locParts = [g.city, g.region, g.country].filter(Boolean)
      if (locParts.length) lines.push(`- Lokasi : ${locParts.join(', ')}`)
      if (g.timezone) lines.push(`- Zona Waktu : \`${g.timezone}\``)
      if (g.proxy || g.hosting) {
        const flags = [g.proxy ? 'VPN/Proxy' : '', g.hosting ? 'Datacenter/Hosting' : ''].filter(Boolean).join(', ')
        lines.push(`- Deteksi : \`${flags}\``)
      }
    }
    if (publicPeers.length > 1) {
      const others = publicPeers.slice(1, 4).map((e) => `\`${e.ip}${e.port ? ':' + e.port : ''}\``).join(', ')
      lines.push(`- IP Peer Lain : ${others}`)
    }
  } else {
    lines.push(`- IP Peer : \`Tidak diteruskan ke Linked Device\` (IP dilindungi / relay)`)
  }

  if (metaRelays.length > 0) {
    const relayLines = metaRelays.slice(0, 4).map((r) => {
      const addr = `${r.ip}${r.port ? ':' + r.port : ''}`
      const loc = r.geo ? [r.geo.city, r.geo.country].filter(Boolean).join(', ') : ''
      return `\`${addr}\`${loc ? ` (${loc})` : ''}`
    })
    lines.push(`- Relay Meta / TURN : ${relayLines.join(', ')}`)
  }

  if (privateIps.length > 0) {
    const lanList = privateIps.slice(0, 3).map((e) => `\`${e.ip}${e.port ? ':' + e.port : ''}\``).join(', ')
    lines.push(`- IP Lokal Lawan : ${lanList}`)
  }

  if (allOwnEndpoints.length > 0) {
    const ownList = allOwnEndpoints
      .slice(0, 4)
      .map((e) => `\`${e.ip}${e.port ? ':' + e.port : ''}\``)
      .join(', ')
    lines.push(`- IP Perangkat Sendiri : ${ownList}`)
  }

  if (logRowId) {
    const prefix = getConfig().prefix?.single || '!'
    lines.push('')
    lines.push(`Gunakan \`${prefix}calldebug raw #${logRowId}\` untuk melihat stanza XML mentah.`)
  }

  return {
    text: lines.join('\n'),
    identity,
    talkSec
  }
}

async function finalizeAndDispatch(sock, session) {
  if (session.dispatched || dispatchedCalls.has(session.callId)) return
  session.dispatched = true
  dispatchedCalls.set(session.callId, Date.now())

  if (session.finalizeTimer) {
    clearTimeout(session.finalizeTimer)
    session.finalizeTimer = null
  }
  activeSessions.delete(session.callId)

  try {
    // Save preliminary row first to obtain stable sequential #id.
    const initialIdentity = resolveCallerIdentity(session)
    const rawPayload = {
      callId: session.callId,
      callerJid: initialIdentity.primaryJid,
      callerPn: initialIdentity.phone,
      platform: session.platform,
      appVersion: session.appVersion,
      ownPlatform: session.ownPlatform,
      ownAppVersion: session.ownAppVersion,
      isVideo: session.isVideo,
      isGroup: session.isGroup,
      status: session.status,
      reason: session.reason,
      endpoints: [...session.endpoints.values()],
      ownEndpoints: [...session.ownEndpoints.values()],
      timeline: session.timeline,
      stanzas: session.stanzas
    }

    const savedInitial = store.saveCallLog({
      callId: session.callId,
      callerJid: initialIdentity.primaryJid,
      callerPn: initialIdentity.phone,
      callerName: initialIdentity.name,
      isVideo: session.isVideo,
      isGroup: session.isGroup,
      status: session.status,
      reason: session.reason,
      durationSec: session.terminateDurationSec || 0,
      summary: '',
      rawJson: rawPayload,
      createdAt: session.createdAt
    })

    const rowId = savedInitial?.id || null
    const report = await buildCallDebugReport(session, rowId)

    store.saveCallLog({
      callId: session.callId,
      callerJid: report.identity.primaryJid,
      callerPn: report.identity.phone,
      callerName: report.identity.name,
      isVideo: session.isVideo,
      isGroup: session.isGroup,
      status: session.status,
      reason: session.reason,
      durationSec: report.talkSec,
      summary: report.text,
      rawJson: rawPayload,
      createdAt: session.createdAt
    })

    if (!isCallDebugEnabled()) return

    const selfJid = resolveSelfChatJid(sock)
    if (!selfJid) return

    await sock.sendMessage(selfJid, { text: report.text })
    logger.info(`Call Debug (#${rowId || session.callId}) dikirim ke self-chat ${selfJid}`)
  } catch (err) {
    logger.warn(`Call Debug dispatch gagal: ${err?.message || err}`)
  }
}

function pruneStaleSessions() {
  const now = Date.now()
  for (const [id, sess] of activeSessions.entries()) {
    if (now - sess.updatedAt > SESSION_STALE_MS) {
      if (sess.finalizeTimer) clearTimeout(sess.finalizeTimer)
      activeSessions.delete(id)
    }
  }
  for (const [id, dispatchedAt] of dispatchedCalls.entries()) {
    if (now - dispatchedAt > DISPATCHED_TTL_MS) {
      dispatchedCalls.delete(id)
    }
  }
}

function scheduleSessionFinalize(sock, session) {
  const now = Date.now()
  if (!session.terminalSeenAt) {
    session.terminalSeenAt = now
  }
  const elapsed = now - session.terminalSeenAt
  const remainingCap = FINALIZE_MAX_WAIT_MS - elapsed
  const waitMs = Math.max(300, Math.min(FINALIZE_SETTLE_MS, remainingCap))

  if (session.finalizeTimer) {
    clearTimeout(session.finalizeTimer)
  }
  session.finalizeTimer = setTimeout(() => {
    finalizeAndDispatch(sock, session).catch(() => {})
  }, waitMs)
  session.finalizeTimer.unref?.()
}

// ─── SOCKET BINDING (RAW CB:call INTERCEPTOR) ─────────────────────────────────
export function bindCallDebugger(sock) {
  if (!sock?.ws || boundSockets.has(sock)) return
  boundSockets.add(sock)

  sock.ws.on('CB:call', (node) => {
    try {
      if (!isCallDebugEnabled()) return
      // Skip stale offline call replays delivered during reconnect catch-up.
      if (node?.attrs?.offline !== undefined) return

      const children = Array.isArray(node?.content) ? node.content : []
      const infoChild = children[0]
      const callId = infoChild?.attrs?.['call-id'] || node?.attrs?.id
      if (!callId) return

      pruneStaleSessions()

      // Hard guarantee: send at most ONE Call Debug report per callId.
      if (dispatchedCalls.has(callId)) return

      let session = activeSessions.get(callId)
      if (!session) {
        session = createSession(callId, Date.now())
        activeSessions.set(callId, session)
      }

      const result = harvestCallNode(session, node, sock)
      if (!result) return

      // Trigger or extend the post-call quiet settle timer once a true terminal stanza arrives.
      if (result.isTerminal || session.terminalSeenAt) {
        scheduleSessionFinalize(sock, session)
      }
    } catch (err) {
      logger.warn(`Call Debug stanza parse warning: ${err?.message || err}`)
    }
  })
}

export default {
  isCallDebugEnabled,
  setCallDebugEnabled,
  resolveSelfChatJid,
  bindCallDebugger,
  classifyIp,
  decodeBinaryEndpoint,
  extractEndpointsFromNode,
  serializeBinaryNode
}
