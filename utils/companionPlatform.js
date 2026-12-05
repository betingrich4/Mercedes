import fs from 'node:fs'
import module from 'node:module'
import path from 'node:path'

export const VALID_DEVICE_PROFILES = ['auto', 'android', 'smb_android', 'web']

const HINT_FILE_REL = path.join('database', 'companion-hint.json')
const DETECT_TIMEOUT_MS = 4500

const BUSINESS_OG_PATTERN =
  /^(?:business account|akun bisnis|cuenta de empresa|conta comercial|compte professionnel|unternehmenskonto|account business|zakelijk account|бизнес-аккаунт|حساب تجاري|व्यावसायिक खाता)$/i

const PROFILE_CONFIGS = {
  web: {
    id: 'web',
    label: 'Web Browser (Chrome Desktop)',
    browser: ['Mac OS', 'Chrome', '14.4.1'],
    companionPlatform: 'web',
    supportsViewOnce: false
  },
  android: {
    id: 'android',
    label: 'WhatsApp Biasa (Android Companion)',
    browser: ['Android', 'Android', '14.0.0'],
    companionPlatform: 'android',
    supportsViewOnce: true
  },
  smb_android: {
    id: 'smb_android',
    label: 'WhatsApp Business (SMB Android Companion)',
    browser: ['Android', 'Android', '14.0.0'],
    companionPlatform: 'smb_android',
    supportsViewOnce: true
  }
}

let hookInstalled = false
let hookActive = false

/**
 * Installs a lightweight, in-memory Node ESM load hook before importing `@rexxhayanasi/elaina-baileys`
 * so `validate-connection.js` can emit `UserAgent.Platform.SMB_ANDROID` + `webInfo` when
 * `config.companionPlatform === 'smb_android'` (required for WhatsApp Business accounts to
 * accept Android-phone-class linking and receive View-Once media per Baileys #2782), without
 * modifying any files inside `node_modules`.
 *
 * NOTE: Keep imports in this file strictly limited to Node built-ins so importing it
 * prior to `@rexxhayanasi/elaina-baileys` never triggers premature evaluation of Baileys.
 */
