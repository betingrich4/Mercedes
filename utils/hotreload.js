import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import logger from './logger.js'

const execFileAsync = promisify(execFile)

export const HOT_RESTART_EXIT_CODE = 75

const IGNORED_PATH_SEGMENTS = new Set([
  'node_modules',
  'database',
  'media'
])

const TEMP_FILE_PATTERN = /(?:\.tmp|\.swp|\.swo|\.bak|~|\.part|\.crdownload)$/i

function isIgnoredPath(relPath) {
  if (!relPath) return true
  const normalized = relPath.replace(/\\/g, '/')
  if (TEMP_FILE_PATTERN.test(normalized)) return true
  const segments = normalized.split('/')
  if (segments.some((seg) => IGNORED_PATH_SEGMENTS.has(seg) || seg.startsWith('.'))) {
    return true
  }
  return false
}

// Normalize plugin map key identically to loadPlugins() relative path format.
export function normalizePluginKey(filePath) {
  return path.relative(process.cwd(), path.resolve(filePath))
}

// Verify JavaScript syntax via `node --check` before reloading or restarting.
async function checkJsSyntax(absPath) {
  try {
    await execFileAsync(process.execPath, ['--check', absPath], { timeout: 8000 })
    return { ok: true }
  } catch (err) {
    const detail = (err.stderr || err.message || 'Syntax error').trim().split('\n').slice(0, 4).join('\n')
    return { ok: false, error: detail }
  }
}

// Watch a directory recursively (native on Windows/macOS, with recursive subfolder fallback on Linux).
function watchRecursive(rootDir, onEvent) {
  const watchers = []

  const attachFallback = (dir) => {
    try {
      const w = fs.watch(dir, (eventType, filename) => {
        if (!filename) return
        const full = path.join(dir, filename.toString())
        onEvent(eventType, full)
        if (eventType === 'rename' && fs.existsSync(full)) {
          try {
            if (fs.statSync(full).isDirectory()) {
              attachFallback(full)
            }
          } catch {}
        }
      })
      w.on('error', () => {})
      watchers.push(w)
    } catch {}

    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory() && !IGNORED_PATH_SEGMENTS.has(entry.name)) {
          attachFallback(path.join(dir, entry.name))
        }
      }
    } catch {}
  }

  try {
    const w = fs.watch(rootDir, { recursive: true }, (eventType, filename) => {
      if (!filename) return
      const full = path.join(rootDir, filename.toString())
      onEvent(eventType, full)
    })
    w.on('error', () => {})
    watchers.push(w)
  } catch {
    attachFallback(rootDir)
  }

  return () => {
    for (const w of watchers) {
      try {
        w.close()
      } catch {}
    }
  }
}

/**
 * Starts the automatic file-change hot reloader:
 * - plugins/**\/*.js : instant in-process reload / mount / unmount (zero WhatsApp disconnect)
 * - config.json      : instant JSON validation & reload notification (zero WhatsApp disconnect)
 * - handler.js       : instant in-process handler swap after syntax check (zero WhatsApp disconnect)
 * - utils/** & index.js: syntax-checked graceful restart via built-in supervisor (zero stale ESM cache)
 */
