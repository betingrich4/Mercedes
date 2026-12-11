/**
 * @file utils/voipPlayer.js
 * Group VoIP audio streaming controller and YouTube audio resolver powered by elaina-baileys VoIP.
 */

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { pipeline } from 'node:stream/promises'
import { Readable, Transform } from 'node:stream'
import nodeDatachannel from 'node-datachannel'
import ffmpegStatic from 'ffmpeg-static'
import { encodeBinaryNode } from '@rexxhayanasi/elaina-baileys'
import {
  createCallManager,
  createAudioPlayer,
  createAudioResource,
  StreamType,
  AudioPlayerStatus,
  CallStatus
} from '@rexxhayanasi/elaina-baileys/voip'
import store from './store.js'

const execFileAsync = promisify(execFile)

if (!process.env.FFMPEG_PATH && ffmpegStatic) {
  process.env.FFMPEG_PATH = ffmpegStatic
}

const TEMP_DIR = path.join(os.tmpdir(), 'marimo-playcall')
export const MAX_DURATION_SEC = 3 * 60 * 60
export const MAX_AUDIO_BYTES = 150 * 1024 * 1024
const MAX_AUDIO_MB = Math.round(MAX_AUDIO_BYTES / (1024 * 1024))
const VOIP_SAMPLE_RATE = 16000
const VOIP_BYTES_PER_SEC = VOIP_SAMPLE_RATE * 2
const DOWNLOAD_TIMEOUT_MS = 120 * 1000
const TRANSCODE_TIMEOUT_MS = 120 * 1000
const PLAYER_TIMEOUT_MS = 15 * 1000
const STALE_FILE_AGE_MS = 6 * 60 * 60 * 1000
const YT_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/

class ValidationRejectionError extends Error {
  constructor(reason, message, details = {}) {
    super(message)
    this.name = 'ValidationRejectionError'
    this.reason = reason
    this.details = details
  }
}

const INNERTUBE_CLIENTS = [
  {
    name: 'ANDROID_VR',
    ua: 'com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip',
    client: {
      clientName: 'ANDROID_VR',
      clientVersion: '1.60.19',
      deviceMake: 'Oculus',
      deviceModel: 'Quest 3',
      androidSdkVersion: 32,
      osName: 'Android',
      osVersion: '12L',
      hl: 'id',
      gl: 'ID'
    }
  },
  {
    name: 'ANDROID',
    ua: 'com.google.android.youtube/20.10.38 (Linux; U; Android 15) gzip',
    client: {
      clientName: 'ANDROID',
      clientVersion: '20.10.38',
      androidSdkVersion: 35,
      osName: 'Android',
      osVersion: '15',
      hl: 'id',
      gl: 'ID'
    }
  },
  {
    name: 'IOS',
    ua: 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)',
    client: {
      clientName: 'IOS',
      clientVersion: '20.10.4',
      deviceMake: 'Apple',
      deviceModel: 'iPhone16,2',
      osName: 'iPhone',
      osVersion: '18.3.2.22D82',
      hl: 'id',
      gl: 'ID'
    }
  }
]

const CALL_STATE_LABELS = {
  [CallStatus.Offering]: 'Menyiapkan Berbincang Grup',
  [CallStatus.Ringing]: 'Menunggu Anggota Bergabung',
  [CallStatus.Waiting]: 'Ruang Tunggu',
  [CallStatus.Connecting]: 'Menghubungkan Audio',
  [CallStatus.Active]: 'Berbincang Aktif (Memutar)',
  [CallStatus.Ended]: 'Berakhir'
}

const IDLE_GRACE_MS = 15 * 1000

let callManager = null
let callManagerInitPromise = null
let attachedSock = null
let activeSession = null
let pendingCallStart = null
let pendingTeardownPromise = null
const pendingVoiceChatGroupJids = new Set()
const pendingOfferPhashByGroup = new Map()
const pendingGroupOffers = new Map()
const observedGroupOffers = new Map()
const observedCallIdToGroup = new Map()
const observedSocks = new WeakSet()

function safeUnlink(filePath) {
  if (!filePath) return
  fsp.unlink(filePath).catch(() => {})
}

async function pruneStaleTempFiles() {
  try {
    if (!fs.existsSync(TEMP_DIR)) return
    const now = Date.now()
    const entries = await fsp.readdir(TEMP_DIR, { withFileTypes: true })
    for (const ent of entries) {
      if (!ent.isFile()) continue
      const fullPath = path.join(TEMP_DIR, ent.name)
      try {
        const stat = await fsp.stat(fullPath)
        if (now - stat.mtimeMs > STALE_FILE_AGE_MS) {
          await fsp.unlink(fullPath)
        }
      } catch {}
    }
  } catch {}
}

/**
 * Formats seconds into `mm:ss` or `hh:mm:ss`.
 */
export function formatDurationClock(totalSeconds) {
  const sec = Math.max(0, Math.floor(Number(totalSeconds) || 0))
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = sec % 60
  const pad = (n) => String(n).padStart(2, '0')
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`
}

/**
 * Extracts and validates an 11-character YouTube video ID from common YouTube URLs.
 */
export function extractYouTubeVideoId(raw) {
  const text = String(raw || '').trim()
  if (!text) return null

  const normalized = /^(?:www\.|m\.|music\.)?(?:youtube\.com|youtu\.be)\//i.test(text)
    ? `https://${text}`
    : text

  let parsed
  try {
    parsed = new URL(normalized)
  } catch {
    return null
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null
  }

  const host = parsed.hostname.toLowerCase().replace(/^www\./, '')
  let videoId = ''

  if (host === 'youtu.be') {
    videoId = parsed.pathname.split('/').filter(Boolean)[0] || ''
  } else if (
    host === 'youtube.com' ||
    host === 'm.youtube.com' ||
    host === 'music.youtube.com' ||
    host === 'youtube-nocookie.com'
  ) {
    const segments = parsed.pathname.split('/').filter(Boolean)
    if (parsed.pathname === '/watch') {
      videoId = parsed.searchParams.get('v') || ''
    } else if (segments.length >= 2 && ['shorts', 'live', 'embed', 'v'].includes(segments[0])) {
      videoId = segments[1]
    }
  } else {
    return null
  }

  if (!YT_VIDEO_ID_RE.test(videoId)) return null
  return {
    videoId,
    canonicalUrl: `https://www.youtube.com/watch?v=${videoId}`
  }
}

function pickBestAudioFormat(adaptiveFormats = [], durationSec = 0) {
  const allAudio = adaptiveFormats.filter(
    (f) => typeof f?.mimeType === 'string' && f.mimeType.startsWith('audio/') && typeof f?.url === 'string' && f.url
  )
  if (!allAudio.length) return null

  const fitting = allAudio.filter((f) => {
    const len = Number(f.contentLength || 0)
    return len === 0 || len <= MAX_AUDIO_BYTES
  })
  const pool = fitting.length > 0 ? fitting : allAudio

  // Use a compact bitrate ceiling on >20m mixes so downloads stay fast and friendly for VoIP Opus.
  const bitrateCap = durationSec > 20 * 60 ? 96_000 : 192_000
  const withinCap = pool.filter((f) => Number(f.bitrate || 0) <= bitrateCap)
  if (withinCap.length > 0) {
    withinCap.sort((a, b) => Number(b.bitrate || 0) - Number(a.bitrate || 0))
    return withinCap[0]
  }

  pool.sort((a, b) => Number(a.bitrate || 0) - Number(b.bitrate || 0))
  return pool[0]
}