export function installCompanionPlatformHook() {
  if (hookInstalled) return hookActive
  hookInstalled = true

  if (typeof module.registerHooks !== 'function') {
    return false
  }

  try {
    module.registerHooks({
      load(url, context, nextLoad) {
        if (url.endsWith('/src/Utils/validate-connection.js')) {
          try {
            let source = fs.readFileSync(new URL(url), 'utf8')
            const platformPattern =
              /platform:\s*config\.browser\[1\]\.toLocaleLowerCase\(\)\.includes\(['"]android['"]\)\s*\?\s*proto\.ClientPayload\.UserAgent\.Platform\.ANDROID\s*:\s*proto\.ClientPayload\.UserAgent\.Platform\.WEB\s*,/
            const webInfoPattern =
              /if\s*\(\s*!config\.browser\[1\]\.toLocaleLowerCase\(\)\.includes\(['"]android['"]\)\s*\)\s*\{/

            if (platformPattern.test(source) && webInfoPattern.test(source)) {
              source = source
                .replace(
                  platformPattern,
                  "platform: config.companionPlatform === 'smb_android' ? proto.ClientPayload.UserAgent.Platform.SMB_ANDROID : config.browser[1].toLocaleLowerCase().includes('android') ? proto.ClientPayload.UserAgent.Platform.ANDROID : proto.ClientPayload.UserAgent.Platform.WEB,"
                )
                .replace(
                  webInfoPattern,
                  "if (config.companionPlatform === 'smb_android' || !config.browser[1].toLocaleLowerCase().includes('android')) {"
                )
              return { format: 'module', source, shortCircuit: true }
            }
          } catch {}
        }
        return nextLoad(url, context)
      }
    })
    hookActive = true
    return true
  } catch {
    return false
  }
}

export function isSmbAndroidHookSupported() {
  return hookActive || typeof module.registerHooks === 'function'
}

export function normalizeDeviceProfile(raw) {
  const clean = String(raw || '').trim().toLowerCase()
  return VALID_DEVICE_PROFILES.includes(clean) ? clean : 'auto'
}

export function getConfiguredDeviceProfile(rootDir = process.cwd()) {
  try {
    const cfgPath = path.resolve(rootDir, 'config.json')
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
      return normalizeDeviceProfile(parsed?.deviceProfile)
    }
  } catch {}
  return 'auto'
}

export function readCompanionHint(rootDir = process.cwd()) {
  try {
    const p = path.resolve(rootDir, HINT_FILE_REL)
    if (!fs.existsSync(p)) return null
    return JSON.parse(fs.readFileSync(p, 'utf8'))
  } catch {
    return null
  }
}

export function saveCompanionHint(patch = {}, rootDir = process.cwd()) {
  try {
    const p = path.resolve(rootDir, HINT_FILE_REL)
    const dir = path.dirname(p)
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
    const prev = readCompanionHint(rootDir) || {}
    const next = { ...prev, ...patch, updatedAt: Date.now() }
    fs.writeFileSync(p, JSON.stringify(next, null, 2) + '\n', 'utf8')
    return next
  } catch {
    return null
  }
}

export function isBusinessPlatformName(platformName) {
  const clean = String(platformName || '').trim().toLowerCase()
  return clean === 'smba' || clean === 'smbi' || clean.startsWith('smb')
}

function extractMetaContent(html, attrName, attrVal) {
  const tagRx = new RegExp(`<meta\\b[^>]*\\b${attrName}=["']${attrVal}["'][^>]*>`, 'i')
  const tag = html.match(tagRx)?.[0]
  if (!tag) return ''
  return (tag.match(/\bcontent=["']([^"']*)["']/i)?.[1] || '').trim()
}

/**
 * Automatically detects whether a target WhatsApp phone number runs WhatsApp Business
 * or standard WhatsApp Messenger BEFORE pairing via `wa.me` OpenGraph metadata and
 * cached `companion-hint.json` history, with fast fail-safe timeout.
 */
export async function detectAccountProfile({
  phoneNumber = '',
  rootDir = process.cwd(),
  timeoutMs = DETECT_TIMEOUT_MS
} = {}) {
  const digits = String(phoneNumber || '').replace(/[^0-9]/g, '')
  const hint = readCompanionHint(rootDir)

  if (digits) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const res = await fetch(`https://wa.me/${encodeURIComponent(digits)}`, {
        signal: controller.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
          'Accept-Language': 'en-US,en;q=0.9'
        }
      })
      if (res.ok) {
        const html = await res.text()
        const ogDesc = extractMetaContent(html, 'property', 'og:description')
        const metaDesc = extractMetaContent(html, 'name', 'description')
        const ogTitle = extractMetaContent(html, 'property', 'og:title')

        if (BUSINESS_OG_PATTERN.test(ogDesc) || BUSINESS_OG_PATTERN.test(metaDesc)) {
          return {
            profile: 'smb_android',
            accountType: 'business',
            source: 'wa.me',
            displayName: ogTitle || null
          }
        }

        if (ogDesc.toLowerCase().includes('whatsapp: more than')) {
          return {
            profile: 'android',
            accountType: 'regular',
            source: 'wa.me',
            displayName: null
          }
        }
      }
    } catch {
      // Network/timeout fallback handled cleanly below.
    } finally {
      clearTimeout(timer)
    }
  }

  // Fallback to previous primary phone platform hint if matching phone or QR mode.
  if (hint?.platform) {
    const hintPhone = String(hint.phoneNumber || '').replace(/[^0-9]/g, '')
    if (!digits || !hintPhone || digits === hintPhone) {
      const biz = isBusinessPlatformName(hint.platform)
      return {
        profile: biz ? 'smb_android' : 'android',
        accountType: biz ? 'business' : 'regular',
        source: 'hint',
        displayName: null
      }
    }
  }

  return {
    profile: 'android',
    accountType: 'regular',
    source: 'default',
    displayName: null
  }
}

export function getCompanionProfileConfig(profileId, creds = null, rootDir = process.cwd()) {
  const normalized = normalizeDeviceProfile(profileId)
  if (normalized === 'auto') {
    const saved = normalizeDeviceProfile(creds?.companionProfile)
    if (saved !== 'auto' && PROFILE_CONFIGS[saved]) {
      return PROFILE_CONFIGS[saved]
    }
    const configured = getConfiguredDeviceProfile(rootDir)
    if (configured !== 'auto' && PROFILE_CONFIGS[configured]) {
      return PROFILE_CONFIGS[configured]
    }
    return PROFILE_CONFIGS.web
  }
  return PROFILE_CONFIGS[normalized] || PROFILE_CONFIGS.web
}

export function describeActiveSessionProfile(sock, creds = null) {
  const saved = creds?.companionProfile || sock?.authState?.creds?.companionProfile
  if (saved && PROFILE_CONFIGS[saved]) {
    return PROFILE_CONFIGS[saved]
  }
  const configured = getConfiguredDeviceProfile()
  if (configured !== 'auto' && PROFILE_CONFIGS[configured]) {
    return PROFILE_CONFIGS[configured]
  }
  return PROFILE_CONFIGS.web
}
