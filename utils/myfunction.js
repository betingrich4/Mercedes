import * as baileys from '@rexxhayanasi/elaina-baileys'
const {
  proto,
  normalizeMessageContent,
  getContentType,
  jidNormalizedUser,
  downloadContentFromMessage
} = baileys
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import ffmpegPath from 'ffmpeg-static'
import store from './store.js'

const execFilePromise = promisify(execFile)
const FFMPEG_BIN = process.env.FFMPEG_PATH || ffmpegPath || 'ffmpeg'

// Ensure elaina-baileys internal spawn('ffmpeg') resolves bundled ffmpeg-static on Windows/Linux.
if (ffmpegPath) {
  const ffmpegDir = path.dirname(ffmpegPath)
  if (!String(process.env.PATH || '').includes(ffmpegDir)) {
    process.env.PATH = `${ffmpegDir}${path.delimiter}${process.env.PATH || ''}`
  }
}

const DEFAULT_CONFIG = {
  botName: 'habNoir',
  ownerNumbers: [],
  prefix: { multi: true, single: '!', list: ['!', '.', '/', '#'] }
}

let cachedConfig = null

export function invalidateConfigCache() {
  cachedConfig = null
}

export function getConfig() {
  if (cachedConfig) return cachedConfig
  try {
    cachedConfig = JSON.parse(fs.readFileSync('./config.json', 'utf8'))
    return cachedConfig
  } catch {
    return DEFAULT_CONFIG
  }
}