async function fetchYouTubeOembedMeta(canonicalUrl) {
  try {
    const res = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(canonicalUrl)}&format=json`, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(8000)
    })
    if (!res.ok) return null
    const data = await res.json()
    if (data && typeof data === 'object' && data.title) {
      return {
        title: String(data.title).trim(),
        author: String(data.author_name || 'YouTube').trim()
      }
    }
  } catch {}
  return null
}

async function fetchInnerTubeAudioCandidate(videoId) {
  let lastReason = 'Audio YouTube tidak tersedia dari InnerTube.'

  for (const profile of INNERTUBE_CLIENTS) {
    try {
      const res = await fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': profile.ua
        },
        body: JSON.stringify({
          videoId,
          context: { client: profile.client },
          contentCheckOk: true,
          racyCheckOk: true
        }),
        signal: AbortSignal.timeout(PLAYER_TIMEOUT_MS)
      })

      if (!res.ok) {
        lastReason = `Server YouTube merespons status HTTP ${res.status}.`
        continue
      }

      const data = await res.json()
      const playStatus = data?.playabilityStatus?.status
      if (playStatus !== 'OK') {
        lastReason = data?.playabilityStatus?.reason || `Video tidak dapat diputar (${playStatus || 'UNKNOWN'}).`
        continue
      }

      const details = data?.videoDetails || {}
      const durationSec = Number(details.lengthSeconds || 0)
      if (details.isLiveContent && durationSec === 0) {
        throw new ValidationRejectionError(
          'live_not_supported',
          'Siaran langsung (live stream) YouTube belum didukung untuk pemutaran panggilan.'
        )
      }
      if (durationSec > MAX_DURATION_SEC) {
        throw new ValidationRejectionError(
          'duration_exceeded',
          `Durasi audio (${formatDurationClock(durationSec)}) melebihi batas maksimal ${formatDurationClock(MAX_DURATION_SEC)}.`,
          { durationSec, maxDurationSec: MAX_DURATION_SEC }
        )
      }

      const format = pickBestAudioFormat(data?.streamingData?.adaptiveFormats, durationSec)
      if (!format) {
        lastReason = 'Stream audio langsung tidak ditemukan pada video ini.'
        continue
      }

      const declaredBytes = Number(format.contentLength || 0)
      if (declaredBytes > MAX_AUDIO_BYTES) {
        throw new ValidationRejectionError(
          'size_exceeded',
          `Ukuran stream audio melebihi batas maksimal ${MAX_AUDIO_MB} MB.`,
          { sizeBytes: declaredBytes, maxBytes: MAX_AUDIO_BYTES }
        )
      }

      return {
        videoId,
        title: String(details.title || `YouTube (${videoId})`).trim(),
        author: String(details.author || 'YouTube').trim(),
        durationSec,
        format,
        userAgent: profile.ua,
        lastReason: null
      }
    } catch (err) {
      if (err instanceof ValidationRejectionError) {
        throw err
      }
      lastReason = err?.message || lastReason
    }
  }

  return { unavailableReason: lastReason }
}

function isLikelyHtmlOrJsonPayload(chunk) {
  if (!chunk || chunk.length < 4) return false
  const head = Buffer.from(chunk.subarray(0, Math.min(chunk.length, 64))).toString('utf8').trimStart().toLowerCase()
  return head.startsWith('<!doctype') || head.startsWith('<html') || head.startsWith('{')
}

async function downloadAudioStreamToFile(streamUrl, { headers = {}, filePath }) {
  const res = await fetch(streamUrl, {
    headers,
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)
  })

  if (!res.ok || !res.body) {
    await res.body?.cancel?.().catch(() => {})
    return { ok: false, status: res.status }
  }

  const contentType = String(res.headers.get('content-type') || '').toLowerCase()
  if (contentType.includes('text/html') || contentType.includes('application/json')) {
    await res.body.cancel().catch(() => {})
    return { ok: false, status: 'invalid_content_type' }
  }

  const contentLen = Number(res.headers.get('content-length') || 0)
  if (contentLen > MAX_AUDIO_BYTES) {
    await res.body.cancel().catch(() => {})
    throw new ValidationRejectionError(
      'size_exceeded',
      `Ukuran audio YouTube melebihi batas maksimal ${MAX_AUDIO_MB} MB.`,
      { sizeBytes: contentLen, maxBytes: MAX_AUDIO_BYTES }
    )
  }

  let receivedBytes = 0
  const sizeLimiter = new Transform({
    transform(chunk, _enc, cb) {
      if (receivedBytes === 0 && isLikelyHtmlOrJsonPayload(chunk)) {
        cb(new Error('Upstream returned HTML/JSON error page instead of media'))
        return
      }
      receivedBytes += chunk.length
      if (receivedBytes > MAX_AUDIO_BYTES) {
        cb(
          new ValidationRejectionError(
            'size_exceeded',
            `Ukuran audio melebihi batas maksimal ${MAX_AUDIO_MB} MB saat pengunduhan.`,
            { sizeBytes: receivedBytes, maxBytes: MAX_AUDIO_BYTES }
          )
        )
        return
      }
      cb(null, chunk)
    }
  })

  try {
    await pipeline(Readable.fromWeb(res.body), sizeLimiter, fs.createWriteStream(filePath))
  } catch (err) {
    safeUnlink(filePath)
    if (err instanceof ValidationRejectionError) {
      throw err
    }
    return { ok: false, status: err?.message || 'stream_error' }
  }

  if (receivedBytes < 1024) {
    safeUnlink(filePath)
    return { ok: false, status: 'empty_payload' }
  }

  return {
    ok: true,
    sizeBytes: receivedBytes,
    contentType
  }
}

async function fetchFallbackAudioCandidates(canonicalUrl) {
  const candidates = []
  const endpoints = [
    {
      url: `https://apis.davidcyriltech.my.id/download/ytmp3?url=${encodeURIComponent(canonicalUrl)}`,
      mimetype: 'audio/mpeg',
      ext: 'mp3'
    },
    {
      url: `https://apis.davidcyriltech.my.id/download/ytmp4?url=${encodeURIComponent(canonicalUrl)}`,
      mimetype: 'video/mp4',
      ext: 'mp4'
    }
  ]

  for (const ep of endpoints) {
    try {
      const res = await fetch(ep.url, {
        headers: { 'User-Agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(25000)
      })
      if (!res.ok) continue
      const data = await res.json()
      const dlUrl = data?.result?.download_url
      if (data?.success && typeof dlUrl === 'string' && dlUrl) {
        candidates.push({
          url: dlUrl,
          mimetype: ep.mimetype,
          ext: ep.ext,
          title: typeof data?.result?.title === 'string' ? data.result.title.trim() : ''
        })
      }
    } catch {}
  }

  return candidates
}

async function downloadViaYtDlp(canonicalUrl, outputTemplate) {
  const ytdlpBin = process.env.YTDLP_PATH || 'yt-dlp'
  const args = [
    '--no-playlist',
    '--no-warnings',
    '--max-filesize', `${MAX_AUDIO_MB}M`,
    '-f', 'bestaudio/best',
    '-o', outputTemplate
  ]
  if (process.env.YT_COOKIES_PATH && fs.existsSync(process.env.YT_COOKIES_PATH)) {
    args.push('--cookies', process.env.YT_COOKIES_PATH)
  }
  args.push(canonicalUrl)

  try {
    await execFileAsync(ytdlpBin, args, {
      timeout: DOWNLOAD_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024
    })
  } catch {
    return null
  }

  const baseDir = path.dirname(outputTemplate)
  const prefix = path.basename(outputTemplate).replace(/\.\([^)]+\)$/, '').replace(/\.%\(ext\)s$/, '')
  try {
    const entries = await fsp.readdir(baseDir)
    const match = entries.find((name) => name.startsWith(prefix) && !name.endsWith('.part'))
    if (match) {
      return path.join(baseDir, match)
    }
  } catch {}
  return null
}

async function transcodeAudioToVoipPcm(inputPath, videoId) {
  const ffmpegBin = process.env.FFMPEG_PATH || ffmpegStatic || 'ffmpeg'
  const pcmPath = path.join(TEMP_DIR, `${videoId}-${Date.now()}.pcm`)
  const filterChains = [
    'volume=0.78,highpass=f=55,lowpass=f=7600,dynaudnorm=f=150:g=15:p=0.85:m=6,alimiter=limit=0.88',
    'volume=0.75,highpass=f=55,lowpass=f=7600',
    'volume=0.75'
  ]

  for (const af of filterChains) {
    try {
      await execFileAsync(
        ffmpegBin,
        [
          '-hide_banner',
          '-loglevel', 'error',
          '-y',
          '-i', inputPath,
          '-vn',
          '-af', af,
          '-f', 's16le',
          '-ar', String(VOIP_SAMPLE_RATE),
          '-ac', '1',
          pcmPath
        ],
        { timeout: TRANSCODE_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024 }
      )
      const stat = await fsp.stat(pcmPath).catch(() => null)
      if (stat && stat.size >= VOIP_BYTES_PER_SEC) {
        return {
          pcmPath,
          sizeBytes: stat.size,
          durationSec: Math.max(1, Math.round(stat.size / VOIP_BYTES_PER_SEC))
        }
      }
      safeUnlink(pcmPath)
    } catch {
      safeUnlink(pcmPath)
    }
  }

  return null
}

/**
 * Resolves a YouTube link, downloads its audio stream across multiple fallback tiers,
 * and pre-transcodes it into clipped-safe 16 kHz mono PCM for jitter-free VoIP streaming.
 */
