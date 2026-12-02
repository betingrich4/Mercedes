import logger from './logger.js'

const OFFLINE_BATCH_SIZE = 100
const BATCH_PACING_MS = 25
const WATCHDOG_INTERVAL_MS = 4000
const IDLE_STALL_THRESHOLD_MS = 4000
const MAX_BATCHES_PER_CONNECT = 500

function getChildNode(node, tag) {
  if (!Array.isArray(node?.content)) return null
  return node.content.find((c) => c && typeof c === 'object' && c.tag === tag) || null
}

/**
 * Fixes two upstream Baileys / elaina-baileys protocol bugs without patching node_modules:
 *
 * 1. Offline catch-up >100 stanza stall (WhiskeySockets/Baileys #2954 / #2926):
 *    Baileys sends only a single `<ib><offline_batch count="100"/></ib>` on `offline_preview`.
 *    When more than 100 offline stanzas are queued on WhatsApp's server, the server stops after
 *    batch #1 and holds BOTH the remaining backlog AND all new real-time messages indefinitely.
 *    This guard keeps requesting batches of 100 (plus an idle-stall watchdog) until `<ib><offline>` arrives.
 *
 * 2. Missing `<status>` stanza ACK (WhiskeySockets/Baileys #2858 / #2866):
 *    WhatsApp delivers some accounts' status updates as top-level `<status>` stanzas instead of
 *    `<message from="status@broadcast">`. Un-acked `<status>` stanzas cause `Stream Errored (ack)`
 *    (500 badSession) disconnects every ~50 minutes and infinite offline redelivery loops.
 */
