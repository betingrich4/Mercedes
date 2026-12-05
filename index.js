import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import readline from 'node:readline/promises'
import { stdin as input, stdout as output } from 'node:process'

const HOT_RESTART_EXIT_CODE = 75

// ─── LIGHTWEIGHT FOREGROUND SUPERVISOR (ZERO DB LOCK / WINDOWS CMD FRIENDLY) ──
async function runSupervisor() {
  let child = null
  let shuttingDown = false

  const forwardSignal = (sig) => {
    shuttingDown = true
    if (child && !child.killed) {
      try {
        child.kill(sig)
      } catch {}
    }
  }

  process.on('SIGINT', () => forwardSignal('SIGINT'))
  process.on('SIGTERM', () => forwardSignal('SIGTERM'))

  while (!shuttingDown) {
    const startedAt = Date.now()
    const exitCode = await new Promise((resolve) => {
      child = spawn(process.execPath, process.argv.slice(1), {
        cwd: process.cwd(),
        stdio: 'inherit',
        env: { ...process.env, __MARIMO_WORKER: '1' }
      })
      child.on('exit', (code) => resolve(code ?? 0))
      child.on('error', () => resolve(1))
    })

    if (shuttingDown || exitCode !== HOT_RESTART_EXIT_CODE) {
      process.exit(exitCode)
    }

    const elapsed = Date.now() - startedAt
    const waitMs = elapsed < 3000 ? 2500 : 600
    await new Promise((r) => setTimeout(r, waitMs))
  }
}

// ─── SUPPRESS NOISY LIBSIGNAL SESSION DUMPS ──────────────────────────────────
const LIBSIGNAL_NOISE_PATTERNS = [
  'Closing session:',
  'Opening session:',
  'Removing old closed session:',
  'Session already closed',
  'Session already open',
  'Closing open session in favor of incoming prekey bundle',
  'Decrypted message with closed session.',
  'Migrating session to:',
  'Failed to decrypt message with any known session',
  'Session error:',
  'SessionEntry {'
]

const isLibsignalNoise = (args) => {
  for (const arg of args) {
    if (typeof arg === 'string' && LIBSIGNAL_NOISE_PATTERNS.some((p) => arg.includes(p))) {
      return true
    }
    if (arg && typeof arg === 'object' && arg.constructor?.name === 'SessionEntry') {
      return true
    }
  }
  return false
}

function installConsoleNoiseFilter() {
  for (const method of ['log', 'info', 'warn', 'error']) {
    const original = console[method].bind(console)
    console[method] = (...args) => {
      if (isLibsignalNoise(args)) return
      original(...args)
    }
  }
}

async function promptInput(questionText) {
  const rl = readline.createInterface({ input, output })
  try {
    return await rl.question(questionText)
  } finally {
    rl.close()
  }
}