export async function resolveAndDownloadYouTubeAudio(rawUrl) {
  const parsed = extractYouTubeVideoId(rawUrl)
  if (!parsed) {
    throw new ValidationRejectionError('unavailable', 'Tautan YouTube tidak valid atau ID video tidak dikenali.')
  }

  await pruneStaleTempFiles()
  await fsp.mkdir(TEMP_DIR, { recursive: true })

  const oembedPromise = fetchYouTubeOembedMeta(parsed.canonicalUrl)
  const candidate = await fetchInnerTubeAudioCandidate(parsed.videoId)

  let downloadedPath = null
  let downloadedMime = 'audio/mpeg'
  let title = candidate?.title || ''
  let author = candidate?.author || ''
  let knownDurationSec = Number(candidate?.durationSec || 0)

  if (candidate && candidate.format?.url) {
    const mime = candidate.format.mimeType.split(';')[0].trim()
    const ext = mime.includes('mp4') ? 'm4a' : mime.includes('webm') ? 'webm' : 'audio'
    const tier1Path = path.join(TEMP_DIR, `${parsed.videoId}-${Date.now()}.${ext}`)
    const tier1 = await downloadAudioStreamToFile(candidate.format.url, {
      headers: { 'User-Agent': candidate.userAgent },
      filePath: tier1Path
    })
    if (tier1.ok) {
      downloadedPath = tier1Path
      downloadedMime = mime
    } else {
      safeUnlink(tier1Path)
    }
  }

  if (!downloadedPath) {
    const fallbacks = await fetchFallbackAudioCandidates(parsed.canonicalUrl)
    for (const fb of fallbacks) {
      const fbPath = path.join(TEMP_DIR, `${parsed.videoId}-${Date.now()}.${fb.ext}`)
      const dl = await downloadAudioStreamToFile(fb.url, {
        headers: { 'User-Agent': 'Mozilla/5.0' },
        filePath: fbPath
      })
      if (dl.ok) {
        downloadedPath = fbPath
        downloadedMime = fb.mimetype
        if (!title && fb.title) title = fb.title
        break
      }
      safeUnlink(fbPath)
    }
  }

  if (!downloadedPath) {
    const ytdlpTemplate = path.join(TEMP_DIR, `${parsed.videoId}-${Date.now()}.%(ext)s`)
    const ytdlpPath = await downloadViaYtDlp(parsed.canonicalUrl, ytdlpTemplate)
    if (ytdlpPath) {
      downloadedPath = ytdlpPath
      downloadedMime = 'audio/webm'
    }
  }

  if (!downloadedPath) {
    throw new ValidationRejectionError(
      'unavailable',
      candidate?.unavailableReason || 'Audio YouTube tidak dapat diunduh dari seluruh sumber yang tersedia saat ini.'
    )
  }

  const oembed = await oembedPromise
  if (!title) title = oembed?.title || `YouTube (${parsed.videoId})`
  if (!author) author = oembed?.author || 'YouTube'

  const transcoded = await transcodeAudioToVoipPcm(downloadedPath, parsed.videoId)
  if (transcoded) {
    safeUnlink(downloadedPath)
    if (transcoded.durationSec > MAX_DURATION_SEC) {
      safeUnlink(transcoded.pcmPath)
      throw new ValidationRejectionError(
        'duration_exceeded',
        `Durasi audio (${formatDurationClock(transcoded.durationSec)}) melebihi batas maksimal ${formatDurationClock(MAX_DURATION_SEC)}.`,
        { durationSec: transcoded.durationSec, maxDurationSec: MAX_DURATION_SEC }
      )
    }
    return {
      videoId: parsed.videoId,
      url: parsed.canonicalUrl,
      title,
      author,
      durationSec: knownDurationSec || transcoded.durationSec,
      mimetype: 'audio/pcm',
      sizeBytes: transcoded.sizeBytes,
      filePath: transcoded.pcmPath,
      rawType: true
    }
  }

  const stat = await fsp.stat(downloadedPath).catch(() => null)
  return {
    videoId: parsed.videoId,
    url: parsed.canonicalUrl,
    title,
    author,
    durationSec: knownDurationSec,
    mimetype: downloadedMime,
    sizeBytes: stat?.size || 0,
    filePath: downloadedPath,
    rawType: false
  }
}

function clearSessionIdleTimer(session) {
  if (session?.idleTimer) {
    clearTimeout(session.idleTimer)
    session.idleTimer = null
  }
}

function cleanupSessionFiles(session) {
  if (!session?.fileMap) return
  for (const filePath of session.fileMap.keys()) {
    safeUnlink(filePath)
  }
  session.fileMap.clear()
}

function teardownActiveSession(reason = 'cleanup') {
  if (!activeSession) return
  const session = activeSession
  activeSession = null
  clearSessionIdleTimer(session)
  session.replacingTrack = true
  try {
    session.player?.stop?.()
  } catch {}
  try {
    session.subscription?.unsubscribe?.()
  } catch {}
  const hangupPromise = Promise.resolve(session.call?.hangup?.()).catch(() => {})
  pendingTeardownPromise = Promise.race([
    hangupPromise,
    new Promise((resolve) => {
      const t = setTimeout(resolve, 2500)
      t.unref?.()
    })
  ]).finally(() => {
    pendingTeardownPromise = null
  })
  cleanupSessionFiles(session)
}

function reconcileActiveSession() {
  if (!activeSession) return null
  if (activeSession.call?.status === CallStatus.Ended) {
    const stale = activeSession
    activeSession = null
    clearSessionIdleTimer(stale)
    stale.replacingTrack = true
    try {
      stale.player?.stop?.()
    } catch {}
    try {
      stale.subscription?.unsubscribe?.()
    } catch {}
    cleanupSessionFiles(stale)
    return null
  }
  return activeSession
}

function removePendingOnlyById(callId) {
  if (!callId) return
  const groupJid = observedCallIdToGroup.get(callId)
  if (!groupJid) return
  const pending = pendingGroupOffers.get(groupJid)
  if (pending && (pending.callId === callId || pending.id === callId)) {
    pendingGroupOffers.delete(groupJid)
  }
}

function removeObservedCallById(callId) {
  if (!callId) return
  const groupJid = observedCallIdToGroup.get(callId)
  if (!groupJid) return
  observedCallIdToGroup.delete(callId)
  const observed = observedGroupOffers.get(groupJid)
  if (observed?.callId === callId) {
    observedGroupOffers.delete(groupJid)
  }
  const pending = pendingGroupOffers.get(groupJid)
  if (pending && (pending.callId === callId || pending.id === callId)) {
    pendingGroupOffers.delete(groupJid)
  }
}

function extractOfferGroupJid(node, child) {
  const direct = child?.attrs?.['group-jid']
  if (direct && String(direct).endsWith('@g.us')) return String(direct)
  if (Array.isArray(child?.content)) {
    const groupInfo = child.content.find((c) => c && typeof c === 'object' && c.tag === 'group_info')
    const nested = groupInfo?.attrs?.['group-jid']
    if (nested && String(nested).endsWith('@g.us')) return String(nested)
  }
  const from = node?.attrs?.from
  if (from && String(from).endsWith('@g.us')) return String(from)
  return ''
}

function pruneExpiredObservedOffers() {
  const now = Date.now()
  for (const [groupJid, entry] of observedGroupOffers.entries()) {
    if (!entry || now - Number(entry.observedAt || 0) > STALE_FILE_AGE_MS) {
      observedGroupOffers.delete(groupJid)
      if (entry?.callId) observedCallIdToGroup.delete(entry.callId)
    }
  }
}

function recordIncomingOfferNode(node) {
  if (node?.tag !== 'call' || !Array.isArray(node.content)) return
  pruneExpiredObservedOffers()
  for (const child of node.content) {
    if (!child || typeof child !== 'object') continue
    const callId = child.attrs?.['call-id']
    if (child.tag === 'offer') {
      const groupJid = extractOfferGroupJid(node, child)
      if (!groupJid || !callId) continue
      const prev = observedGroupOffers.get(groupJid)
      if (prev?.callId && prev.callId !== callId) {
        observedCallIdToGroup.delete(prev.callId)
      }
      observedGroupOffers.set(groupJid, {
        groupJid,
        callId,
        creator: child.attrs?.['call-creator'] || node.attrs?.from || '',
        node,
        observedAt: Date.now()
      })
      observedCallIdToGroup.set(callId, groupJid)
      continue
    }
    if (child.tag === 'terminate') {
      const reason = String(child.attrs?.reason || '').toLowerCase()
      if (reason === 'group_call_ended' || reason === 'ended_by_creator') {
        removeObservedCallById(callId)
      } else {
        removePendingOnlyById(callId)
      }
    } else if (child.tag === 'reject' && !child.attrs?.reason) {
      removePendingOnlyById(callId)
    }
  }
}

/**
 * Passively tracks incoming group Voice Chat offers on the socket so `!playcall` can join
 * existing Voice Chats opened before `CallManager` was initialized.
 */
