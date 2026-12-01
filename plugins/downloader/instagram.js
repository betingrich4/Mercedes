import axios from 'axios'
import { createContext, runInContext } from 'node:vm'
import { webcrypto } from 'node:crypto'

// ── HTTP headers mimicking a real browser ──
const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
  'Accept': 'application/json, text/plain, */*',
  'Origin': 'https://sssinstagram.com',
  'Referer': 'https://sssinstagram.com/'
}

// ── Solver: resolve Turnstile captcha via JH-Solver (free, no API key) ──
async function solveTurnstile() {
  const { data: task } = await axios.post('https://cap.jhx.my.id/api/createTask', {
    url: 'https://sssinstagram.com/',
    type: 'turnstile-min',
    sitekey: '0x4AAAAAABidZPD0BFP2LVxa'
  })
  if (!task.success) throw new Error('Captcha solver rejected the task.')

  for (let i = 0; i < 30; i++) {
    await new Promise(r => setTimeout(r, 2000))
    const { data: result } = await axios.post('https://cap.jhx.my.id/api/getResult', { jobId: task.jobId })
    if (result.status === 'ready' && result.solution?.token) return result.solution.token
    if (result.status === 'failed') throw new Error('Captcha solver failed to produce a token.')
  }
  throw new Error('Captcha solving timed out after 60 seconds.')
}

// ── Exchange raw Turnstile token for a wh-cf-token via the API ──
async function exchangeToken(captchaToken) {
  const { data } = await axios.post(
    'https://api-wh.sssinstagram.com/api/cf',
    `cfToken=${encodeURIComponent(captchaToken)}`,
    { headers: { ...BROWSER_HEADERS, 'Content-Type': 'application/x-www-form-urlencoded' } }
  )
  if (!data.result) throw new Error('Token exchange failed — the backend rejected the captcha token.')
  return data.result
}

// ── Extract the request-signing function from the sssinstagram webpack bundle ──
async function getSignatureFunction() {
  let chunkId = 'a8161cb908c227fb'

  const { data: mainHtml } = await axios.get('https://sssinstagram.com/', { headers: BROWSER_HEADERS })
  const appId = mainHtml.match(/\/js\/app\.js\?id=([a-zA-Z0-9]+)/)?.[1]
  if (appId) {
    const { data: appJs } = await axios.get(`https://sssinstagram.com/js/app.js?id=${appId}`, { headers: BROWSER_HEADERS })
    chunkId = appJs.match(/54:\s*"([a-zA-Z0-9]+)"/)?.[1] || chunkId
  }

  const { data: chunkCode } = await axios.get(`https://sssinstagram.com/js/link.chunk.js?ch=${chunkId}`, { headers: BROWSER_HEADERS })

  // Build a minimal browser-like sandbox for the webpack chunk
  const ctx = {
    crypto: webcrypto,
    fetch: async () => ({ json: async () => ({ msec: Date.now() / 1000 }) }),
    atob, btoa, TextDecoder, TextEncoder, Uint8Array, Array, String, Number,
    RegExp, Set, Error, TypeError, Promise, isNaN, parseInt, Date, Math, JSON,
    setTimeout: (f, t) => {
      const id = setTimeout(f, t)
      if (id?.unref) id.unref()
      return id
    },
    setInterval: (f, t) => {
      const id = setInterval(f, t)
      if (id?.unref) id.unref()
      return id
    },
    clearTimeout, clearInterval
  }
  ctx.window = ctx.self = ctx.globalThis = ctx.top = ctx.document = ctx.location = ctx.navigator = ctx
  ctx.href = 'https://sssinstagram.com/'
  ctx.hostname = 'sssinstagram.com'
  ctx.userAgent = BROWSER_HEADERS['User-Agent']
  ctx.webpackChunk = []

  createContext(ctx)
  runInContext(chunkCode, ctx)

  const webpackEngine = ctx.webpackChunk?.[0]?.[1]
  if (!webpackEngine) throw new Error('Failed to load the sssinstagram webpack module.')

  const moduleCache = {}
  const requireModule = (id) => {
    if (moduleCache[id]) return moduleCache[id].exports
    const mod = { exports: {} }
    moduleCache[id] = mod
    webpackEngine[id](mod, mod.exports, requireModule)
    return mod.exports
  }
  requireModule.d = (exports, def) => {
    Object.keys(def).forEach(k => {
      if (!Object.prototype.hasOwnProperty.call(exports, k)) {
        Object.defineProperty(exports, k, { enumerable: true, get: def[k] })
      }
    })
  }
  requireModule.r = (exports) => {
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })
    Object.defineProperty(exports, '__esModule', { value: true })
  }

  const targetModule = requireModule(7027)
  const resolved = await (targetModule.default || targetModule)
  if (typeof resolved !== 'function') {
    throw new Error('Failed to resolve the sssinstagram payload signer function.')
  }
  return resolved
}

