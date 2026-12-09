/**
 * @file plugins/downloader/tiktok.js
 * Downloads TikTok HD videos and photo slideshows with automatic MP3 audio delivery.
 */

import {
  fetchBuffer,
  safeFetch,
  convertBufferToMp3,
  hasAudioStream,
  probeVideoMetadata
} from '../../utils/myfunction.js'

const TIKTOK_URL_REGEX = /https?:\/\/(?:www\.|m\.|vm\.|vt\.)?tiktok\.com\/[^\s]+/i
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36'
const VALID_MODES = ['mp3', 'mp4']

/**
 * Sanitizes text into a safe filename stem for downloaded audio.
 */
function sanitizeFileName(raw, fallback = 'tiktok_audio') {
  const cleaned = String(raw || '')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)
  return cleaned || fallback
}

/**
 * Truncates long source captions cleanly to keep WhatsApp messages readable.
 */
function trimCaption(raw, maxLen = 800) {
  const clean = String(raw || '').trim()
  if (!clean) return ''
  return clean.length > maxLen ? `${clean.slice(0, maxLen).trimEnd()}...` : clean
}

/**
 * Returns true if the buffer starts with an ID3 header or MPEG audio sync frame.
 */
function isMp3Buffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return false
  if (buffer[0] === 0x49 && buffer[1] === 0x44 && buffer[2] === 0x33) return true
  return buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0
}

/**
 * Resolves TikTok HD media and audio URLs via TikWM with SSSTik fallback.
 */
async function resolveTikTokMedia(url) {
  let videoUrl = null
  let images = []
  let audioUrl = null
  let title = ''
  let author = ''
  let musicTitle = ''

  const tikRes = await safeFetch(
    `https://www.tikwm.com/api/?url=${encodeURIComponent(url)}&hd=1`,
    { headers: { 'User-Agent': BROWSER_UA }, signal: AbortSignal.timeout(15000) }
  )

  if (tikRes?.ok) {
    const tikJson = await tikRes.json()
    if (tikJson?.code === 0 && tikJson.data) {
      const d = tikJson.data
      title = d.title || ''
      author = d.author?.unique_id || d.author?.nickname || ''
      musicTitle = d.music_info?.title || ''
      audioUrl = d.music || d.music_info?.play || null

      if (Array.isArray(d.images) && d.images.length > 0) {
        images = d.images
      } else {
        videoUrl = d.hdplay || d.play || d.wmplay || null
      }
    }
  }

  // Fallback to SSSTik scraper when TikWM yields no visual media.
  if (!videoUrl && images.length === 0) {
    const pageRes = await safeFetch('https://ssstik.io/id', {
      headers: { 'User-Agent': BROWSER_UA },
      signal: AbortSignal.timeout(12000)
    })

    if (pageRes?.ok) {
      const html = await pageRes.text()
      const ttMatch = html.match(/s_tt\s*=\s*'([^']+)'/)
      const tt = ttMatch ? ttMatch[1] : 'WE5QTnFl'

      const params = new URLSearchParams()
      params.append('id', url)
      params.append('locale', 'id')
      params.append('tt', tt)

      const postRes = await safeFetch('https://ssstik.io/abc?url=dl', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'User-Agent': BROWSER_UA,
          'HX-Request': 'true',
          'HX-Trigger': '_gcaptcha_pt',
          'HX-Target': 'target',
          'HX-Current-URL': 'https://ssstik.io/id'
        },
        body: params.toString(),
        signal: AbortSignal.timeout(15000)
      })

      if (postRes?.ok) {
        const resultHtml = await postRes.text()
        const titleMatch = resultHtml.match(/<p class="maintext">([^<]+)<\/p>/)
        if (titleMatch && !title) title = titleMatch[1].trim()

        const hdMatch = resultHtml.match(/href="(https:\/\/[^"]+)"[^>]*>(?:[^\n<]*without watermark hd|hd)/i)
        const videoMatch =
          hdMatch ||
          resultHtml.match(/href="(https:\/\/[^"]+)"[^>]*>(?:[^\n<]*without watermark|tanpa tanda air)/i) ||
          resultHtml.match(/href="(https:\/\/tikcdn[^"]+)"/i) ||
          resultHtml.match(/href="(https:\/\/ssstik\.io\/ssstik[^"]+)"/i)

        const audioMatch =
          resultHtml.match(/href="(https:\/\/[^"]+)"[^>]*>(?:[^\n<]*download mp3|unduh mp3)/i) ||
          resultHtml.match(/href="(https:\/\/[^"]+mp3[^"]*)"/i)

        if (videoMatch) videoUrl = videoMatch[1]
        if (audioMatch && !audioUrl) audioUrl = audioMatch[1]
      }
    }
  }

  if (!videoUrl && images.length === 0 && !audioUrl) {
    throw new Error('Gagal mengambil media atau audio TikTok. Pastikan tautan publik dan masih aktif.')
  }

  return { videoUrl, images, audioUrl, title, author, musicTitle }
}