export function bindVoiceChatObserver(sock) {
  if (!sock?.ws?.on || observedSocks.has(sock)) return
  observedSocks.add(sock)

  const onCallNode = (node) => {
    recordIncomingOfferNode(node)
  }
  sock.ws.on('CB:call', onCallNode)
  sock.registerSocketEndHandler?.(() => {
    observedGroupOffers.clear()
    observedCallIdToGroup.clear()
    pendingGroupOffers.clear()
  })
}

/**
 * Converts outgoing group call `<offer>` stanzas into WhatsApp Group Voice Chat ("Berbincang Grup")
 * by adding `lightweight="1"` and `<silence reason="lightweight"/>` when initiated for a tracked group.
 */
export function applyVoiceChatOfferTransform(
  node,
  trackedGroupJids = pendingVoiceChatGroupJids,
  phashMap = pendingOfferPhashByGroup
) {
  if (node?.tag !== 'call' || !Array.isArray(node.content)) return node
  let transformed = false
  const nextContent = node.content.map((child) => {
    if (child?.tag !== 'offer') return child
    const groupJid = child.attrs?.['group-jid']
    if (!groupJid || (trackedGroupJids && !trackedGroupJids.has(groupJid))) return child

    transformed = true
    const attrs = { ...child.attrs, lightweight: '1' }
    const phash = phashMap?.get?.(groupJid)
    if (phash && !attrs.phash) {
      attrs.phash = phash
    }
    const inner = Array.isArray(child.content) ? [...child.content] : []
    if (!inner.some((entry) => entry?.tag === 'silence')) {
      const silenceNode = { tag: 'silence', attrs: { reason: 'lightweight' } }
      const insertIdx = inner.findIndex((entry) => entry?.tag === 'net' || entry?.tag === 'group_info')
      if (insertIdx >= 0) inner.splice(insertIdx, 0, silenceNode)
      else inner.push(silenceNode)
    }
    return { ...child, attrs, content: inner }
  })

  return transformed ? { ...node, content: nextContent } : node
}

function normalizeRelayTe2Node(relayNode) {
  const hasUdpTe2 = relayNode.content.some(
    (entry) => entry?.tag === 'te2' && (entry.attrs?.protocol == null || String(entry.attrs.protocol) === '0')
  )
  let relayChanged = false
  const nextRelayContent = []

  for (const entry of relayNode.content) {
    if (entry?.tag !== 'te2') {
      nextRelayContent.push(entry)
      continue
    }
    const proto = entry.attrs?.protocol
    if (hasUdpTe2 && proto != null && String(proto) !== '0') {
      relayChanged = true
      continue
    }
    const resolvedTokenId = entry.attrs?.token_id ?? entry.attrs?.xtoken_id ?? '0'
    const resolvedAuthTokenId = entry.attrs?.auth_token_id ?? resolvedTokenId
    if (entry.attrs?.token_id == null || entry.attrs?.auth_token_id == null) {
      relayChanged = true
      nextRelayContent.push({
        ...entry,
        attrs: {
          ...(entry.attrs || {}),
          token_id: String(resolvedTokenId),
          auth_token_id: String(resolvedAuthTokenId)
        }
      })
    } else {
      nextRelayContent.push(entry)
    }
  }

  return relayChanged ? { ...relayNode, content: nextRelayContent } : relayNode
}

function normalizeGroupInfoNode(groupNode) {
  const groupAttrs = { ...(groupNode.attrs || {}) }
  let groupChanged = false
  if (groupAttrs['transaction-id'] == null) {
    groupAttrs['transaction-id'] = '1'
    groupChanged = true
  }
  if (groupAttrs['connected-limit'] == null) {
    groupAttrs['connected-limit'] = '32'
    groupChanged = true
  }
  return groupChanged ? { ...groupNode, attrs: groupAttrs } : groupNode
}

/**
 * Recursively normalizes WhatsApp Voice Chat `<ack>` and `<call>` (e.g. `<group_update>`)
 * stanzas so `baileys-voip` deserializes `<relay>` and `<group_info>` without failing on
 * omitted attributes:
 * - Drops TCP `<te2 protocol="1">` entries when UDP `<te2>` entries exist (`node-datachannel` uses UDP).
 * - Fills omitted `token_id` (falling back to `xtoken_id ?? '0'`) and `auth_token_id` on `<te2>`.
 * - Preserves fallback `transaction-id` / `connected-limit` defaults on `<group_info>` if missing.
 */
export function normalizeVoiceChatGroupAck(node) {
  if (!node || typeof node !== 'object') return node
  let current = node

  if (current.tag === 'relay' && Array.isArray(current.content)) {
    current = normalizeRelayTe2Node(current)
  } else if (current.tag === 'group_info') {
    current = normalizeGroupInfoNode(current)
  }

  if (!Array.isArray(current.content)) return current
  let childChanged = false
  const nextContent = current.content.map((child) => {
    const nextChild = normalizeVoiceChatGroupAck(child)
    if (nextChild !== child) childChanged = true
    return nextChild
  })

  return childChanged ? { ...current, content: nextContent } : current
}

function createVoiceChatWsProxy(ws) {
  const wrapperMap = new WeakMap()

  const wrapListener = (event, fn) => {
    if (typeof fn !== 'function' || typeof event !== 'string' || !event.startsWith('TAG:')) {
      return fn
    }
    const reqId = event.slice(4)
    const existing = wrapperMap.get(fn)
    if (existing) return existing

    const wrapped = (node, ...rest) => {
      if (node && (node.tag === 'ack' || node.tag === 'receipt' || node.tag === 'iq')) {
        if (node.attrs?.class === 'call') {
          return fn(normalizeVoiceChatGroupAck(node), ...rest)
        }
      }
      return fn(node, ...rest)
    }
    wrapperMap.set(fn, wrapped)
    return wrapped
  }

  return new Proxy(ws, {
    get(target, prop, receiver) {
      if (prop === 'on' || prop === 'addListener' || prop === 'once' || prop === 'prependListener' || prop === 'prependOnceListener') {
        return (event, fn) => target[prop](event, wrapListener(event, fn))
      }
      if (prop === 'off' || prop === 'removeListener') {
        return (event, fn) => {
          const mapped = typeof fn === 'function' ? wrapperMap.get(fn) || fn : fn
          if (typeof fn === 'function') wrapperMap.delete(fn)
          return target[prop](event, mapped)
        }
      }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    }
  })
}

function createVoiceChatLoggerAdapter() {
  const adapter = {
    level: 'silent',
    child: () => adapter,
    trace: () => {},
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {}
  }
  return adapter
}

const SESSION_OP_TIMEOUT_MS = 8000

function withTimeout(promise, ms, label = 'operation') {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms)
      timer.unref?.()
    })
  ])
}

async function assertSessionsResilient(sock, jids, force = false) {
  if (typeof sock?.assertSessions !== 'function') return false
  const unique = [...new Set((jids || []).filter(Boolean))]
  if (unique.length === 0) return false

  try {
    return await withTimeout(sock.assertSessions(unique, force), SESSION_OP_TIMEOUT_MS, 'assertSessions')
  } catch {
    const results = await Promise.allSettled(
      unique.map((jid) => withTimeout(sock.assertSessions([jid], force), SESSION_OP_TIMEOUT_MS, 'assertSession'))
    )
    return results.some((r) => r.status === 'fulfilled' && r.value)
  }
}

async function getUSyncDevicesResilient(sock, jids, useCache = true, ignoreZeroDevices = false) {
  if (typeof sock?.getUSyncDevices !== 'function') return []
  const unique = [...new Set((jids || []).filter(Boolean))]
  if (unique.length === 0) return []

  try {
    const res = await withTimeout(
      sock.getUSyncDevices(unique, useCache, ignoreZeroDevices),
      SESSION_OP_TIMEOUT_MS,
      'getUSyncDevices'
    )
    return Array.isArray(res) ? res : []
  } catch {
    const settled = await Promise.allSettled(
      unique.map((jid) => withTimeout(sock.getUSyncDevices([jid], useCache, ignoreZeroDevices), 5000, 'getUSyncDevice'))
    )
    const collected = []
    for (const item of settled) {
      if (item.status === 'fulfilled' && Array.isArray(item.value)) {
        collected.push(...item.value)
      }
    }
    return collected
  }
}