export function startHotReloader({
  plugins,
  onPluginsMutated,
  onConfigReload,
  onHandlerReload,
  onCoreRestart,
  rootDir = process.cwd()
}) {
  const debounceTimers = new Map()
  let coreRestartTimer = null
  let coreRestartScheduled = false
  let pendingCoreFiles = new Set()
  let suspended = false

  const handlePluginChange = async (absPath, relPath) => {
    const mapKey = normalizePluginKey(absPath)

    if (!fs.existsSync(absPath)) {
      if (plugins.has(mapKey)) {
        plugins.delete(mapKey)
        if (typeof onPluginsMutated === 'function') onPluginsMutated()
        logger.warn(`Hot Reload ➜ Unmounted deleted plugin: ${relPath}`)
      }
      return
    }

    try {
      if (!fs.statSync(absPath).isFile()) return
    } catch {
      return
    }

    const syntax = await checkJsSyntax(absPath)
    if (!syntax.ok) {
      logger.warn(`Hot Reload ➜ Skipped ${relPath} (syntax error, previous version kept active):\n${syntax.error}`)
      return
    }

    try {
      const fileUrl = `${pathToFileURL(absPath).href}?update=${Date.now()}`
      const freshModule = await import(fileUrl)
      const isNew = !plugins.has(mapKey)
      plugins.set(mapKey, freshModule)
      if (typeof onPluginsMutated === 'function') onPluginsMutated()
      logger.success(`Hot Reload ➜ ${isNew ? 'Mounted new' : 'Reloaded'} plugin: ${relPath}`)
    } catch (err) {
      logger.error(`Hot Reload Failure [${relPath}] (previous version kept active)`, err)
    }
  }

  const handleConfigChange = (absPath) => {
    if (!fs.existsSync(absPath)) return
    try {
      JSON.parse(fs.readFileSync(absPath, 'utf8'))
      if (typeof onConfigReload === 'function') onConfigReload()
      logger.success('Hot Reload ➜ Configuration refreshed (config.json)')
    } catch (err) {
      logger.warn(`Hot Reload ➜ Ignored invalid config.json mid-edit: ${err.message}`)
    }
  }

  const handleHandlerChange = async (absPath, relPath) => {
    if (!fs.existsSync(absPath)) return
    const syntax = await checkJsSyntax(absPath)
    if (!syntax.ok) {
      logger.warn(`Hot Reload ➜ Skipped ${relPath} (syntax error, active handler preserved):\n${syntax.error}`)
      return
    }

    try {
      const fileUrl = `${pathToFileURL(absPath).href}?update=${Date.now()}`
      const freshHandlerMod = await import(fileUrl)
      if (typeof freshHandlerMod.handleMessages !== 'function') {
        logger.warn(`Hot Reload ➜ Skipped ${relPath}: handleMessages export missing`)
        return
      }
      if (typeof onHandlerReload === 'function') {
        onHandlerReload(freshHandlerMod)
      }
      logger.success(`Hot Reload ➜ Swapped live message handler (${relPath})`)
    } catch (err) {
      logger.error(`Hot Reload Failure [${relPath}]`, err)
    }
  }

  const scheduleCoreRestart = (absPath, relPath) => {
    if (coreRestartScheduled) return
    pendingCoreFiles.add(relPath)

    if (coreRestartTimer) clearTimeout(coreRestartTimer)
    coreRestartTimer = setTimeout(async () => {
      coreRestartTimer = null
      const changedList = [...pendingCoreFiles]
      pendingCoreFiles = new Set()

      // Verify syntax of every modified core JS file before restarting the runtime.
      for (const rel of changedList) {
        const full = path.resolve(rootDir, rel)
        if (!fs.existsSync(full)) continue
        const syntax = await checkJsSyntax(full)
        if (!syntax.ok) {
          logger.warn(`Hot Reload ➜ Core restart aborted (${rel} has syntax error):\n${syntax.error}`)
          return
        }
      }

      coreRestartScheduled = true
      logger.process(`Hot Reload ➜ Core updated (${changedList.join(', ')}). Restarting cleanly...`)
      if (typeof onCoreRestart === 'function') {
        await onCoreRestart(changedList)
      }
    }, 900)
  }

  const onFsEvent = (_eventType, rawFullPath) => {
    if (suspended) return
    const absPath = path.resolve(rawFullPath)
    const relPath = path.relative(rootDir, absPath)
    if (isIgnoredPath(relPath)) return

    const normRel = relPath.replace(/\\/g, '/')
    const isPluginFile = normRel.startsWith('plugins/') && normRel.endsWith('.js')
    const isConfigFile = normRel === 'config.json'
    const isHandlerFile = normRel === 'handler.js'
    const isCoreFile =
      normRel === 'index.js' ||
      (normRel.startsWith('utils/') && normRel.endsWith('.js'))

    if (!isPluginFile && !isConfigFile && !isHandlerFile && !isCoreFile) return

    if (isCoreFile) {
      scheduleCoreRestart(absPath, normRel)
      return
    }

    const existingTimer = debounceTimers.get(absPath)
    if (existingTimer) clearTimeout(existingTimer)

    const timer = setTimeout(() => {
      debounceTimers.delete(absPath)
      if (isPluginFile) {
        handlePluginChange(absPath, normRel).catch(() => {})
      } else if (isConfigFile) {
        handleConfigChange(absPath)
      } else if (isHandlerFile) {
        handleHandlerChange(absPath, normRel).catch(() => {})
      }
    }, 300)

    debounceTimers.set(absPath, timer)
  }

  const stopWatchers = watchRecursive(rootDir, onFsEvent)
  logger.info('Hot Reload watcher active (plugins, handler, config, utils, index.js).')

  const stop = () => {
    stopWatchers()
    for (const timer of debounceTimers.values()) clearTimeout(timer)
    debounceTimers.clear()
    if (coreRestartTimer) clearTimeout(coreRestartTimer)
  }

  stop.setSuspended = (flag) => {
    suspended = Boolean(flag)
    if (suspended) {
      for (const timer of debounceTimers.values()) clearTimeout(timer)
      debounceTimers.clear()
      if (coreRestartTimer) {
        clearTimeout(coreRestartTimer)
        coreRestartTimer = null
      }
      pendingCoreFiles = new Set()
    }
  }

  return stop
}

export default {
  startHotReloader,
  normalizePluginKey,
  HOT_RESTART_EXIT_CODE
}