// ── Core: download media from an Instagram URL via sssinstagram API ──
async function fetchInstagramMedia(targetUrl) {
  const isStory = targetUrl.includes('/stories/')
  const apiEndpoint = isStory
    ? 'https://api-wh.sssinstagram.com/api/v1/instagram/story'
    : 'https://api-wh.sssinstagram.com/api/convert'

  const generateSignature = await getSignatureFunction()
  const requestPayload = await generateSignature(
    isStory ? { url: targetUrl } : { target_url: targetUrl }
  )

  let captchaToken = await solveTurnstile()
  let whToken = await exchangeToken(captchaToken)

  const doFetch = (token) => axios.post(apiEndpoint, requestPayload, {
    headers: { ...BROWSER_HEADERS, 'Content-Type': 'application/json', 'wh-cf-token': token },
    validateStatus: () => true
  })

  let res = await doFetch(whToken)

  // Retry once if captcha is stale
  if (res.status === 422 || res.data?.code === 'CAPTCHA_REQUIRED') {
    captchaToken = await solveTurnstile()
    whToken = await exchangeToken(captchaToken)
    res = await doFetch(whToken)
  }

  const responseData = isStory ? res.data?.result : res.data
  if (!Array.isArray(responseData) || responseData.length === 0) {
    throw new Error(res.data?.message || 'The server returned no media for this URL.')
  }

  const author = isStory
    ? (responseData[0].user?.username || 'unknown')
    : (responseData[0].meta?.username || 'unknown')
  const caption = isStory ? '' : (responseData[0].meta?.title || '')

  const mediaList = []
  for (const item of responseData) {
    if (isStory) {
      const videos = item.video_versions || []
      const images = item.image_versions2?.candidates || []
      if (videos.length) mediaList.push({ type: 'video', url: videos[0].url_wrapped || videos[0].url })
      else if (images.length) mediaList.push({ type: 'image', url: images[0].url_wrapped || images[0].url })
    } else {
      const assets = Array.isArray(item.url) ? item.url : []
      for (const asset of assets) {
        const type = (asset.type === 'mp4' || asset.ext === 'mp4') ? 'video' : 'image'
        mediaList.push({ type, url: asset.url })
      }
    }
  }

  if (mediaList.length === 0) throw new Error('No downloadable media found in the server response.')

  return { author, caption, media: mediaList }
}

// ── Plugin handler ──
const handler = async (m, { conn, text, command, usedPrefix }) => {
  // 1. GUARD — contextual explanation when input is missing.
  if (!text) {
    return await m.reply(
      `*Instagram Downloader*\n\n` +
      `Download posts, reels, carousels, and stories from Instagram.\n` +
      `For stories, you can provide either a full story URL or just the username.\n\n` +
      `Example:\n` +
      `${usedPrefix}${command} https://www.instagram.com/p/ABC123/\n` +
      `${usedPrefix}${command} https://www.instagram.com/reel/XYZ789/\n` +
      `${usedPrefix}${command} username`
    )
  }

  // 2. VALIDATE — resolve the target URL from user input.
  let targetUrl = text.trim().match(/https?:\/\/(www\.)?instagram\.com[^\s]+/i)?.[0]

  if (!targetUrl) {
    // Treat bare input as a username for story download
    const cleanUsername = text.trim().replace(/^@/, '').split(/[\/?#\s]/)[0]
    if (!cleanUsername) {
      return await m.reply(
        `*Invalid Input*\n\n` +
        `Please provide a valid Instagram URL or a username for story download.\n\n` +
        `Example:\n` +
        `${usedPrefix}${command} https://www.instagram.com/p/ABC123/\n` +
        `${usedPrefix}${command} username`
      )
    }
    targetUrl = `https://www.instagram.com/stories/${cleanUsername}/`
  } else if (targetUrl.includes('/stories/')) {
    const storyMatch = targetUrl.match(/\/stories\/([^\/?#]+)/)
    if (storyMatch) targetUrl = `https://www.instagram.com/stories/${storyMatch[1]}/`
  }

  // 3. WORK — fetch media from sssinstagram API. No try/catch; let failures throw.
  const { author, caption, media } = await fetchInstagramMedia(targetUrl)

  // 5. DELIVER — send each media item back.
  const captionText = caption
    ? `*Instagram - @${author}*\n\n${caption}`
    : `*Instagram - @${author}*`

  for (let i = 0; i < media.length; i++) {
    const item = media[i]
    const buffer = await axios.get(item.url, { responseType: 'arraybuffer', headers: BROWSER_HEADERS })
      .then(r => Buffer.from(r.data))

    const isFirst = i === 0
    const msgPayload = item.type === 'video'
      ? { video: buffer, ...(isFirst && { caption: captionText }) }
      : { image: buffer, ...(isFirst && { caption: captionText }) }

    await conn.sendMessage(m.chat, msgPayload, { quoted: m })
  }
}

handler.help = ['ig <url|username>', 'instagram <url>']
handler.tags = ['downloader']
handler.command = ['ig', 'igdl', 'instagram', 'igstory']

export default handler