function warmGroupCallSessions(sock, rawJids = []) {
  const toBare = (jid) => String(jid || '').trim().replace(/:\d+@/, '@')
  const targets = [...new Set((rawJids || []).map(toBare).filter((j) => j.endsWith('@lid') || j.endsWith('@s.whatsapp.net')))]
  if (!sock || targets.length === 0) return

  const chunkSize = 10
  void (async () => {
    for (let i = 0; i < targets.length && i < 30; i += chunkSize) {
      const slice = targets.slice(i, i + chunkSize)
      const devices = await getUSyncDevicesResilient(sock, slice, true, false).catch(() => [])
      const deviceJids = devices.map((d) => d?.jid).filter(Boolean)
      const toAssert = deviceJids.length > 0 ? deviceJids : slice
      await assertSessionsResilient(sock, toAssert, false).catch(() => {})
    }
  })()
}

function createVoiceChatSignalRepositoryProxy(signalRepository, sock) {
  if (!signalRepository || typeof signalRepository !== 'object') return signalRepository
  const toNodeBuffer = (value) => {
    if (!value || Buffer.isBuffer(value)) return value
    if (ArrayBuffer.isView(value)) {
      return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
    }
    return Buffer.from(value)
  }

  return new Proxy(signalRepository, {
    get(target, prop, receiver) {
      if (prop === 'decryptMessage' && typeof target.decryptMessage === 'function') {
        return async (args) => {
          if (args && args.ciphertext != null && !Buffer.isBuffer(args.ciphertext)) {
            return await target.decryptMessage({ ...args, ciphertext: toNodeBuffer(args.ciphertext) })
          }
          return await target.decryptMessage(args)
        }
      }
      if (prop === 'encryptMessage' && typeof target.encryptMessage === 'function') {
        return async (args) => {
          const normalizedArgs = args && args.data != null && !Buffer.isBuffer(args.data)
            ? { ...args, data: toNodeBuffer(args.data) }
            : args
          try {
            return await target.encryptMessage(normalizedArgs)
          } catch (err) {
            if (normalizedArgs?.jid && typeof sock?.assertSessions === 'function') {
              await assertSessionsResilient(sock, [normalizedArgs.jid], true).catch(() => {})
              return await target.encryptMessage(normalizedArgs)
            }
            throw err
          }
        }
      }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    }
  })
}

function createVoiceChatSocketProxy(sock) {
  const wsProxy = createVoiceChatWsProxy(sock.ws)
  const signalProxy = createVoiceChatSignalRepositoryProxy(sock.signalRepository, sock)
  const wasmLogger = createVoiceChatLoggerAdapter()
  return new Proxy(sock, {
    get(target, prop, receiver) {
      if (prop === 'ws') {
        return wsProxy
      }
      if (prop === 'signalRepository') {
        return signalProxy
      }
      if (prop === 'logger') {
        return wasmLogger
      }
      if (prop === 'assertSessions' && typeof target.assertSessions === 'function') {
        return async (jids, force) => await assertSessionsResilient(target, jids, force)
      }
      if (prop === 'getUSyncDevices' && typeof target.getUSyncDevices === 'function') {
        return async (jids, useCache, ignoreZeroDevices) =>
          await getUSyncDevicesResilient(target, jids, useCache, ignoreZeroDevices)
      }
      if (prop === 'onUnexpectedError') {
        return (err, ctx) => {
          if (typeof target.onUnexpectedError === 'function') {
            return target.onUnexpectedError(err, ctx)
          }
        }
      }
      if (prop === 'setCallStanzaHandler' && typeof target.setCallStanzaHandler === 'function') {
        return (handler) => {
          if (typeof handler !== 'function') {
            return target.setCallStanzaHandler(handler)
          }
          return target.setCallStanzaHandler(async (node) => await handler(normalizeVoiceChatGroupAck(node)))
        }
      }
      if (prop === 'sendNode') {
        return async (node) => await target.sendNode(applyVoiceChatOfferTransform(node))
      }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    }
  })
}

const RELAY_FINGERPRINT =
  'F9:CA:0C:98:A3:CC:71:D6:42:CE:5A:E2:53:D2:15:20:D3:1B:BA:D8:57:A4:F0:AF:BE:0B:FB:F3:6B:0C:A0:68'
const RELAY_SHED_ALL_BYTES = 24_000
const FAUX_WEB_RELAY_PORT = 3478
const TRUE_WEB_RELAY_PORT = 3480

function getRelayCandidatePorts(ip, port) {
  if (port === FAUX_WEB_RELAY_PORT && ip !== '157.240.24.133') {
    return [TRUE_WEB_RELAY_PORT, FAUX_WEB_RELAY_PORT]
  }
  return [port]
}

