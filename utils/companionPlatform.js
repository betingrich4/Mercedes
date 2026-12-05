import fs from 'node:fs'
import module from 'node:module'
import path from 'node:path'

export const VALID_DEVICE_PROFILES = ['auto', 'android', 'smb_android', 'web']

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