const handler = async (m, { conn, args, text, command, usedPrefix }) => {
  // 1. Guard: show usage guide when arguments are empty.
  if (!text || !text.trim()) {
    return await m.reply(
      `*Pengunduh TikTok*\n\n` +
      `Unduh video atau slideshow foto TikTok kualitas HD beserta audio MP3 secara otomatis.\n\n` +
      `*Format:*\n` +
      `\`${usedPrefix}${command} <tautan>\`\n` +
      `\`${usedPrefix}${command} <mp3|mp4> <tautan>\`\n\n` +
      `*Mode Opsional:*\n` +
      `- Tanpa mode : Kirim media HD + audio \`MP3\`\n` +
      `- \`mp4\` : Kirim media HD saja\n` +
      `- \`mp3\` : Kirim audio \`MP3\` saja\n\n` +
      `*Contoh:*\n` +
      `\`${usedPrefix}${command} https://vt.tiktok.com/ZSjXxQYXX/\`\n` +
      `\`${usedPrefix}${command} mp3 https://vt.tiktok.com/ZSjXxQYXX/\``
    )
  }

  // 2. Validate: verify TikTok URL format and optional mp3/mp4 mode.
  const urlMatch = text.match(TIKTOK_URL_REGEX)
  const url = urlMatch ? urlMatch[0] : ''
  const nonUrlTokens = args.filter((token) => !TIKTOK_URL_REGEX.test(token))

  if (nonUrlTokens.length > 1 || (nonUrlTokens.length === 1 && !VALID_MODES.includes(nonUrlTokens[0].toLowerCase()))) {
    const invalidArg = nonUrlTokens.join(' ')
    if (url) {
      return await m.reply(
        `*Mode Tidak Valid*\n\n` +
        `Mode \`${invalidArg}\` tidak dikenali.\n` +
        `Mode opsional yang tersedia hanya \`mp3\` atau \`mp4\`.\n\n` +
        `*Contoh:*\n` +
        `\`${usedPrefix}${command} ${url}\`\n` +
        `\`${usedPrefix}${command} mp3 ${url}\``
      )
    }
  }

  if (!url) {
    return await m.reply(
      `*Tautan TikTok Tidak Valid*\n\n` +
      `Masukkan tautan video atau slideshow TikTok yang valid.\n\n` +
      `*Format:*\n` +
      `\`${usedPrefix}${command} <tautan>\`\n\n` +
      `*Contoh:*\n` +
      `\`${usedPrefix}${command} https://vt.tiktok.com/ZSjXxQYXX/\``
    )
  }

  const explicitMode = nonUrlTokens.length === 1 ? nonUrlTokens[0].toLowerCase() : 'both'

  // 3. Work: resolve media URLs and start parallel audio download/conversion.
  const { videoUrl, images, audioUrl, title, author, musicTitle } = await resolveTikTokMedia(url)

  const wantVisual = explicitMode !== 'mp3'
  const wantAudio = explicitMode !== 'mp4'
  const fetchOpts = { headers: { 'User-Agent': BROWSER_UA } }

  const audioPrepPromise =
    wantAudio && audioUrl
      ? fetchBuffer(audioUrl, fetchOpts).then(async (rawAudio) =>
          isMp3Buffer(rawAudio) ? rawAudio : (await convertBufferToMp3(rawAudio)).buffer
        )
      : Promise.resolve(null)

  const mediaLabel = images.length > 0 ? `Slideshow ${images.length} Foto HD` : 'Video HD'
  const infoLines = []
  if (author) infoLines.push(`- Akun : \`@${author}\``)
  infoLines.push(`- Media : \`${mediaLabel}\``)
  if (wantAudio && (audioUrl || videoUrl)) {
    infoLines.push(`- Audio : \`MP3\``)
  }

  const cleanTitle = trimCaption(title)
  const caption = `*TikTok*\n\n${infoLines.join('\n')}${cleanTitle ? `\n\n${cleanTitle}` : ''}`
  const audioFileName = `${sanitizeFileName(musicTitle || title || author, 'tiktok_audio')}.mp3`

  let videoBuffer = null
  let videoHasAudio = false
  let lastSend = null

  // 4. Deliver: send HD visuals first and follow with MP3 audio when available.
  if (wantVisual) {
    if (images.length > 0) {
      const imageBuffers = await Promise.all(images.map((imgUrl) => fetchBuffer(imgUrl, fetchOpts)))
      for (let i = 0; i < imageBuffers.length; i++) {
        lastSend = await conn.sendMessage(
          m.chat,
          {
            image: imageBuffers[i],
            hd: true,
            ...(i === 0 ? { caption } : {})
          },
          { quoted: m }
        )
      }
    } else if (videoUrl) {
      videoBuffer = await fetchBuffer(videoUrl, fetchOpts)
      const { hasAudio, ...videoMeta } = await probeVideoMetadata(videoBuffer)
      videoHasAudio = Boolean(hasAudio)
      lastSend = await conn.sendMessage(
        m.chat,
        {
          video: videoBuffer,
          hd: true,
          mimetype: 'video/mp4',
          ...videoMeta,
          caption
        },
        { quoted: m }
      )
    }
  }

  if (wantAudio) {
    let mp3Buffer = await audioPrepPromise

    if (!mp3Buffer && !videoBuffer && videoUrl) {
      videoBuffer = await fetchBuffer(videoUrl, fetchOpts)
    }

    if (!mp3Buffer && videoBuffer && (videoHasAudio || (await hasAudioStream(videoBuffer)))) {
      mp3Buffer = (await convertBufferToMp3(videoBuffer)).buffer
    }

    if (mp3Buffer) {
      return await conn.sendMessage(
        m.chat,
        {
          audio: mp3Buffer,
          mimetype: 'audio/mpeg',
          fileName: audioFileName,
          ptt: false
        },
        { quoted: m }
      )
    }

    if (explicitMode === 'mp3') {
      return await m.reply(
        `*Audio Tidak Tersedia*\n\n` +
        `Konten TikTok tersebut tidak memiliki trek audio yang dapat diunduh.`
      )
    }
  }

  return lastSend
}

handler.help = ['tt <tautan>', 'tiktok <tautan>']
handler.tags = ['downloader']
handler.command = ['tt', 'tiktok', 'ttdl']

export default handler