export function buildRelayAnswerSdp(offer, { ip, port, iceUfrag, icePwd }) {
  if (!/^[\da-f:.]+$/i.test(ip) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid relay address: ${ip}:${port}`)
  }
  if (!/^\S+$/.test(iceUfrag) || !/^\S+$/.test(icePwd)) {
    throw new Error('Invalid relay ICE credentials')
  }
  const candidateLines = getRelayCandidatePorts(ip, port).map((candidatePort, index) => {
    const priority = 2122262783 - index * 65536
    return `a=candidate:${index + 2} 1 udp ${priority} ${ip} ${candidatePort} typ host generation 0 network-cost 5`
  })
  return offer
    .trimEnd()
    .split(/\r?\n/)
    .filter((line) => !/^a=(?:candidate:|end-of-candidates$|ice-options:)/.test(line))
    .map((line) => {
      if (line === 'a=setup:actpass') return 'a=setup:passive'
      if (line.startsWith('a=ice-ufrag:')) return `a=ice-ufrag:${iceUfrag}`
      if (line.startsWith('a=ice-pwd:')) return `a=ice-pwd:${icePwd}`
      if (line.startsWith('a=fingerprint:')) return `a=fingerprint:sha-256 ${RELAY_FINGERPRINT}`
      if (line.startsWith('a=max-message-size:')) return 'a=max-message-size:1500'
      return line
    })
    .concat(...candidateLines, 'a=end-of-candidates', '')
    .join('\r\n')
}

function createVoiceChatRelayDialer(timeoutMs = 18_000) {
  return (endpoint, events) => {
    return new Promise((resolve, reject) => {
      let closed = false
      let opened = false
      let peer = null

      const finish = (reason) => {
        if (closed) return
        closed = true
        clearTimeout(timer)
        if (!opened) {
          reject(new Error(reason ?? 'Relay channel closed before opening'))
        }
        try {
          peer?.close?.()
        } finally {
          events.onClose(reason)
        }
      }

      const timer = setTimeout(() => finish('Timed out opening the relay channel'), timeoutMs)
      timer.unref?.()

      try {
        const pc = new nodeDatachannel.PeerConnection('baileys-voip-relay', {
          iceServers: [],
          disableAutoNegotiation: true
        })
        peer = pc

        pc.onStateChange((state) => {
          if (state === 'failed') finish('Relay peer connection failed')
          if (state === 'closed') finish()
        })

        pc.onIceStateChange((state) => {
          if (state === 'failed') finish('Relay ICE connection failed')
        })

        const channel = pc.createDataChannel('pre-negotiated', {
          negotiated: true,
          id: 0,
          maxRetransmits: 0,
          unordered: true
        })

        channel.onOpen(() => {
          if (closed || opened) return
          opened = true
          clearTimeout(timer)
          resolve({
            send(packet) {
              if (closed || !channel.isOpen()) return
              if (channel.bufferedAmount() > RELAY_SHED_ALL_BYTES) return
              const buf = Buffer.from(packet.buffer, packet.byteOffset, packet.byteLength)
              try {
                channel.sendMessageBinary(buf)
              } catch (err) {
                if (channel.isOpen()) throw err
              }
            },
            close: () => finish(),
            bufferedAmount: () => (closed || !channel.isOpen() ? 0 : channel.bufferedAmount())
          })
        })

        channel.onClosed(() => finish())
        channel.onError((err) => finish(`Relay data channel failed: ${err || 'unknown'}`))
        channel.onMessage((message) => {
          if (!closed && typeof message !== 'string') {
            events.onPacket(message instanceof ArrayBuffer ? new Uint8Array(message) : message)
          }
        })

        pc.onLocalDescription((sdp) => {
          if (closed) return
          try {
            const answerSdp = buildRelayAnswerSdp(sdp, endpoint)
            pc.setRemoteDescription(answerSdp, 'answer')
          } catch (err) {
            finish(`Could not negotiate the relay connection: ${err?.message || err}`)
          }
        })

        pc.setLocalDescription('offer')
      } catch (err) {
        finish(`Could not negotiate the relay connection: ${err?.message || err}`)
      }
    })
  }
}

function isValidGroupCallTargetJid(jid) {
  if (!jid || (!jid.endsWith('@lid') && !jid.endsWith('@s.whatsapp.net'))) return false
  const user = jid.split('@')[0]?.split(':')[0] || ''
  if (!user || user === '0') return false
  if (/^1313555\d{4}$|^131655500\d{2}$/.test(user)) return false
  return true
}

async function resolveGroupVoiceChatPhash(sock, groupJid, resolvedMeta) {
  if (typeof sock?.groupQuery === 'function') {
    try {
      const res = await withTimeout(
        sock.groupQuery(groupJid, 'get', [{ tag: 'query', attrs: { request: 'interactive' } }]),
        6000,
        'groupQueryPhash'
      )
      const groupNode = Array.isArray(res?.content)
        ? res.content.find((c) => c && typeof c === 'object' && c.tag === 'group')
        : null
      const serverPhash = groupNode?.attrs?.phash || groupNode?.attrs?.p_hash
      if (typeof serverPhash === 'string' && serverPhash.trim()) {
        return serverPhash.trim()
      }
    } catch {}
  }

  const participants = (resolvedMeta?.participants || [])
    .map((p) => {
      const candidate = p?.lid || p?.id || p?.jid || p?.phoneNumber
      return candidate ? String(candidate).trim().replace(/:\d+@/, '@') : ''
    })
    .filter((j) => isValidGroupCallTargetJid(j))
  if (participants.length === 0) return null

  const unique = [...new Set(participants)].sort()
  const digest = createHash('sha256').update(unique.join('')).digest('base64')
  return '2:' + digest.slice(0, 6)
}

function collectRemoteGroupTargets(sock, resolvedMeta, preferredJids = []) {
  const toBare = (jid) => String(jid || '').trim().replace(/:\d+@/, '@')
  const selfIds = new Set(
    [sock.authState?.creds?.me?.id, sock.authState?.creds?.me?.jid, sock.authState?.creds?.me?.lid, sock.user?.id, sock.user?.lid]
      .map(toBare)
      .filter(Boolean)
  )
  const preferredList = Array.isArray(preferredJids) ? preferredJids : [preferredJids]
  const preferredSet = new Set(preferredList.map(toBare).filter(Boolean))
  const seen = new Set()
  const lidTargets = []
  const pnTargets = []
  let preferredTarget = null

  for (const participant of resolvedMeta?.participants || []) {
    const id = toBare(participant?.id || participant?.jid || participant?.lid || participant?.phoneNumber)
    const lid = toBare(participant?.lid)
    const pn = toBare(participant?.phoneNumber)
    if (!id && !lid && !pn) continue
    if ([id, lid, pn].some((candidate) => candidate && selfIds.has(candidate))) continue
    const chosen = (lid && lid.endsWith('@lid')) ? lid : (isValidGroupCallTargetJid(id) ? id : pn)
    if (!isValidGroupCallTargetJid(chosen) || seen.has(chosen)) continue
    seen.add(chosen)

    const isPreferred = [chosen, id, lid, pn].some((candidate) => candidate && preferredSet.has(candidate))
    if (isPreferred && !preferredTarget) {
      preferredTarget = chosen
      continue
    }
    if (chosen.endsWith('@lid')) {
      lidTargets.push(chosen)
    } else {
      pnTargets.push(chosen)
    }
  }

  const ordered = [...lidTargets, ...pnTargets]
  return preferredTarget ? [preferredTarget, ...ordered] : ordered
}

async function ensureCallManager(sock) {
  if (!sock?.ws) {
    throw new Error('Koneksi WhatsApp belum siap untuk memulai sesi Berbincang Grup.')
  }

  bindVoiceChatObserver(sock)

  if (callManager && attachedSock === sock) {
    return callManager
  }

  if (callManagerInitPromise) {
    return await callManagerInitPromise
  }

  callManagerInitPromise = (async () => {
    if (callManager && attachedSock !== sock) {
      teardownActiveSession('socket_reattached')
      const oldManager = callManager
      callManager = null
      attachedSock = null
      await oldManager.destroy().catch(() => {})
    }

    const voipSock = createVoiceChatSocketProxy(sock)
    const manager = createCallManager(voipSock, { dialRelay: createVoiceChatRelayDialer(18_000) })
    manager.on('error', () => {})
    manager.on('incoming', (incoming) => {
      if (!incoming?.isGroup || !incoming.groupJid) return
      pendingGroupOffers.set(incoming.groupJid, {
        call: incoming,
        callId: incoming.id,
        receivedAt: Date.now()
      })
      observedCallIdToGroup.set(incoming.id, incoming.groupJid)
    })
    manager.on('missed', (callId) => {
      removePendingOnlyById(callId)
    })
    manager.on('endedElsewhere', (callId) => {
      removePendingOnlyById(callId)
    })

    callManager = manager
    attachedSock = sock
    sock.registerSocketEndHandler?.(() => {
      teardownActiveSession('socket_closed')
    })
    return manager
  })()

  try {
    return await callManagerInitPromise
  } finally {
    callManagerInitPromise = null
  }
}

function startTrackPlayback(session, track) {
  clearSessionIdleTimer(session)
  if (!process.env.FFMPEG_PATH && ffmpegStatic) {
    process.env.FFMPEG_PATH = ffmpegStatic
  }
  const resource = track.rawType
    ? createAudioResource(fs.createReadStream(track.filePath, { highWaterMark: 64 * 1024 }), {
        inputType: StreamType.Raw,
        metadata: track
      })
    : createAudioResource(track.filePath, { metadata: track })
  session.currentTrack = track
  session.currentResource = resource
  session.playbackStarted = true
  session.player.play(resource)
}

function ensureSessionPlayback(session) {
  if (!session || activeSession !== session || session.call.status === CallStatus.Ended) return
  const hasRemoteParticipant = session.call.status === CallStatus.Active || (session.call.participants?.length || 0) > 1
  if (!hasRemoteParticipant) return

  if (session.player.state.status === AudioPlayerStatus.AutoPaused) {
    session.player.unpause()
    return
  }

  if (session.currentTrack && session.player.state.status === AudioPlayerStatus.Idle && !session.replacingTrack) {
    session.replacingTrack = true
    try {
      startTrackPlayback(session, session.currentTrack)
    } finally {
      session.replacingTrack = false
    }
  }
}

function advanceSessionQueue(session) {
  clearSessionIdleTimer(session)
  const finishedPath = session.currentTrack?.filePath
  if (finishedPath) {
    session.fileMap.delete(finishedPath)
    safeUnlink(finishedPath)
  }
  session.currentTrack = null
  session.currentResource = null

  if (session.queue.length > 0 && session.call.status !== CallStatus.Ended) {
    const nextTrack = session.queue.shift()
    const shouldPlayNow =
      session.playbackStarted ||
      session.call.status === CallStatus.Active ||
      (session.call.participants?.length || 0) > 1
    if (shouldPlayNow) {
      session.replacingTrack = true
      try {
        startTrackPlayback(session, nextTrack)
      } finally {
        session.replacingTrack = false
      }
    } else {
      session.currentTrack = nextTrack
    }
    return
  }

  if (activeSession === session && session.call.status !== CallStatus.Ended) {
    session.idleTimer = setTimeout(() => {
      session.idleTimer = null
      if (activeSession !== session || session.currentTrack || session.queue.length > 0) return
      session.call.hangup().catch(() => {})
    }, IDLE_GRACE_MS)
    session.idleTimer.unref?.()
  }
}

function attachCallLifecycle(session) {
  const { call, player, sock } = session

  call.on('error', () => {})

  call.on('participantJoin', (participant) => {
    if (participant?.jid && sock) {
      warmGroupCallSessions(sock, [participant.jid])
    }
    ensureSessionPlayback(session)
  })

  call.on('rosterUpdate', (update) => {
    if (sock && Array.isArray(update?.participants)) {
      const joining = update.participants.map((p) => p?.jid).filter(Boolean)
      if (joining.length > 0) {
        warmGroupCallSessions(sock, joining)
      }
    }
    ensureSessionPlayback(session)
  })

  call.on('debug', (event) => {
    if (event?.type === 'groupRekeyFailed' && sock && call.status !== CallStatus.Ended) {
      const rosterJids = (call.groupState?.snapshot?.participants || []).map((p) => p?.jid).filter(Boolean)
      if (rosterJids.length > 0) {
        warmGroupCallSessions(sock, rosterJids)
      }
    }
  })

  player.on('error', () => {
    if (activeSession === session) {
      advanceSessionQueue(session)
    }
  })

  call.on('stateChange', (_oldState, newState) => {
    if (activeSession !== session) return

    if (newState.status === CallStatus.Active) {
      ensureSessionPlayback(session)
      return
    }

    if (newState.status === CallStatus.Ended) {
      activeSession = null
      clearSessionIdleTimer(session)
      session.replacingTrack = true
      try {
        player.stop()
      } catch {}
      try {
        session.subscription?.unsubscribe?.()
      } catch {}
      cleanupSessionFiles(session)
    }
  })

  player.on(AudioPlayerStatus.Idle, () => {
    if (activeSession !== session || !session.playbackStarted || session.replacingTrack) {
      return
    }
    advanceSessionQueue(session)
  })
}

/**
 * Returns conflict metadata if the bot is already running or starting a group Voice Chat in another group.
 */
export function getPlayCallConflict(groupJid) {
  const session = reconcileActiveSession()
  if (session && session.groupJid !== groupJid) {
    return {
      active: true,
      sameGroup: false,
      starting: false,
      activeGroupJid: session.groupJid,
      activeGroupName: session.groupName || session.groupJid
    }
  }
  if (pendingCallStart && pendingCallStart.groupJid !== groupJid) {
    return {
      active: true,
      sameGroup: false,
      starting: true,
      activeGroupJid: pendingCallStart.groupJid,
      activeGroupName: pendingCallStart.groupName || pendingCallStart.groupJid
    }
  }
  return null
}

async function resetCallManager(sock) {
  if (callManager) {
    const oldManager = callManager
    callManager = null
    attachedSock = null
    await oldManager.destroy().catch(() => {})
  }
  return await ensureCallManager(sock)
}

async function tryJoinExistingGroupVoiceChat(manager, sock, groupJid) {
  let activeMgr = manager
  let pendingEntry = pendingGroupOffers.get(groupJid)

  if (!pendingEntry || !activeMgr.ringing?.has(pendingEntry.callId)) {
    const observed = observedGroupOffers.get(groupJid)
    if (observed?.node) {
      const replayNode = {
        ...observed.node,
        attrs: { ...(observed.node.attrs || {}) }
      }
      delete replayNode.attrs.offline

      pendingVoiceChatGroupJids.add(groupJid)
      try {
        await activeMgr.ingest(encodeBinaryNode(replayNode)).catch(() => {})
      } finally {
        pendingVoiceChatGroupJids.delete(groupJid)
      }
      pendingEntry = pendingGroupOffers.get(groupJid)

      // If this VoipEngine already saw/ended that callId before !pc stop while humans remain in the Voice Chat,
      // recreate CallManager once and replay the observed offer into a clean engine instance.
      if ((!pendingEntry || !activeMgr.ringing?.has(pendingEntry.callId)) && !reconcileActiveSession() && sock) {
        try {
          activeMgr = await resetCallManager(sock)
          pendingVoiceChatGroupJids.add(groupJid)
          try {
            await activeMgr.ingest(encodeBinaryNode(replayNode)).catch(() => {})
          } finally {
            pendingVoiceChatGroupJids.delete(groupJid)
          }
          pendingEntry = pendingGroupOffers.get(groupJid)
        } catch {}
      }
    }
  }

  if (!pendingEntry?.call || !activeMgr.ringing?.has(pendingEntry.callId)) {
    return { call: null, manager: activeMgr }
  }

  try {
    const joinedCall = await pendingEntry.call.accept()
    pendingGroupOffers.delete(groupJid)
    return { call: joinedCall, manager: activeMgr }
  } catch {
    removeObservedCallById(pendingEntry.callId)
    pendingGroupOffers.delete(groupJid)
    return { call: null, manager: activeMgr }
  }
}

/**
 * Starts or joins a group VoIP call or enqueues/replaces a YouTube audio track in the active group call.
 */
export async function playYouTubeInGroupCall(
  sock,
  { groupJid, groupMetadata = null, url, requestedBy = '', requestedByJid = '', requestedByAltJid = '', replaceCurrent = false }
) {
  const initialConflict = getPlayCallConflict(groupJid)
  if (initialConflict) {
    return {
      ok: false,
      reason: 'busy_other_group',
      activeGroupJid: initialConflict.activeGroupJid,
      activeGroupName: initialConflict.activeGroupName
    }
  }

  if (pendingCallStart && pendingCallStart.groupJid === groupJid) {
    return {
      ok: false,
      reason: 'busy_same_group',
      groupName: pendingCallStart.groupName || groupJid
    }
  }

  const isNewSessionFlow = !reconcileActiveSession()
  const startToken = Symbol('playcall_start')
  if (isNewSessionFlow) {
    pendingCallStart = {
      token: startToken,
      groupJid,
      groupName: groupMetadata?.subject || groupJid,
      startedAt: Date.now()
    }
  }

  let track
  try {
    try {
      track = await resolveAndDownloadYouTubeAudio(url)
    } catch (err) {
      if (err instanceof ValidationRejectionError) {
        return {
          ok: false,
          reason: err.reason,
          message: err.message,
          ...err.details
        }
      }
      throw err
    }

    const postDownloadConflict = getPlayCallConflict(groupJid)
    if (postDownloadConflict) {
      safeUnlink(track.filePath)
      return {
        ok: false,
        reason: 'busy_other_group',
        activeGroupJid: postDownloadConflict.activeGroupJid,
        activeGroupName: postDownloadConflict.activeGroupName
      }
    }

    let manager
    try {
      manager = await ensureCallManager(sock)
    } catch (err) {
      safeUnlink(track.filePath)
      throw err
    }

    const currentActive = reconcileActiveSession()
    if (currentActive && currentActive.groupJid === groupJid) {
      const session = currentActive
      session.fileMap.set(track.filePath, track)
      clearSessionIdleTimer(session)

      if (replaceCurrent) {
        for (const oldItem of session.queue) {
          if (oldItem.filePath && oldItem.filePath !== session.currentTrack?.filePath) {
            session.fileMap.delete(oldItem.filePath)
            safeUnlink(oldItem.filePath)
          }
        }
        session.queue = []
        const prevPath = session.currentTrack?.filePath

        if (session.playbackStarted || session.call.status === CallStatus.Active || (session.call.participants?.length || 0) > 1) {
          session.replacingTrack = true
          try {
            startTrackPlayback(session, track)
          } finally {
            session.replacingTrack = false
          }
        } else {
          session.currentTrack = track
        }

        if (prevPath && prevPath !== track.filePath) {
          session.fileMap.delete(prevPath)
          safeUnlink(prevPath)
        }

        return {
          ok: true,
          action: 'replaced',
          callId: session.callId,
          track
        }
      }

      if (!session.currentTrack && (session.playbackStarted || session.call.status === CallStatus.Active || (session.call.participants?.length || 0) > 1)) {
        startTrackPlayback(session, track)
        return {
          ok: true,
          action: 'queued',
          callId: session.callId,
          position: 1,
          track
        }
      }

      session.queue.push(track)
      return {
        ok: true,
        action: 'queued',
        callId: session.callId,
        position: session.queue.length,
        track
      }
    }

    let resolvedMeta = null
    try {
      resolvedMeta = await withTimeout(sock.groupMetadata(groupJid), 8000, 'groupMetadata')
    } catch {
      resolvedMeta = groupMetadata
    }
    if (!resolvedMeta) {
      safeUnlink(track.filePath)
      throw new Error('Gagal mengambil metadata grup terbaru untuk memulai Berbincang Grup.')
    }
    if (pendingCallStart?.token === startToken && resolvedMeta?.subject) {
      pendingCallStart.groupName = resolvedMeta.subject
    }

    if (pendingTeardownPromise) {
      await pendingTeardownPromise.catch(() => {})
    }

    let joinResult = await tryJoinExistingGroupVoiceChat(manager, sock, groupJid)
    manager = joinResult.manager
    let call = joinResult.call
    let actionMode = call ? 'joined' : 'started'

    const participantTotal = Number(resolvedMeta.participants?.length || resolvedMeta.size || 0)
    const requesterAliases = new Set(
      store.getAllAliases(requestedByJid, requestedByAltJid)
    )
    if (requestedByJid) requesterAliases.add(requestedByJid)
    if (requestedByAltJid) requesterAliases.add(requestedByAltJid)
    if (requestedByJid && requestedByJid.endsWith('@s.whatsapp.net')) {
      const mappedLid = await sock.signalRepository?.lidMapping?.getLIDForPN?.(requestedByJid).catch(() => null)
      if (mappedLid) requesterAliases.add(mappedLid)
      const storedLid = store.getLid?.(requestedByJid)
      if (storedLid) requesterAliases.add(storedLid)
    }

    let remoteTargets = collectRemoteGroupTargets(sock, resolvedMeta, [...requesterAliases])
    const primaryTargets = remoteTargets.slice(0, 31)

    if (!call) {
      if (remoteTargets.length === 0) {
        safeUnlink(track.filePath)
        return {
          ok: false,
          reason: 'no_remote_members'
        }
      }

      if (resolvedMeta.isCommunityAnnounce) {
        safeUnlink(track.filePath)
        return {
          ok: false,
          reason: 'community_announce_not_supported'
        }
      }

      if (primaryTargets[0]) {
        await withTimeout(
          Promise.resolve().then(async () => {
            const devList = await getUSyncDevicesResilient(sock, [primaryTargets[0]], true, false).catch(() => [])
            const assertList = devList.map((d) => d?.jid).filter(Boolean)
            if (assertList.length > 0) {
              await assertSessionsResilient(sock, assertList, false).catch(() => {})
            }
          }),
          2500,
          'prewarm'
        ).catch(() => {})
      }

      const tryPlaceVoiceChat = async (targetSlice, phash = null) => {
        pendingVoiceChatGroupJids.add(groupJid)
        if (phash) pendingOfferPhashByGroup.set(groupJid, phash)
        else pendingOfferPhashByGroup.delete(groupJid)
        try {
          return await manager.placeGroupCall(targetSlice, { group: groupJid })
        } finally {
          pendingVoiceChatGroupJids.delete(groupJid)
          pendingOfferPhashByGroup.delete(groupJid)
        }
      }

      try {
        call = await tryPlaceVoiceChat(primaryTargets)
      } catch (err) {
        let lastErr = err
        let lastMsg = err?.message || String(err)
        let lastCode = lastMsg.match(/group offer rejected with error (\d+)/i)?.[1] || ''
        let lastTargetCount = primaryTargets.length

        if (lastCode === '412' || lastCode === '411') {
          await new Promise((r) => setTimeout(r, 350))
          const retryJoin = await tryJoinExistingGroupVoiceChat(manager, sock, groupJid)
          manager = retryJoin.manager
          if (retryJoin.call) {
            call = retryJoin.call
            actionMode = 'joined'
          }
        }

        // If a multi-member offer hit 412 (e.g. a bystander device/privacy precondition failed),
        // retry once targeting only the requester so the joinable group Voice Chat opens cleanly.
        if (!call && lastCode === '412' && primaryTargets.length > 1) {
          try {
            lastTargetCount = 1
            call = await tryPlaceVoiceChat([primaryTargets[0]])
          } catch (retryErr) {
            lastErr = retryErr
            lastMsg = retryErr?.message || String(retryErr)
            lastCode = lastMsg.match(/group offer rejected with error (\d+)/i)?.[1] || ''
          }
        }

        // On large groups (>31 members) that still return 412, attach the group participant hash (phash)
        // matching WhatsApp's large-group Voice Chat precondition and retry once with the single requester target.
        if (!call && lastCode === '412' && participantTotal > 31) {
          const groupPhash = await resolveGroupVoiceChatPhash(sock, groupJid, resolvedMeta).catch(() => null)
          if (groupPhash) {
            try {
              lastTargetCount = 1
              call = await tryPlaceVoiceChat([primaryTargets[0]], groupPhash)
            } catch (phashErr) {
              lastErr = phashErr
              lastMsg = phashErr?.message || String(phashErr)
              lastCode = lastMsg.match(/group offer rejected with error (\d+)/i)?.[1] || ''
            }
          }
        }

        if (!call) {
          safeUnlink(track.filePath)
          if (lastCode) {
            return {
              ok: false,
              reason: 'offer_rejected',
              code: lastCode,
              targetCount: lastTargetCount,
              participantTotal,
              announce: Boolean(resolvedMeta.announce),
              message: lastMsg
            }
          }
          throw lastErr
        }
      }
    }

    warmGroupCallSessions(sock, remoteTargets.slice(0, 20))

    const player = createAudioPlayer({ behaviors: { noSubscriber: 'pause' } })
    const subscription = call.subscribe(player)

    const session = {
      sock,
      groupJid,
      groupName: resolvedMeta?.subject || groupJid,
      call,
      callId: call.id,
      player,
      subscription,
      startedAt: Date.now(),
      startedBy: requestedBy || '',
      muted: false,
      playbackStarted: false,
      replacingTrack: false,
      idleTimer: null,
      currentTrack: track,
      currentResource: null,
      queue: [],
      fileMap: new Map([[track.filePath, track]])
    }
    activeSession = session
    attachCallLifecycle(session)
    ensureSessionPlayback(session)

    const participantsCount = Math.max(0, (resolvedMeta?.participants?.length || 1) - 1)
    return {
      ok: true,
      action: actionMode,
      callId: call.id,
      participantCount: participantsCount,
      track
    }
  } finally {
    if (pendingCallStart?.token === startToken) {
      pendingCallStart = null
    }
  }
}

/**
 * Skips the currently playing audio track in the group's active VoIP call.
 */
export function skipGroupCallTrack(groupJid) {
  const conflict = getPlayCallConflict(groupJid)
  if (conflict) {
    return {
      ok: false,
      reason: 'busy_other_group',
      activeGroupJid: conflict.activeGroupJid,
      activeGroupName: conflict.activeGroupName
    }
  }
  const session = reconcileActiveSession()
  if (!session || session.groupJid !== groupJid) {
    return { ok: false, reason: 'no_active_call' }
  }
  if (!session.currentTrack) {
    return { ok: false, reason: 'nothing_playing' }
  }
  const skippedTitle = session.currentTrack.title || null
  const nextTrack = session.queue[0] || null

  if (session.playbackStarted || session.call.status === CallStatus.Active || (session.call.participants?.length || 0) > 1) {
    session.replacingTrack = true
    try {
      session.player.stop()
      advanceSessionQueue(session)
    } finally {
      session.replacingTrack = false
    }
  } else {
    advanceSessionQueue(session)
  }

  return {
    ok: true,
    skippedTitle,
    nextTrack,
    remainingQueue: session.queue.length
  }
}

/**
 * Ends the active VoIP call for the given group and cleans up temporary audio files.
 */
export function stopGroupCall(groupJid) {
  const conflict = getPlayCallConflict(groupJid)
  if (conflict) {
    return {
      ok: false,
      reason: 'busy_other_group',
      activeGroupJid: conflict.activeGroupJid,
      activeGroupName: conflict.activeGroupName
    }
  }
  const session = reconcileActiveSession()
  if (!session || session.groupJid !== groupJid) {
    return { ok: false, reason: 'no_active_call' }
  }
  const elapsedSec = Math.floor((Date.now() - session.startedAt) / 1000)
  const lastTitle = session.currentTrack?.title || null
  teardownActiveSession('user_stop')
  return {
    ok: true,
    callId: session.callId,
    elapsedSec,
    lastTitle
  }
}

/**
 * Mutes or unmutes the bot's audio feed in the active group call.
 */
export async function setGroupCallMute(groupJid, muted) {
  const conflict = getPlayCallConflict(groupJid)
  if (conflict) {
    return {
      ok: false,
      reason: 'busy_other_group',
      activeGroupJid: conflict.activeGroupJid,
      activeGroupName: conflict.activeGroupName
    }
  }
  const session = reconcileActiveSession()
  if (!session || session.groupJid !== groupJid) {
    return { ok: false, reason: 'no_active_call' }
  }
  session.muted = Boolean(muted)
  await session.call.setMuted(session.muted)
  return {
    ok: true,
    muted: session.muted,
    callId: session.callId
  }
}

/**
 * Returns the live status snapshot of the active call for the given group, if any.
 */
export function getGroupCallStatus(groupJid) {
  const conflict = getPlayCallConflict(groupJid)
  if (conflict) {
    return {
      active: true,
      sameGroup: false,
      starting: conflict.starting,
      activeGroupJid: conflict.activeGroupJid,
      activeGroupName: conflict.activeGroupName
    }
  }
  const session = reconcileActiveSession()
  if (!session) {
    return { active: false, sameGroup: false }
  }
  const status = session.call?.status ?? CallStatus.Offering
  return {
    active: true,
    sameGroup: true,
    callId: session.callId,
    groupName: session.groupName,
    stateLabel: CALL_STATE_LABELS[status] || `Status ${status}`,
    connectedParticipants: session.call?.participants?.length || 0,
    muted: session.muted,
    elapsedSec: Math.floor((Date.now() - session.startedAt) / 1000),
    currentTrack: session.currentTrack,
    queue: [...session.queue]
  }
}

export default {
  MAX_DURATION_SEC,
  MAX_AUDIO_BYTES,
  extractYouTubeVideoId,
  formatDurationClock,
  bindVoiceChatObserver,
  getPlayCallConflict,
  applyVoiceChatOfferTransform,
  normalizeVoiceChatGroupAck,
  buildRelayAnswerSdp,
  resolveAndDownloadYouTubeAudio,
  playYouTubeInGroupCall,
  skipGroupCallTrack,
  stopGroupCall,
  setGroupCallMute,
  getGroupCallStatus
}