export function formatRuntime(seconds) {
  seconds = Number(seconds)
  const d = Math.floor(seconds / (3600 * 24))
  const h = Math.floor((seconds % (3600 * 24)) / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  const s = Math.floor(seconds % 60)
  const dDisplay = d > 0 ? `${d}d ` : ''
  const hDisplay = h > 0 ? `${h}h ` : ''
  const mDisplay = m > 0 ? `${m}m ` : ''
  const sDisplay = `${s}s`
  return (dDisplay + hDisplay + mDisplay + sDisplay).trim()
}

export function formatSize(bytes) {
  if (bytes === 0) return '0 B'
  const k = 1024
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = Math.floor(Math.log(bytes) / Math.log(k))
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`
}

let cachedBaileysPkg = null
function getBaileysPkgInfo() {
  if (cachedBaileysPkg) return cachedBaileysPkg
  try {
    const pkgPath = './node_modules/@rexxhayanasi/elaina-baileys/package.json'
    if (fs.existsSync(pkgPath)) {
      const data = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
      cachedBaileysPkg = { name: data.name || 'elaina-baileys', version: data.version }
      return cachedBaileysPkg
    }
  } catch {}
  cachedBaileysPkg = { name: '@rexxhayanasi/elaina-baileys', version: 'Latest' }
  return cachedBaileysPkg
}

/**
 * Downloads media buffer from message node (handles both raw node and parent wrappers)
 */
export async function downloadMedia(msgNode, mediaType = 'image') {
  if (!msgNode) throw new Error('No media node provided')

  // Extract deepest media node if still wrapped in parent object
  let target = msgNode
  let cleanType = mediaType.replace('Message', '')

  if (target.imageMessage) {
    target = target.imageMessage
    cleanType = 'image'
  } else if (target.videoMessage) {
    target = target.videoMessage
    cleanType = 'video'
  } else if (target.ptvMessage) {
    target = target.ptvMessage
    cleanType = 'video'
  } else if (target.stickerMessage) {
    target = target.stickerMessage
    cleanType = 'sticker'
  } else if (target.audioMessage) {
    target = target.audioMessage
    cleanType = 'audio'
  } else if (target.documentMessage) {
    target = target.documentMessage
    cleanType = 'document'
  }

  // Validate presence of directPath or media URL
  if (!target.directPath && !target.url) {
    throw new Error('No valid directPath or media URL found in target media node')
  }

  const stream = await downloadContentFromMessage(target, cleanType)
  const chunks = []
  for await (const chunk of stream) {
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

// ─── VIEW-ONCE EXTRACTOR (ELAINA-BAILEYS ExtracViewOnceMessageTYPE + SQLITE) ─
// Uses upstream ExtracViewOnceMessageTYPE per socket with SQLite write-through
// persistence (survives restarts) and extended type support for all view-once types:
// text, image, video, audio, ptv (video note), document, and sticker.
const VIEWONCE_TTL = 60 * 60 * 1000 // 1 hour (RAM layer per socket)
const VIEWONCE_DB_TTL = 24 * 60 * 60 * 1000 // 24 hours (SQLite layer)
const EXTRA_VIEWONCE_MEDIA = {
  ptvMessage: { mediaType: 'ptv', downloadType: 'video' },
  documentMessage: { mediaType: 'document', downloadType: 'document' },
  stickerMessage: { mediaType: 'sticker', downloadType: 'sticker' }
}

// Detects WhatsApp <unavailable type="view_once"> ciphertext stubs (introduced in elaina-baileys 4ed00f9)
// where the server intentionally withholds the view-once media payload from companion devices.
export function isUnavailableViewOnceStub(rawMessage) {
  if (!rawMessage || typeof rawMessage !== 'object') return false
  const msgObj = rawMessage.message || rawMessage.msg
  const hasPayload = Boolean(msgObj && typeof msgObj === 'object' && Object.keys(msgObj).length > 0)
  if (hasPayload) return false
  const stubType = rawMessage.messageStubType
  const ciphertextStub = proto?.WebMessageInfo?.StubType?.CIPHERTEXT ?? 2
  return Boolean(rawMessage.key?.isViewOnce || rawMessage.isViewOnce || stubType === ciphertextStub)
}

// Local View-Once extractor with RAM TTL cache supporting all 7 WhatsApp view-once types
// (used natively after upstream elaina-baileys commit 5361236 removed extract-view-once.js).
class LocalViewOnceExtractor {
  #cache = new Map()
  #ttl
  #download

  constructor(options = {}) {
    this.#ttl = options.ttl ?? VIEWONCE_TTL
    this.#download = options.download || downloadContentFromMessage
  }

  #cacheKey(input) {
    const id = input?.key?.id
    if (!id) return null
    return `${input.key?.remoteJid || input.chat || ''}:${id}`
  }

  async #read(input) {
    if (isUnavailableViewOnceStub(input)) {
      throw new Error('Konten sekali lihat tidak diteruskan oleh server WhatsApp ke perangkat tertaut (placeholder tidak tersedia).')
    }

    const content = getMessageContent(input)
    if (!content || typeof content !== 'object' || Object.keys(content).length === 0) {
      throw new Error('Konten sekali lihat tidak tersedia atau sudah kedaluwarsa.')
    }

    const info = {
      sender: input?.sender || input?.key?.participant || null,
      chat: input?.chat || input?.key?.remoteJid || null
    }
    const text = content?.conversation || content?.extendedTextMessage?.text
    if (text) return { mediaType: 'text', text, ...info }

    const allTypes = {
      imageMessage: { mediaType: 'image', downloadType: 'image' },
      videoMessage: { mediaType: 'video', downloadType: 'video' },
      audioMessage: { mediaType: 'audio', downloadType: 'audio' },
      ptvMessage: { mediaType: 'ptv', downloadType: 'video' },
      documentMessage: { mediaType: 'document', downloadType: 'document' },
      stickerMessage: { mediaType: 'sticker', downloadType: 'sticker' }
    }
    const typeKey = Object.keys(allTypes).find((k) => content?.[k])
    if (!typeKey) {
      throw new Error('Konten sekali lihat tidak tersedia atau format media tidak didukung.')
    }

    const { mediaType, downloadType } = allTypes[typeKey]
    const node = content[typeKey]
    if (!node.directPath && !node.url) {
      throw new Error('Media sekali lihat tidak memiliki tautan unduhan (directPath/URL kosong).')
    }

    const stream = await this.#download(node, downloadType)
    const chunks = []
    for await (const chunk of stream) chunks.push(Buffer.from(chunk))

    return {
      mediaType,
      buffer: Buffer.concat(chunks),
      mimetype: node.mimetype || undefined,
      caption: node.caption || '',
      fileName: node.fileName || node.title || undefined,
      isAnimated: Boolean(node.isAnimated),
      isLottie: Boolean(node.isLottie),
      ...info
    }
  }

  async cacheIncoming(input) {
    if (!detectViewOnce(input) || input?.key?.fromMe || isUnavailableViewOnceStub(input)) return null
    const result = await this.#read(input)
    const key = this.#cacheKey(input)
    if (key) this.#cache.set(key, { ...result, cachedAt: Date.now() })
    return result
  }

  get(input) {
    const key = this.#cacheKey(input)
    if (!key) return null
    const entry = this.#cache.get(key)
    if (!entry) return null
    if (Date.now() - entry.cachedAt >= this.#ttl) {
      this.#cache.delete(key)
      return null
    }
    return entry
  }

  async extract(input) {
    const cached = this.get(input)
    if (cached) return cached
    if (!detectViewOnce(input)) throw new Error('Pesan yang dipilih bukan pesan sekali lihat.')
    const result = await this.#read(input)
    const key = this.#cacheKey(input)
    if (key) this.#cache.set(key, { ...result, cachedAt: Date.now() })
    return result
  }

  prune() {
    const now = Date.now()
    for (const [key, entry] of this.#cache) {
      if (now - entry.cachedAt >= this.#ttl) this.#cache.delete(key)
    }
  }

  clear() {
    this.#cache.clear()
  }
}

const ViewOnceExtractorClass = baileys.ExtracViewOnceMessageTYPE || LocalViewOnceExtractor
const socketViewOnceExtractors = new WeakMap()
const activeExtractors = new Set()

// Adapter matching elaina-baileys ExtracViewOnceMessageTYPE store contract:
// loadMessage(id, jid) and loadMessageById(id), returning hydrated proto.Message objects.
const sqliteViewOnceStoreAdapter = {
  async loadMessage(id, jid) {
    if (!id) return null
    const raw = (jid ? await store.loadMessage(jid, id) : undefined) || (await store.loadMessageById(id))
    if (!raw) return null
    const hydrated = proto?.Message?.fromObject ? proto.Message.fromObject(raw) : raw
    return { key: { id, remoteJid: jid || '' }, message: hydrated }
  },
  async loadMessageById(id) {
    if (!id) return null
    const raw = await store.loadMessageById(id)
    if (!raw) return null
    const hydrated = proto?.Message?.fromObject ? proto.Message.fromObject(raw) : raw
    return { key: { id }, message: hydrated }
  }
}

const defaultExtractor = new ViewOnceExtractorClass({
  ttl: VIEWONCE_TTL,
  stores: [sqliteViewOnceStoreAdapter]
})
activeExtractors.add(defaultExtractor)

export function getViewOnceExtractor(sock) {
  if (!sock || typeof sock !== 'object') return defaultExtractor
  let extractor = socketViewOnceExtractors.get(sock)
  if (!extractor) {
    extractor = new ViewOnceExtractorClass({
      ttl: VIEWONCE_TTL,
      client: sock,
      stores: [sqliteViewOnceStoreAdapter]
    })
    if (typeof extractor.bind === 'function') {
      extractor.bind(sock)
    }
    socketViewOnceExtractors.set(sock, extractor)
    activeExtractors.add(extractor)
  }
  return extractor
}

// Read non-standard view-once media types (ptv, document, sticker) when not handled by standard text/image/video/audio.
async function readExtendedViewOnce(input) {
  const content = getMessageContent(input)
  if (!content || typeof content !== 'object') return null

  const extraKey = Object.keys(EXTRA_VIEWONCE_MEDIA).find((key) => content[key])
  if (!extraKey) return null

  const { mediaType, downloadType } = EXTRA_VIEWONCE_MEDIA[extraKey]
  const node = content[extraKey]
  if (!node.directPath && !node.url) {
    throw new Error('View-once media has no directPath or URL')
  }

  const buffer = await downloadMedia({ [extraKey]: node }, downloadType)
  return {
    mediaType,
    buffer,
    mimetype: node.mimetype || undefined,
    caption: node.caption || '',
    fileName: node.fileName || node.title || undefined,
    isAnimated: Boolean(node.isAnimated),
    isLottie: Boolean(node.isLottie),
    sender: input?.sender || input?.key?.participant || null,
    chat: input?.chat || input?.key?.remoteJid || null
  }
}

export async function cacheViewOnceMessage(sock, rawMessage) {
  if (!rawMessage || !detectViewOnce(rawMessage) || isUnavailableViewOnceStub(rawMessage)) return null

  const extractor = getViewOnceExtractor(sock)
  let result = null

  try {
    // Extract directly for self-sent/linked-device view-once as well as incoming view-once.
    result = rawMessage?.key?.fromMe
      ? await extractor.extract(rawMessage)
      : await extractor.cacheIncoming(rawMessage)
  } catch (err) {
    result = await readExtendedViewOnce(rawMessage)
    if (!result) throw err
  }

  if (result && rawMessage.key?.id) {
    store.saveViewOnce(rawMessage.key.id, result)
  }

  return result
}

async function extractFromSingleSource(extractor, source) {
  try {
    return await extractor.extract(source)
  } catch (err) {
    if (detectViewOnce(source)) {
      const extended = await readExtendedViewOnce(source)
      if (extended) return extended
    }
    throw err
  }
}

export async function extractViewOnceMessage(sock, target) {
  if (!target) throw new Error('No view-once target message provided')

  const extractor = getViewOnceExtractor(sock)

  // Layer 1: Per-socket ExtracViewOnceMessageTYPE RAM cache
  const fromRam = extractor.get(target)
  if (fromRam) return fromRam

  // Layer 2: Persistent SQLite viewonce table (survives restarts & LID/PN JID differences)
  const stanzaId = target?.key?.id
  if (stanzaId) {
    const fromDb = store.getViewOnce(stanzaId)
    if (fromDb && Date.now() - fromDb.cachedAt <= VIEWONCE_DB_TTL) {
      return fromDb
    }
  }

  // Layer 3: Direct extraction from target / quotedMessage
  try {
    const extracted = await extractFromSingleSource(extractor, target)
    if (extracted && stanzaId) {
      store.saveViewOnce(stanzaId, extracted)
    }
    return extracted
  } catch (directErr) {
    // Layer 4: Recover full original message (with directPath/url/mediaKey) from SQLite messages table
    // when WhatsApp stripped media pointers from contextInfo.quotedMessage.
    if (stanzaId) {
      const chatJid = target?.key?.remoteJid || target?.chat || ''
      const storedRaw =
        (chatJid ? await store.loadMessage(chatJid, stanzaId) : undefined) ||
        (await store.loadMessageById(stanzaId))

      if (storedRaw) {
        const hydrated = proto?.Message?.fromObject ? proto.Message.fromObject(storedRaw) : storedRaw
        const recovered = {
          key: { ...(target.key || {}), id: stanzaId, remoteJid: chatJid, isViewOnce: true },
          isViewOnce: true,
          message: hydrated,
          sender: target.sender || null,
          chat: chatJid || null
        }
        const extracted = await extractFromSingleSource(extractor, recovered)
        if (extracted) {
          store.saveViewOnce(stanzaId, extracted)
          return extracted
        }
      }
    }

    throw directErr
  }
}

export function cacheViewOnce(id, payload) {
  if (!id || !payload) return
  store.saveViewOnce(id, payload)
}

export function getViewOnceCache(id, sock = null, chat = '') {
  if (!id) return null
  if (sock) {
    const fromExtractor = getViewOnceExtractor(sock).get({ key: { id, remoteJid: chat } })
    if (fromExtractor) return fromExtractor
  }
  const row = store.getViewOnce(id)
  if (!row) return null
  if (Date.now() - row.cachedAt > VIEWONCE_DB_TTL) return null
  return row
}

export function pruneViewOnceCache() {
  for (const extractor of activeExtractors) {
    try {
      extractor.prune()
    } catch {}
  }
  try {
    store.pruneViewOnce(VIEWONCE_DB_TTL)
  } catch {}
}

export async function fetchBuffer(url, options = {}) {
  const res = await fetch(url, options)
  if (!res.ok) {
    throw new Error(`Fetch gagal: ${res.status} ${res.statusText}`)
  }

  const arrayBuffer = await res.arrayBuffer()
  return Buffer.from(arrayBuffer)
}

export async function safeFetch(url, options = {}) {
  try {
    return await fetch(url, options)
  } catch {
    return null
  }
}

export function getSystemInfo() {
  const totalMem = os.totalmem()
  const freeMem = os.freemem()
  const usedMem = totalMem - freeMem
  const procMem = process.memoryUsage()
  const baileys = getBaileysPkgInfo()

  const cpus = os.cpus()
  const cpuModel = cpus && cpus[0] ? cpus[0].model.trim() : 'Unknown Architecture'
  const cpuCores = cpus ? cpus.length : 1

  return {
    platform: os.platform(),
    release: os.release(),
    type: os.type(),
    arch: os.arch(),
    baileyVersion: baileys.version,
    baileysName: baileys.name,
    cpuModel,
    cpuCores,
    totalRam: formatSize(totalMem),
    usedRam: formatSize(usedMem),
    freeRam: formatSize(freeMem),
    heapUsed: formatSize(procMem.heapUsed),
    rss: formatSize(procMem.rss),
    nodeVersion: process.version,
    uptime: formatRuntime(process.uptime()),
    osUptime: formatRuntime(os.uptime())
  }
}

export function getTimeInfo() {
  const now = new Date()
  const days = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu']
  const months = [
    'Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun',
    'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'
  ]

  const dayName = days[now.getDay()]
  const date = now.getDate()
  const monthName = months[now.getMonth()]
  const year = now.getFullYear()

  const hours = String(now.getHours()).padStart(2, '0')
  const minutes = String(now.getMinutes()).padStart(2, '0')
  const seconds = String(now.getSeconds()).padStart(2, '0')

  const offsetMinutes = now.getTimezoneOffset()
  const offsetSign = offsetMinutes <= 0 ? '+' : '-'
  const absOffset = Math.abs(offsetMinutes)
  const offsetHours = Math.floor(absOffset / 60)

  return {
    dayName,
    dateString: `${date} ${monthName} ${year}`,
    timeString: `${hours}:${minutes}:${seconds} UTC${offsetSign}${offsetHours}`
  }
}

export async function convertToOpus(inputPath, outputPath) {
  try {
    if (fs.existsSync(outputPath)) {
      fs.unlinkSync(outputPath)
    }

    await execFilePromise(FFMPEG_BIN, [
      '-y',
      '-i', inputPath,
      '-vn', '-sn', '-dn',
      '-map_metadata', '-1',
      '-c:a', 'libopus',
      '-b:a', '48k',
      '-ar', '48000',
      '-ac', '1',
      '-avoid_negative_ts', 'make_zero',
      outputPath
    ])
    return outputPath
  } catch (err) {
    console.error('FFmpeg PTT Conversion Error:', err.message)
    return inputPath
  }
}

export async function getAudioDuration(filePath) {
  try {
    const { stderr } = await execFilePromise(FFMPEG_BIN, ['-i', filePath]).catch((e) => e)
    const match = (stderr || '').match(/Duration:\s*(\d+):(\d+):(\d+(\.\d+)?)/i)
    if (match) {
      const hours = parseInt(match[1], 10)
      const minutes = parseInt(match[2], 10)
      const seconds = parseFloat(match[3])
      return Math.round(hours * 3600 + minutes * 60 + seconds)
    }
  } catch {}
  return 0
}

export async function hasAudioStream(mediaBuffer) {
  if (!Buffer.isBuffer(mediaBuffer) || mediaBuffer.length === 0) return false
  const uniqueId = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}`
  const tmpFile = path.join(os.tmpdir(), `probe_aud_${uniqueId}.bin`)
  fs.writeFileSync(tmpFile, mediaBuffer)
  try {
    const { stderr } = await execFilePromise(FFMPEG_BIN, ['-i', tmpFile]).catch((e) => e)
    return /Stream\s+#\d+:\d+.*:\s*Audio:/i.test(stderr || '')
  } catch {
    return false
  } finally {
    fs.rmSync(tmpFile, { force: true })
  }
}

export async function probeVideoMetadata(videoBuffer) {
  if (!Buffer.isBuffer(videoBuffer) || videoBuffer.length === 0) {
    return {}
  }

  const uniqueId = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}`
  const tmpIn = path.join(os.tmpdir(), `vmeta_in_${uniqueId}.mp4`)
  const tmpThumb = path.join(os.tmpdir(), `vmeta_th_${uniqueId}.jpg`)
  fs.writeFileSync(tmpIn, videoBuffer)

  try {
    const { stderr } = await execFilePromise(FFMPEG_BIN, ['-i', tmpIn]).catch((e) => e)
    const info = stderr || ''

    let seconds
    const durMatch = info.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/i)
    if (durMatch) {
      seconds = Math.round(
        parseInt(durMatch[1], 10) * 3600 +
        parseInt(durMatch[2], 10) * 60 +
        parseFloat(durMatch[3])
      )
    }

    let width
    let height
    const videoLine = info.split('\n').find((line) => /Stream\s+#\d+:\d+.*:\s*Video:/i.test(line)) || ''
    const dimMatch = videoLine.match(/,\s*(\d{2,5})x(\d{2,5})(?:\s|,|\[)/)
    if (dimMatch) {
      width = parseInt(dimMatch[1], 10)
      height = parseInt(dimMatch[2], 10)
    }

    // Account for display rotation metadata (90/-90/270 degrees) on portrait mobile videos.
    const rotMatch = info.match(/rotation\s+of\s+(-?\d+(?:\.\d+)?)\s+degrees/i) || info.match(/rotate\s*:\s*(-?\d+)/i)
    if (rotMatch && width && height && Math.abs(Math.round(parseFloat(rotMatch[1]))) % 180 === 90) {
      ;[width, height] = [height, width]
    }

    const hasAudio = /Stream\s+#\d+:\d+.*:\s*Audio:/i.test(info)

    let jpegThumbnail
    try {
      await execFilePromise(FFMPEG_BIN, [
        '-y', '-loglevel', 'error', '-ss', '00:00:00', '-i', tmpIn,
        '-frames:v', '1', '-vf', 'scale=320:-2', '-q:v', '4', tmpThumb
      ])
      if (fs.existsSync(tmpThumb)) {
        jpegThumbnail = fs.readFileSync(tmpThumb).toString('base64')
      }
    } catch {}

    return {
      ...(width ? { width } : {}),
      ...(height ? { height } : {}),
      ...(seconds ? { seconds } : {}),
      hasAudio,
      ...(jpegThumbnail ? { jpegThumbnail } : {})
    }
  } catch {
    return {}
  } finally {
    fs.rmSync(tmpIn, { force: true })
    fs.rmSync(tmpThumb, { force: true })
  }
}

export async function generateAudioWaveform(filePath, samples = 64) {
  try {
    const { stdout } = await execFilePromise(
      FFMPEG_BIN,
      [
        '-i', filePath,
        '-ac', '1',
        '-ar', '8000',
        '-f', 's16le',
        '-acodec', 'pcm_s16le',
        'pipe:1'
      ],
      { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 }
    )

    const sampleCount = Math.floor(stdout.length / 2)
    if (sampleCount === 0) return new Uint8Array(samples)

    const blockSize = Math.max(1, Math.floor(sampleCount / samples))
    const rawBars = []

    for (let i = 0; i < samples; i++) {
      const start = i * blockSize
      let sum = 0
      let count = 0

      for (let j = 0; j < blockSize && start + j < sampleCount; j++) {
        sum += Math.abs(stdout.readInt16LE((start + j) * 2))
        count++
      }

      rawBars.push(count > 0 ? sum / count : 0)
    }

    const maxPeak = Math.max(...rawBars, 1)
    return new Uint8Array(rawBars.map((v) => Math.min(100, Math.floor((v / maxPeak) * 100))))
  } catch {
    return new Uint8Array(samples)
  }
}

export async function convertBufferToPtt(audioBuffer) {
  if (!Buffer.isBuffer(audioBuffer) || audioBuffer.length === 0) {
    throw new Error('Audio buffer is empty or invalid.')
  }

  const uniqueId = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}`
  const tmpIn = path.join(os.tmpdir(), `ptt_in_${uniqueId}.bin`)
  const tmpOut = path.join(os.tmpdir(), `ptt_out_${uniqueId}.ogg`)

  fs.writeFileSync(tmpIn, audioBuffer)

  try {
    await execFilePromise(FFMPEG_BIN, [
      '-y',
      '-i', tmpIn,
      '-vn', '-sn', '-dn',
      '-map_metadata', '-1',
      '-c:a', 'libopus',
      '-b:a', '48k',
      '-ar', '48000',
      '-ac', '1',
      '-vbr', 'on',
      '-application', 'voip',
      '-avoid_negative_ts', 'make_zero',
      tmpOut
    ])

    const buffer = fs.readFileSync(tmpOut)
    const seconds = await getAudioDuration(tmpOut)
    const waveform = await generateAudioWaveform(tmpOut)

    return { buffer, seconds, waveform }
  } finally {
    fs.rmSync(tmpIn, { force: true })
    fs.rmSync(tmpOut, { force: true })
  }
}