export function bindOfflineSyncGuard(sock, options = {}) {
  if (!sock?.ws || typeof sock.sendNode !== 'function') {
    return { cleanup: () => {}, getStats: () => ({}) }
  }

  const quiet = Boolean(options.quiet)
  const ws = sock.ws

  let closed = false
  let previewReceived = false
  let offlineDone = false
  let previewTotal = 0
  let inBatchCount = 0
  let totalOfflineReceived = 0
  let batchesRequested = 0
  let statusAcked = 0
  let inFlight = false
  let startedAt = 0
  let lastOfflineFrameAt = 0
  let maxBatchWarned = false
  let watchdogTimer = null
  let batchDelayTimer = null

  const clearTimers = () => {
    if (watchdogTimer) {
      clearInterval(watchdogTimer)
      watchdogTimer = null
    }
    if (batchDelayTimer) {
      clearTimeout(batchDelayTimer)
      batchDelayTimer = null
    }
  }

  const cleanup = () => {
    if (closed) return
    closed = true
    clearTimers()
    try {
      ws.off('frame', onFrame)
      ws.off('CB:ib,,offline_preview', onOfflinePreview)
      ws.off('CB:ib,,offline', onOfflineComplete)
      ws.off('CB:status', onStatusStanza)
      ws.off('close', cleanup)
    } catch {}
  }

  const requestNextBatch = async (reason) => {
    if (closed || offlineDone || inFlight || !ws.isOpen) return

    if (batchesRequested >= MAX_BATCHES_PER_CONNECT) {
      if (!maxBatchWarned) {
        maxBatchWarned = true
        if (!quiet) {
          logger.warn(
            `Offline sync reached safety limit (${MAX_BATCHES_PER_CONNECT} batches, ${totalOfflineReceived} stanzas).`
          )
        }
      }
      clearTimers()
      return
    }

    inFlight = true
    inBatchCount = 0
    batchesRequested += 1
    lastOfflineFrameAt = Date.now()

    try {
      await sock.sendNode({
        tag: 'ib',
        attrs: {},
        content: [{ tag: 'offline_batch', attrs: { count: String(OFFLINE_BATCH_SIZE) } }]
      })

      if (!quiet && previewTotal > 500 && totalOfflineReceived > 0 && batchesRequested % 10 === 0) {
        logger.process(
          `Offline sync progress: ~${totalOfflineReceived}/${previewTotal} stanzas (batch #${batchesRequested})...`
        )
      }
    } catch (err) {
      if (!closed && !offlineDone && !quiet) {
        logger.warn(`Offline batch request failed (${reason}): ${err?.message || err}`)
      }
    } finally {
      inFlight = false
    }
  }

  const onFrame = (frame) => {
    if (closed || offlineDone || !previewReceived) return
    if (!frame || frame instanceof Uint8Array) return
    if (frame.attrs?.offline === undefined) return

    lastOfflineFrameAt = Date.now()
    inBatchCount += 1
    totalOfflineReceived += 1

    if (inBatchCount >= OFFLINE_BATCH_SIZE && !batchDelayTimer && !inFlight) {
      inBatchCount = 0
      batchDelayTimer = setTimeout(() => {
        batchDelayTimer = null
        void requestNextBatch('batch_threshold')
      }, BATCH_PACING_MS)
      batchDelayTimer.unref?.()
    }
  }

  const onOfflinePreview = (node) => {
    if (closed) return

    const child = getChildNode(node, 'offline_preview')
    const attrs = child?.attrs || {}
    previewTotal = Number(attrs.count || 0)
    const msgCount = Number(attrs.message || 0)
    const rcptCount = Number(attrs.receipt || 0)
    const notifCount = Number(attrs.notification || 0)
    const statusCount = Number(attrs.status || 0)

    previewReceived = true
    offlineDone = false
    inBatchCount = 0
    totalOfflineReceived = 0
    // Baileys' own CB:ib,,offline_preview handler sends batch #1 automatically.
    batchesRequested = 1
    maxBatchWarned = false
    startedAt = Date.now()
    lastOfflineFrameAt = startedAt

    if (!quiet && previewTotal > OFFLINE_BATCH_SIZE) {
      const parts = []
      if (msgCount) parts.push(`${msgCount} msg`)
      if (rcptCount) parts.push(`${rcptCount} receipt`)
      if (notifCount) parts.push(`${notifCount} notif`)
      if (statusCount) parts.push(`${statusCount} status`)
      const breakdown = parts.length ? ` (${parts.join(', ')})` : ''
      logger.process(`Draining ${previewTotal} queued offline stanzas${breakdown}...`)
    }

    clearTimers()
    watchdogTimer = setInterval(() => {
      if (closed || offlineDone || !ws.isOpen) {
        clearTimers()
        return
      }
      if (Date.now() - lastOfflineFrameAt >= IDLE_STALL_THRESHOLD_MS) {
        void requestNextBatch('stall_watchdog')
      }
    }, WATCHDOG_INTERVAL_MS)
    watchdogTimer.unref?.()
  }

  const onOfflineComplete = (node) => {
    if (closed) return
    offlineDone = true
    clearTimers()

    const child = getChildNode(node, 'offline')
    const serverOfflineCount = Number(child?.attrs?.count || 0)
    const drained = serverOfflineCount || totalOfflineReceived

    if (!quiet && (previewTotal > OFFLINE_BATCH_SIZE || batchesRequested > 1)) {
      const elapsedSec = startedAt ? ((Date.now() - startedAt) / 1000).toFixed(1) : '0.0'
      const statusSuffix = statusAcked > 0 ? `, ${statusAcked} status ACKed` : ''
      logger.success(
        `Offline sync complete (${drained} stanzas in ${elapsedSec}s, ${batchesRequested} batches${statusSuffix}). Live messaging active.`
      )
    }
  }

  const onStatusStanza = (node) => {
    if (closed || !ws.isOpen) return
    const attrs = node?.attrs
    if (!attrs?.id || !attrs?.from) return

    const ackAttrs = {
      id: attrs.id,
      to: attrs.from,
      class: 'status'
    }
    if (attrs.participant) ackAttrs.participant = attrs.participant
    if (attrs.recipient) ackAttrs.recipient = attrs.recipient
    if (attrs.type) ackAttrs.type = attrs.type

    statusAcked += 1
    void sock.sendNode({ tag: 'ack', attrs: ackAttrs }).catch(() => {})
  }

  ws.on('frame', onFrame)
  ws.on('CB:ib,,offline_preview', onOfflinePreview)
  ws.on('CB:ib,,offline', onOfflineComplete)
  ws.on('CB:status', onStatusStanza)
  ws.once('close', cleanup)

  if (typeof sock.registerSocketEndHandler === 'function') {
    sock.registerSocketEndHandler(cleanup)
  }

  return {
    cleanup,
    getStats: () => ({
      previewReceived,
      offlineDone,
      previewTotal,
      totalOfflineReceived,
      batchesRequested,
      statusAcked
    })
  }
}

export default { bindOfflineSyncGuard }