// ─── WORKER RUNTIME ──────────────────────────────────────────────────────────
async function startWorker() {
  installConsoleNoiseFilter()

  // Register ESM companion platform hook BEFORE loading @rexxhayanasi/elaina-baileys.
  const companionPlatformMod = await import('./utils/companionPlatform.js')
  const {
    installCompanionPlatformHook,
    getConfiguredDeviceProfile,
    getCompanionProfileConfig,
    detectAccountProfile,
    saveCompanionHint,
    isSmbAndroidHookSupported
  } = companionPlatformMod
  installCompanionPlatformHook()

  const [
    baileysMod,
    pinoMod,
    qrcodeMod,
    loggerMod,
    storeMod,
    crmstoreMod,
    errorHandlerMod,
    handlerMod,
    myfunctionMod,
    hotreloadMod,
    calldebugMod,
    offlineSyncMod,
    pairingGuardMod,
    updaterMod,
    ffmpegMod,
    ffmpegPathMod
  ] = await Promise.all([
    import('@rexxhayanasi/elaina-baileys'),
    import('pino'),
    import('qrcode-terminal'),
    import('./utils/logger.js'),
    import('./utils/store.js'),
    import('./utils/crmstore.js'),
    import('./utils/errorHandler.js'),
    import('./handler.js'),
    import('./utils/myfunction.js'),
    import('./utils/hotreload.js'),
    import('./utils/calldebug.js'),
    import('./utils/offlineSync.js'),
    import('./utils/pairingGuard.js'),
    import('./utils/updater.js'),
    import('fluent-ffmpeg'),
    import('ffmpeg-static')
  ])

  const makeWASocket = baileysMod.default
  const { makeCacheableSignalKeyStore, DisconnectReason, jidNormalizedUser, proto } = baileysMod
  const pino = pinoMod.default
  const qrcode = qrcodeMod.default
  const logger = loggerMod.default
  const store = storeMod.default
  const crmstore = crmstoreMod.default
  const { initGlobalErrorTrap } = errorHandlerMod
  const {
    pruneViewOnceCache,
    detectViewOnce,
    cacheViewOnceMessage,
    isUnavailableViewOnceStub,
    recordUnavailableViewOnce,
    getViewOnceExtractor,
    invalidateConfigCache
  } = myfunctionMod
  const { startHotReloader, normalizePluginKey } = hotreloadMod
  const { bindCallDebugger } = calldebugMod
  const { bindOfflineSyncGuard } = offlineSyncMod
  const { bindPairingCodeGuard, isAuthCredsComplete, isIncompletePairingCreds } = pairingGuardMod
  const { registerUpdaterRuntimeHooks, runStartupVersionCheck, startUpdateWatcher } = updaterMod
  const ffmpeg = ffmpegMod.default
  const ffmpegPath = ffmpegPathMod.default

  // Hot-swappable handler references (updated in-process whenever handler.js changes)
  let activeHandleMessages = handlerMod.handleMessages
  let activeMarkSocketConnected = handlerMod.markSocketConnected
  let activeInvalidateCommandIndex = handlerMod.invalidateCommandIndex

  if (ffmpegPath) {
    ffmpeg.setFfmpegPath(ffmpegPath)
    process.env.FFMPEG_PATH = ffmpegPath
    const ffmpegDir = path.dirname(ffmpegPath)
    if (!String(process.env.PATH || '').includes(ffmpegDir)) {
      process.env.PATH = `${ffmpegDir}${path.delimiter}${process.env.PATH || ''}`
    }
  }

  initGlobalErrorTrap()

  const PLUGINS_DIR = './plugins'
  const plugins = new Map()
  let activeSock = null
  let activeConnSeq = 0
  let reconnectTimer = null
  let reconnectAttempt = 0
  let credsSaveQueue = Promise.resolve()
  let isGracefulShutdown = false
  let pairingCodeRequested = false
  let gempaWatcherInterval = null
  let stopHotReloader = null
  let stopUpdateWatcher = null
  const backgroundIntervals = []

  // ─── RECURSIVE PLUGIN LOADER ────────────────────────────────────────────────
  async function loadPlugins(dir = PLUGINS_DIR) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true })
      return
    }

    const entries = fs.readdirSync(dir, { withFileTypes: true })

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name)

      if (entry.isDirectory()) {
        await loadPlugins(fullPath)
      } else if (entry.isFile() && entry.name.endsWith('.js')) {
        try {
          const mapKey = normalizePluginKey(fullPath)
          const fileUrl = pathToFileURL(path.resolve(fullPath)).href + `?update=${Date.now()}`
          const module = await import(fileUrl)
          plugins.set(mapKey, module)
          logger.info(`Mounted Plugin ➜ ${entry.name}`)
        } catch (err) {
          logger.error(`Plugin Import Failure [${entry.name}]`, err)
        }
      }
    }

    if (typeof activeInvalidateCommandIndex === 'function') {
      activeInvalidateCommandIndex()
    }
  }

  // ─── REAL-TIME BMKG EARTHQUAKE WATCHER ──────────────────────────────────────
  async function startGempaWatcher() {
    if (gempaWatcherInterval) return

    const checkGempa = async () => {
      try {
        const sock = activeSock
        if (!sock) return
        const subscribers = store.getGempaSubscribers()
        if (!subscribers || subscribers.length === 0) return

        const res = await fetch('https://data.bmkg.go.id/DataMKG/TEWS/autogempa.json')
        if (!res.ok) return
        const data = await res.json()
        const gempa = data?.Infogempa?.gempa
        if (!gempa) return

        const currentId = `${gempa.DateTime || gempa.Tanggal + '_' + gempa.Jam}`
        const lastId = store.getLastGempaState('latest_earthquake_id')

        if (!lastId) {
          store.setLastGempaState('latest_earthquake_id', currentId)
          return
        }

        if (currentId === lastId) return

        store.setLastGempaState('latest_earthquake_id', currentId)

        const shakemapUrl = `https://data.bmkg.go.id/DataMKG/TEWS/${gempa.Shakemap}`
        const imgRes = await fetch(shakemapUrl)
        const imageBuffer = imgRes.ok ? Buffer.from(await imgRes.arrayBuffer()) : null

        const caption =
          `*Peringatan Gempa BMKG*\n\n` +
          `- Waktu : \`${gempa.Tanggal}, ${gempa.Jam}\`\n` +
          `- Magnitudo : \`${gempa.Magnitude} SR\`\n` +
          `- Kedalaman : \`${gempa.Kedalaman}\`\n` +
          `- Koordinat : \`${gempa.Coordinates}\` (${gempa.Lintang}, ${gempa.Bujur})\n` +
          `- Lokasi : ${gempa.Wilayah}\n` +
          `- Potensi : ${gempa.Potensi}\n` +
          `- Dirasakan : ${gempa.Dirasakan || 'Tidak tercatat'}\n\n` +
          `*Sumber:* BMKG Indonesia`

        for (const targetJid of subscribers) {
          try {
            if (imageBuffer) {
              await sock.sendMessage(targetJid, {
                image: imageBuffer,
                caption,
                ...(!targetJid.endsWith('@newsletter') ? { hd: true } : {})
              })
            } else {
              await sock.sendMessage(targetJid, { text: caption })
            }
          } catch {}
        }
      } catch {}
    }

    gempaWatcherInterval = setInterval(checkGempa, 60 * 1000)
    backgroundIntervals.push(gempaWatcherInterval)
    checkGempa().catch(() => {})
  }

  // Safely tear down an old/dead socket so duplicate sockets can never overlap.
  function teardownSocket(sock) {
    if (!sock) return
    try {
      sock.__pairingGuardCleanup?.()
    } catch {}
    try {
      sock.__offlineSyncCleanup?.()
    } catch {}
    try {
      sock.ev.removeAllListeners()
    } catch {}
    try {
      sock.ws?.close()
    } catch {}
  }

  // Cleanly tear down socket, pending creds writes, timers, and SQLite WAL before exit.
  async function gracefulShutdown(exitCode = 0) {
    if (isGracefulShutdown) return
    isGracefulShutdown = true

    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    if (stopUpdateWatcher) {
      try {
        stopUpdateWatcher()
      } catch {}
    }
    if (stopHotReloader) {
      try {
        stopHotReloader()
      } catch {}
    }
    for (const id of backgroundIntervals) clearInterval(id)

    teardownSocket(activeSock)
    activeSock = null

    try {
      await credsSaveQueue
    } catch {}

    // Give WhatsApp server ~1s to release the socket cleanly so respawn avoids 440 conflict.
    await new Promise((r) => setTimeout(r, 1000))

    store.close()
    crmstore.close()
    process.exit(exitCode)
  }

  process.on('SIGINT', () => gracefulShutdown(0))
  process.on('SIGTERM', () => gracefulShutdown(0))

  // ─── SOCKET CORE POWERED BY HARDENED SQLITE STORE ───────────────────────────
  async function connectToWhatsApp(state, saveCreds, clearAuth, authMethod, phoneNumber, profileId = 'auto', autoToggleOnRetry = false) {
    if (isGracefulShutdown) return null

    const connSeq = ++activeConnSeq
    if (activeSock) {
      teardownSocket(activeSock)
      activeSock = null
    }

    const activeProfile = getCompanionProfileConfig(profileId, state.creds)
    if (state.creds && activeProfile.id !== 'web') {
      state.creds.companionProfile = activeProfile.id
    }
    if (activeProfile.id === 'smb_android' && !isSmbAndroidHookSupported()) {
      logger.warn('SMB Android hook requires Node.js >= 22.15; falling back to standard Android companion header.')
    }
    logger.info(`Companion Profile ➜ ${activeProfile.label}`)

    const pinoLogger = pino({ level: 'silent' })

    const sock = makeWASocket({
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, pinoLogger)
      },
      logger: pinoLogger,
      browser: activeProfile.browser,
      companionPlatform: activeProfile.companionPlatform,
      markOnlineOnConnect: true,
      generateHighQualityLinkPreview: true,
      linkPreviewImageThumbnailWidth: 640,
      syncFullHistory: false,
      // Allow INITIAL_BOOTSTRAP so Baileys receives initial LID<->PN mappings (prevents 500/Bad MAC session instability)
      // while skipping FULL/RECENT bulk history downloads for fast startup.
      shouldSyncHistoryMessage: ({ syncType }) =>
        syncType === proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP,
      shouldIgnoreJid: (jid) => jid === 'status@broadcast',
      fireInitQueries: true,
      keepAliveIntervalMs: 25000,
      connectTimeoutMs: 30000,
      defaultQueryTimeoutMs: 60000,
      retryRequestDelayMs: 300,
      maxRetryQueueSize: 64,
      maxMsgRetryCount: 5,
      maxAckRetryCount: 3,
      enableAutoSessionRecreation: true,
      enableRecentMessageCache: true,
      msgRetryCounterCache: store.msgRetryCounterCache,

      // Bind getMessage & cachedGroupMetadata to tuned SQLite store
      getMessage: async (key) => await store.loadMessage(key.remoteJid, key.id),
      cachedGroupMetadata: async (jid) => store.getGroupMetadata(jid)
    })

    activeSock = sock

    // Fix upstream Baileys >100 offline_batch stall, un-acked <status> stanzas, and Android/9f318cd pairing code bugs
    sock.__offlineSyncCleanup = bindOfflineSyncGuard(sock).cleanup
    const pairingGuard = bindPairingCodeGuard(sock, { browser: activeProfile.browser, logger })
    let pairingFallbackTimer = null
    sock.__pairingGuardCleanup = () => {
      if (pairingFallbackTimer) {
        clearTimeout(pairingFallbackTimer)
        pairingFallbackTimer = null
      }
      pairingGuard.cleanup()
    }

    // Serialize creds.update persistence so rapid pre-key/session mutations never race.
    sock.ev.on('creds.update', () => {
      credsSaveQueue = credsSaveQueue
        .then(() => saveCreds())
        .catch((err) => logger.warn(`Credential flush warning: ${err?.message || err}`))
    })

    // Bind WhatsApp events (Contacts, LID, Messages, Groups, View-Once snapshots, Call Debug) to SQLite store
    store.bind(sock.ev)
    crmstore.bind(sock)
    getViewOnceExtractor(sock)
    bindCallDebugger(sock)

    let pairingIssuedThisSocket = false
    const triggerPairingCodeRequest = async () => {
      if (
        connSeq !== activeConnSeq ||
        isGracefulShutdown ||
        pairingIssuedThisSocket ||
        pairingCodeRequested ||
        isAuthCredsComplete(state.creds) ||
        authMethod !== '1' ||
        !phoneNumber
      ) {
        return
      }
      if (pairingFallbackTimer) {
        clearTimeout(pairingFallbackTimer)
        pairingFallbackTimer = null
      }
      pairingIssuedThisSocket = true
      pairingCodeRequested = true
      try {
        const code = await sock.requestPairingCode(phoneNumber)
        if (connSeq !== activeConnSeq || isGracefulShutdown) return
        logger.pairingCode(phoneNumber, code)
      } catch (err) {
        pairingIssuedThisSocket = false
        pairingCodeRequested = false
        if (connSeq === activeConnSeq && !isGracefulShutdown) {
          logger.failed(`Failed to generate pairing code: ${err?.message || err}`)
        }
      }
    }

    // Fallback in case the socket completes handshake without emitting a qr frame first.
    if (!isAuthCredsComplete(state.creds) && authMethod === '1' && phoneNumber) {
      pairingFallbackTimer = setTimeout(() => {
        pairingFallbackTimer = null
        if (sock.ws?.isOpen) {
          void triggerPairingCodeRequest()
        }
      }, 10000)
      pairingFallbackTimer.unref?.()
    }

    sock.ev.on('connection.update', async (update) => {
      if (connSeq !== activeConnSeq) return
      const { connection, lastDisconnect, qr } = update

      if (qr && !isAuthCredsComplete(state.creds)) {
        if (authMethod === '1' && phoneNumber) {
          void triggerPairingCodeRequest()
        } else if (authMethod === '2') {
          logger.info('Scan visual QR matrix below:')
          console.log('')
          qrcode.generate(qr, { small: true })
          console.log('\n  Open WhatsApp ❯ Linked Devices ❯ Link a Device\n')
        }
      }

      if (connection === 'connecting') {
        logger.process('Initiating cryptographic handshake with WhatsApp server...')
      }

      if (connection === 'open') {
        reconnectAttempt = 0
        if (state.creds && !state.creds.companionProfile && activeProfile.id !== 'web') {
          state.creds.companionProfile = activeProfile.id
          credsSaveQueue = credsSaveQueue.then(() => saveCreds()).catch(() => {})
        }
        if (reconnectTimer) {
          clearTimeout(reconnectTimer)
          reconnectTimer = null
        }
        if (typeof activeMarkSocketConnected === 'function') {
          activeMarkSocketConnected()
        }
        const botJid = jidNormalizedUser(sock.user.id)
        saveCompanionHint({
          platform: state.creds?.platform || null,
          companionProfile: activeProfile.id,
          phoneNumber: botJid.split('@')[0].split(':')[0]
        })
        logger.connected(botJid)
        logger.success(`habNoir Core ready with [${plugins.size}] mounted plugins (concurrent mode).`)
        store.pruneSessionKeys().catch(() => {})
        store.pruneProcessedMessages()
        startGempaWatcher()
        stopUpdateWatcher?.onSocketConnected?.()
      }

      if (connection === 'close') {
        if (isGracefulShutdown) return

        const err = lastDisconnect?.error
        const statusCode = err?.output?.statusCode
        const reason = err?.message || 'Unknown'
        const streamDetail = err?.data?.tag || err?.data?.attrs?.reason || ''
        const isLoggedOut = statusCode === DisconnectReason.loggedOut

        if (isLoggedOut) {
          logger.failed('Session revoked or logged out from device.')
          logger.info('Purging SQLite session credentials...')
          try {
            if (clearAuth) await clearAuth()
            logger.success('Database session cleared. Restart application to authenticate again.')
          } catch {
            logger.warn('Please clear the session table manually.')
          }
          await gracefulShutdown(0)
          return
        }

        // Prevent duplicate overlapping reconnect timers if multiple close events fire.
        if (reconnectTimer) return

        teardownSocket(sock)
        if (activeSock === sock) activeSock = null
        if (!isAuthCredsComplete(state.creds)) {
          pairingCodeRequested = false
        }

        const isRestartRequired = statusCode === DisconnectReason.restartRequired
        reconnectAttempt++
        const baseDelay = isRestartRequired
          ? 1200
          : Math.min(2000 * Math.pow(1.8, Math.min(reconnectAttempt - 1, 5)), 30000)
        const jitter = Math.floor(Math.random() * 600)
        const delayMs = Math.round(baseDelay + jitter)

        if (isRestartRequired) {
          logger.info('Handshake restart requested (515). Reconnecting cleanly...')
        } else {
          const detailSuffix = streamDetail ? ` (${streamDetail})` : ''
          logger.warn(`Connection dropped [${statusCode || 'ERR'}] ➜ ${reason}${detailSuffix}`)
          logger.running(`Re-establishing socket in ${(delayMs / 1000).toFixed(1)}s (attempt #${reconnectAttempt})...`)
        }

        reconnectTimer = setTimeout(async () => {
          reconnectTimer = null
          if (isGracefulShutdown) return
          try {
            await credsSaveQueue
            const freshAuth = await store.getAuthState()
            let nextProfileId = profileId
            if (
              autoToggleOnRetry &&
              !isAuthCredsComplete(freshAuth.state.creds) &&
              !isRestartRequired &&
              (profileId === 'android' || profileId === 'smb_android')
            ) {
              nextProfileId = profileId === 'android' ? 'smb_android' : 'android'
              logger.warn(`Pairing did not complete under ${profileId}. Switching companion profile to ${nextProfileId}...`)
            }
            await connectToWhatsApp(
              freshAuth.state,
              freshAuth.saveCreds,
              freshAuth.clearAuth,
              authMethod,
              phoneNumber,
              nextProfileId,
              autoToggleOnRetry
            )
          } catch (reconnErr) {
            logger.error('Reconnect Failure', reconnErr)
          }
        }, delayMs)
      }
    })

    // Messages Event Listener — ZERO-QUEUE CONCURRENT DISPATCH
    sock.ev.on('messages.upsert', ({ messages, type }) => {
      if (connSeq !== activeConnSeq || !Array.isArray(messages) || messages.length === 0) return

      if (type !== 'notify') {
        for (let i = 0; i < messages.length; i++) {
          const m = messages[i]
          if (isUnavailableViewOnceStub(m)) {
            recordUnavailableViewOnce(m)
          } else if (m?.message && detectViewOnce(m)) {
            cacheViewOnceMessage(sock, m).catch(() => {})
          }
        }
        return
      }

      // Dispatch every message concurrently so slow commands (!saudio, !tt, !ig) never block fast ones (!ping, !menu).
      for (let i = 0; i < messages.length; i++) {
        const m = messages[i]
        if (!m.message && !m.key?.isViewOnce) continue
        Promise.resolve(activeHandleMessages(sock, m, plugins)).catch((err) => {
          logger.error('Concurrent Message Handler Error', err)
        })
      }
    })

    return sock
  }

  // ─── INITIALIZATION ─────────────────────────────────────────────────────────
  logger.banner()

  logger.process('Mounting system plugins from ./plugins/**...')
  await loadPlugins()
  logger.success(`Plugin subsystem loaded. Total: ${plugins.size} plugins active.\n`)

  // Start automatic hot reloader for plugins, handler, config, utils, and core runtime
  stopHotReloader = startHotReloader({
    plugins,
    onPluginsMutated: () => {
      if (typeof activeInvalidateCommandIndex === 'function') {
        activeInvalidateCommandIndex()
      }
    },
    onConfigReload: () => {
      invalidateConfigCache()
    },
    onHandlerReload: (freshMod) => {
      activeHandleMessages = freshMod.handleMessages
      activeMarkSocketConnected = freshMod.markSocketConnected
      activeInvalidateCommandIndex = freshMod.invalidateCommandIndex
      if (typeof activeMarkSocketConnected === 'function') {
        activeMarkSocketConnected()
      }
      if (typeof activeInvalidateCommandIndex === 'function') {
        activeInvalidateCommandIndex()
      }
    },
    onCoreRestart: async () => {
      await gracefulShutdown(HOT_RESTART_EXIT_CODE)
    }
  })

  registerUpdaterRuntimeHooks({
    setHotReloadSuspended: (flag) => stopHotReloader?.setSuspended?.(flag),
    requestCoreRestart: () => gracefulShutdown(HOT_RESTART_EXIT_CODE)
  })

  // Complete base version check BEFORE prompting authentication method (Pairing Code / QR).
  const startupVersionCheck = await runStartupVersionCheck()
  if (startupVersionCheck?.restarting || isGracefulShutdown) {
    return
  }

  // Periodically prune view-once cache, expired blacklists/mutes, old messages, and old processed IDs
  backgroundIntervals.push(
    setInterval(() => {
      pruneViewOnceCache()
      store.pruneExpiredAccessControls()
    }, 15 * 60 * 1000)
  )
  backgroundIntervals.push(
    setInterval(() => {
      store.pruneSessionKeys().catch(() => {})
      store.pruneProcessedMessages()
    }, 60 * 60 * 1000)
  )

  let auth = await store.getAuthState()
  if (isIncompletePairingCreds(auth.state.creds)) {
    logger.warn('Detected incomplete half-paired session credentials in SQLite. Clearing stale auth state...')
    await auth.clearAuth()
    auth = await store.getAuthState()
  }
  const { state, saveCreds, clearAuth } = auth
  await store.pruneSessionKeys().catch(() => {})

  let authMethod = null
  let phoneNumber = ''
  const configuredProfile = getConfiguredDeviceProfile()
  let selectedProfile = configuredProfile
  let autoToggleOnRetry = false

  const isAlreadyRegistered = isAuthCredsComplete(state.creds)

  if (!isAlreadyRegistered) {
    logger.info('Authentication credentials required.')
    console.log('  Select initialization protocol:\n')
    console.log('  [1] Pairing Code   ── 8-character pairing code (Auto Regular/Business)')
    console.log('  [2] QR Code        ── Visual terminal QR matrix (Web Browser)\n')

    while (!['1', '2'].includes(authMethod)) {
      authMethod = (await promptInput('❯ Select method [1/2]: ')).trim()
    }

    if (authMethod === '1') {
      console.log('\n  Format: International code without + or 0 (e.g. 628123456789)')
      while (true) {
        phoneNumber = (await promptInput('❯ Enter phone number: ')).replace(/[^0-9]/g, '')
        if (phoneNumber.startsWith('0')) {
          logger.failed('Invalid format. Do not use leading 0 (use country code like 62).')
          continue
        }
        if (phoneNumber.length < 6 || phoneNumber.length > 15) {
          logger.failed('Invalid length. Phone number must be between 6 and 15 digits.')
          continue
        }
        break
      }

      if (selectedProfile === 'auto') {
        autoToggleOnRetry = true
        logger.process('Detecting WhatsApp account type (Regular / Business)...')
        const detected = await detectAccountProfile({ phoneNumber })
        selectedProfile = detected.profile
        const typeLabel = detected.accountType === 'business'
          ? 'WhatsApp Business'
          : 'WhatsApp Regular'
        const nameHint = detected.displayName ? ` (${detected.displayName})` : ''
        logger.info(`Account Detected ➜ ${typeLabel}${nameHint} [source: ${detected.source}]`)
      }

      logger.process('Negotiating pairing code allocation...\n')
    } else if (selectedProfile === 'auto') {
      selectedProfile = 'web'
      logger.info('QR Code Mode ➜ Using Web Browser profile (Chrome Desktop)')
    }
  }

  stopUpdateWatcher = startUpdateWatcher({
    getSock: () => activeSock,
    skipInitialCheck: true,
    initialUpdateInfo: startupVersionCheck?.info || null
  })

  await connectToWhatsApp(
    state,
    saveCreds,
    clearAuth,
    authMethod,
    phoneNumber,
    selectedProfile,
    autoToggleOnRetry
  )
}

if (process.env.__MARIMO_WORKER !== '1' && process.env.MARIMO_NO_SUPERVISOR !== '1') {
  runSupervisor().catch((err) => {
    console.error('Supervisor fatal error:', err)
    process.exit(1)
  })
} else {
  startWorker().catch((err) => {
    console.error('Fatal Initialization Exception:', err)
    process.exit(1)
  })
}