export async function convertBufferToAudioStickerOpus(mediaBuffer) {
  if (!Buffer.isBuffer(mediaBuffer) || mediaBuffer.length === 0) {
    throw new Error('Audio buffer is empty or invalid.')
  }

  const uniqueId = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}`
  const tmpIn = path.join(os.tmpdir(), `sa_aud_in_${uniqueId}.bin`)
  const tmpOut = path.join(os.tmpdir(), `sa_aud_out_${uniqueId}.ogg`)

  fs.writeFileSync(tmpIn, mediaBuffer)

  try {
    await execFilePromise(FFMPEG_BIN, [
      '-y',
      '-i', tmpIn,
      '-vn', '-sn', '-dn',
      '-map_metadata', '-1',
      '-c:a', 'libopus',
      '-b:a', '64k',
      '-ar', '48000',
      '-ac', '1',
      '-vbr', 'on',
      '-application', 'audio',
      '-avoid_negative_ts', 'make_zero',
      tmpOut
    ])

    const buffer = fs.readFileSync(tmpOut)
    const seconds = await getAudioDuration(tmpOut)
    const waveform = await generateAudioWaveform(tmpOut, 32)

    return { buffer, seconds, waveform }
  } finally {
    fs.rmSync(tmpIn, { force: true })
    fs.rmSync(tmpOut, { force: true })
  }
}

export async function convertBufferToMp3(mediaBuffer) {
  if (!Buffer.isBuffer(mediaBuffer) || mediaBuffer.length === 0) {
    throw new Error('Media buffer is empty or invalid.')
  }

  const uniqueId = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}`
  const tmpIn = path.join(os.tmpdir(), `mp3_in_${uniqueId}.bin`)
  const tmpOut = path.join(os.tmpdir(), `mp3_out_${uniqueId}.mp3`)

  fs.writeFileSync(tmpIn, mediaBuffer)

  try {
    await execFilePromise(FFMPEG_BIN, [
      '-y',
      '-i', tmpIn,
      '-vn', '-sn', '-dn',
      '-map_metadata', '-1',
      '-c:a', 'libmp3lame',
      '-b:a', '192k',
      '-ar', '44100',
      '-ac', '2',
      tmpOut
    ])

    const buffer = fs.readFileSync(tmpOut)
    const seconds = await getAudioDuration(tmpOut)
    return { buffer, seconds }
  } finally {
    fs.rmSync(tmpIn, { force: true })
    fs.rmSync(tmpOut, { force: true })
  }
}

export async function convertToGifVideo(inputPath, outputPath) {
  try {
    if (fs.existsSync(outputPath)) {
      fs.unlinkSync(outputPath)
    }

    await execFilePromise(FFMPEG_BIN, ['-y', '-i', inputPath, '-c:v', 'copy', '-an', outputPath])
    return outputPath
  } catch (err) {
    console.error('FFmpeg Video Stream Copy Error:', err.message)
    return inputPath
  }
}

export async function prepareLivePhotoMedia(videoBuffer) {
  if (!Buffer.isBuffer(videoBuffer) || videoBuffer.length === 0) {
    throw new Error('Buffer video kosong atau tidak valid.')
  }

  const uniqueId = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}`
  const tmpIn = path.join(os.tmpdir(), `lv_in_${uniqueId}.mp4`)
  const tmpOut = path.join(os.tmpdir(), `lv_out_${uniqueId}.mp4`)
  const tmpThumb = path.join(os.tmpdir(), `lv_thm_${uniqueId}.jpg`)

  try {
    fs.writeFileSync(tmpIn, videoBuffer)

    // Re-encode to HD H.264 30fps yuv420p with faststart for crisp WhatsApp Live Photo playback.
    await execFilePromise(FFMPEG_BIN, [
      '-y',
      '-i', tmpIn,
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-crf', '17',
      '-pix_fmt', 'yuv420p',
      '-r', '30',
      '-movflags', '+faststart',
      '-c:a', 'aac',
      '-b:a', '192k',
      tmpOut
    ])

    await execFilePromise(FFMPEG_BIN, [
      '-y',
      '-i', tmpOut,
      '-vframes', '1',
      '-q:v', '1',
      tmpThumb
    ])

    return {
      videoBuffer: fs.readFileSync(tmpOut),
      thumbBuffer: fs.readFileSync(tmpThumb)
    }
  } finally {
    fs.rmSync(tmpIn, { force: true })
    fs.rmSync(tmpOut, { force: true })
    fs.rmSync(tmpThumb, { force: true })
  }
}

const VIEW_ONCE_MEDIA_KEYS = [
  'imageMessage',
  'videoMessage',
  'audioMessage',
  'extendedTextMessage',
  'ptvMessage',
  'documentMessage',
  'stickerMessage'
]

export function detectViewOnce(rawMessage) {
  if (!rawMessage || typeof rawMessage !== 'object') return false
  if (rawMessage.key?.isViewOnce === true || rawMessage.isViewOnce === true) return true

  let cur = rawMessage.message || rawMessage.msg || rawMessage
  if (!cur || typeof cur !== 'object') return false

  // Fast structural traversal across all view-once and container wrappers (zero JSON.stringify overhead).
  for (let depth = 0; depth < 10 && cur && typeof cur === 'object'; depth++) {
    if (cur.viewOnceMessage || cur.viewOnceMessageV2 || cur.viewOnceMessageV2Extension) {
      return true
    }
    if (cur.ephemeralMessage?.message) {
      cur = cur.ephemeralMessage.message
      continue
    }
    if (cur.documentWithCaptionMessage?.message) {
      cur = cur.documentWithCaptionMessage.message
      continue
    }
    if (cur.associatedChildMessage?.message) {
      cur = cur.associatedChildMessage.message
      continue
    }
    if (cur.deviceSentMessage?.message) {
      cur = cur.deviceSentMessage.message
      continue
    }
    if (cur.editedMessage?.message) {
      cur = cur.editedMessage.message
      continue
    }
    break
  }

  for (let i = 0; i < VIEW_ONCE_MEDIA_KEYS.length; i++) {
    const node = cur[VIEW_ONCE_MEDIA_KEYS[i]]
    if (node && (node.viewOnce === true || node.viewOnce === 1)) {
      return true
    }
  }

  return false
}

export function getMessageContent(rawMessage) {
  if (!rawMessage) return null
  let content = rawMessage.message || rawMessage.msg || rawMessage

  let depth = 0
  while (depth < 10) {
    if (content?.ephemeralMessage?.message) {
      content = content.ephemeralMessage.message
    } else if (content?.viewOnceMessage?.message) {
      content = content.viewOnceMessage.message
    } else if (content?.viewOnceMessageV2?.message) {
      content = content.viewOnceMessageV2.message
    } else if (content?.viewOnceMessageV2Extension?.message) {
      content = content.viewOnceMessageV2Extension.message
    } else if (content?.documentWithCaptionMessage?.message) {
      content = content.documentWithCaptionMessage.message
    } else if (content?.associatedChildMessage?.message) {
      content = content.associatedChildMessage.message
    } else {
      break
    }
    depth++
  }

  return normalizeMessageContent(content) || content
}

export function smsg(sock, m) {
  if (!m) return m

  const config = getConfig()
  const key = m.key || {}
  m.chat = key.remoteJid || ''
  m.isGroup = m.chat.endsWith('@g.us')
  m.isNewsletter = m.chat.endsWith('@newsletter')
  m.isPrivate = !m.isGroup && !m.isNewsletter && m.chat !== 'status@broadcast'
  m.isFromMe = Boolean(key.fromMe)

  const botJid = jidNormalizedUser(sock.user.id)
  const botLid = sock.user?.lid ? jidNormalizedUser(sock.user.lid) : ''
  m.botJid = botJid
  m.botLid = botLid
  m.sender = m.isFromMe ? botJid : (m.isGroup ? key.participant : m.chat)
  const rawAlt = m.isFromMe ? botLid : (m.isGroup ? key.participantAlt : key.remoteJidAlt)
  m.senderAlt = rawAlt ? jidNormalizedUser(rawAlt) : null
  if (m.sender && m.senderAlt) {
    store.saveLidMapping(m.sender, m.senderAlt)
  }
  const resolvedPn = m.sender?.endsWith('@s.whatsapp.net')
    ? m.sender
    : (m.senderAlt?.endsWith('@s.whatsapp.net') ? m.senderAlt : store.getPn(m.sender))
  const effectiveSenderForNumber = resolvedPn || m.sender || ''
  m.senderNumber = effectiveSenderForNumber ? effectiveSenderForNumber.replace(/[^0-9]/g, '') : ''
  const ownerNumbers = Array.isArray(config.ownerNumbers) ? config.ownerNumbers : []
  m.isOwner = ownerNumbers.includes(m.senderNumber) || m.isFromMe
  m.pushName = m.pushName || (m.isFromMe ? config.botName : 'Anonymous')

  m.isViewOnce = detectViewOnce(m)
  m.msg = getMessageContent(m) || {}
  m.type = getContentType(m.msg) || Object.keys(m.msg || {})[0] || (m.isViewOnce ? 'viewOnceMessage' : 'unknown')

  m.body =
    m.msg?.conversation ||
    m.msg?.extendedTextMessage?.text ||
    m.msg?.imageMessage?.caption ||
    m.msg?.videoMessage?.caption ||
    m.msg?.documentMessage?.caption ||
    m.msg?.buttonsResponseMessage?.selectedButtonId ||
    m.msg?.listResponseMessage?.singleSelectReply?.selectedRowId ||
    m.msg?.templateButtonReplyMessage?.selectedId ||
    ''

  const context = m.msg?.extendedTextMessage?.contextInfo || m.msg?.[m.type]?.contextInfo
  m.mentionedJid = Array.isArray(context?.mentionedJid) ? context.mentionedJid : []
  if (context && context.quotedMessage) {
    const quotedRaw = getMessageContent(context.quotedMessage) || {}
    const quotedType = getContentType(quotedRaw) || Object.keys(quotedRaw || {})[0]
    const quotedIsViewOnce =
      detectViewOnce(context.quotedMessage) ||
      Boolean(context.stanzaId && getViewOnceCache(context.stanzaId, sock, m.chat))

    const quotedKeyObj = {
      remoteJid: m.chat,
      fromMe: jidNormalizedUser(context.participant) === botJid,
      id: context.stanzaId,
      participant: context.participant
    }

    m.quoted = {
      key: quotedKeyObj,
      chat: m.chat,
      sender: jidNormalizedUser(context.participant),
      senderNumber: context.participant ? context.participant.replace(/[^0-9]/g, '') : '',
      msg: quotedRaw,
      fakeObj: { key: quotedKeyObj, message: context.quotedMessage },
      type: quotedType,
      isViewOnce: quotedIsViewOnce,
      text:
        quotedRaw?.conversation ||
        quotedRaw?.extendedTextMessage?.text ||
        quotedRaw?.imageMessage?.caption ||
        quotedRaw?.videoMessage?.caption ||
        quotedRaw?.documentMessage?.caption ||
        ''
    }
  } else {
    m.quoted = null
  }

  m.react = async (text) => {
    try {
      return await sock.sendMessage(m.chat, {
        react: {
          text: text || '',
          key: m.key
        }
      })
    } catch {
      return null
    }
  }

  m.reply = async (text, options = {}) => {
    return await sock.sendMessage(m.chat, { text, ...options }, { quoted: m })
  }

  return m
}

export default {
  smsg,
  getConfig,
  invalidateConfigCache,
  detectViewOnce,
  getMessageContent,
  getSystemInfo,
  getTimeInfo,
  formatRuntime,
  formatSize,
  convertToOpus,
  getAudioDuration,
  hasAudioStream,
  probeVideoMetadata,
  generateAudioWaveform,
  convertBufferToPtt,
  convertBufferToAudioStickerOpus,
  convertBufferToMp3,
  convertToGifVideo,
  prepareLivePhotoMedia,
  downloadMedia,
  fetchBuffer,
  safeFetch,
  getViewOnceExtractor,
  cacheViewOnceMessage,
  extractViewOnceMessage,
  cacheViewOnce,
  getViewOnceCache,
  pruneViewOnceCache
}