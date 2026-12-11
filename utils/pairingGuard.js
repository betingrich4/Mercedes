/**
 * @file utils/pairingGuard.js
 * Pairing stanza normalizer and auth credential completeness guards for Android linking.
 */

import { randomBytes } from 'node:crypto'
import {
  aesEncryptCTR,
  binaryNodeToString,
  bytesToCrockford,
  derivePairingCodeKey,
  DisconnectReason,
  getBinaryNodeChild,
  getCompanionPlatformId,
  jidEncode,
  S_WHATSAPP_NET
} from '@rexxhayanasi/elaina-baileys'

const DEFAULT_PAIRING_TIMEOUT_MS = 120_000
const PAIRING_RESPONSE_GRACE_MS = 10_000
const BROKEN_UPSTREAM_MARKER = 'link_code_primary_by_phone_deprecated'

function createStatusError(message, statusCode = 500, data = undefined) {
  const err = new Error(message)
  err.output = { statusCode }
  if (data !== undefined) err.data = data
  return err
}

/**
 * Returns true if credentials hold temporary mid-pairing fields that must not be persisted.
 */
export function isIncompletePairingCreds(creds) {
  return Boolean(creds?.me?.id && creds.registered === false && !creds.account)
}

/**
 * Returns true when auth credentials are safe to flush to SQLite storage.
 */
export function canPersistAuthCreds(creds) {
  return !isIncompletePairingCreds(creds)
}

/**
 * Returns true when credentials represent a completed WhatsApp session.
 */
export function isAuthCredsComplete(creds) {
  return Boolean(creds?.registered === true || (creds?.me?.id && creds?.account))
}

/**
 * Promotes legacy QR credentials that have account and me.id fields to registered status.
 */
export function migrateLegacyAuthCreds(creds) {
  if (creds?.me?.id && creds?.account && creds.registered === false) {
    creds.registered = true
    return true
  }
  return false
}

/**
 * Wraps pairing requests to normalize Android platform IDs and unwrap deprecated stanza nesting.
 */
export function bindPairingCodeGuard(sock, options = {}) {
  if (!sock || typeof sock.requestPairingCode !== 'function') {
    return { patched: false, cleanup: () => {} }
  }

  const originalRequestPairingCode = sock.requestPairingCode.bind(sock)
  const needsStanzaFix = Function.prototype.toString
    .call(sock.requestPairingCode)
    .includes(BROKEN_UPSTREAM_MARKER)

  const browser = Array.isArray(options.browser) && options.browser.length >= 2
    ? options.browser
    : ['Mac OS', 'Chrome', '14.4.1']
  const rawPlatformId = String(getCompanionPlatformId(browser) || '1')
  const needsAndroidPlatformFix = rawPlatformId === '9' || rawPlatformId === '0'

  if (!needsStanzaFix && !needsAndroidPlatformFix) {
    return { patched: false, cleanup: () => {} }
  }

  const effectivePlatformId = needsAndroidPlatformFix ? '1' : rawPlatformId
  const effectivePlatformDisplay = needsAndroidPlatformFix
    ? `Chrome (${browser[0] || 'Android'})`
    : `${browser[1]} (${browser[0]})`
  const pairingCodeTimeoutMs = Number(options.pairingCodeTimeoutMs) || DEFAULT_PAIRING_TIMEOUT_MS
  const log = options.logger || null
  const originalCancel = typeof sock.cancelPairingCode === 'function'
    ? sock.cancelPairingCode.bind(sock)
    : null

  let pendingPairing = null

  const clearPendingPairing = () => {
    if (pendingPairing?.timer) {
      clearTimeout(pendingPairing.timer)
    }
    pendingPairing = null
  }

  const abortPendingPairing = () => {
    const restore = pendingPairing?.restore
    clearPendingPairing()
    restore?.()
  }

  const onPairSuccess = () => {
    clearPendingPairing()
  }

  const onSocketClose = () => {
    abortPendingPairing()
  }

  sock.ws?.on?.('CB:iq,,pair-success', onPairSuccess)
  sock.ws?.on?.('close', onSocketClose)

  sock.cancelPairingCode = () => {
    const hadLocal = Boolean(pendingPairing)
    abortPendingPairing()
    const hadOriginal = originalCancel ? Boolean(originalCancel()) : false
    return hadLocal || hadOriginal
  }

  sock.requestPairingCode = async (phoneNumber, customPairingCode) => {
    if (pendingPairing) {
      const secondsLeft = Math.max(0, Math.ceil((pendingPairing.expiresAt - Date.now()) / 1000))
      throw createStatusError(
        'A pairing code is already pending; finish it, wait for it to expire, or cancel it first',
        409,
        { phoneNumber: pendingPairing.phoneNumber, secondsLeft }
      )
    }

    const normalizedNumber = String(phoneNumber ?? '').replace(/\D/g, '')
    if (normalizedNumber.startsWith('0') || normalizedNumber.length < 6 || normalizedNumber.length > 15) {
      throw createStatusError(
        'phoneNumber must be in international format: country code followed by national number, digits only',
        400,
        { phoneNumber }
      )
    }

    const pairingCode = customPairingCode ?? bytesToCrockford(randomBytes(5))
    if (customPairingCode && String(customPairingCode).length !== 8) {
      throw createStatusError('Custom pairing code must be exactly 8 characters', 400)
    }

    const creds = sock.authState?.creds
    if (!creds?.noiseKey?.public || !creds?.pairingEphemeralKeyPair?.public) {
      return await originalRequestPairingCode(phoneNumber, customPairingCode)
    }

    if (typeof sock.waitForSocketOpen === 'function') {
      await sock.waitForSocketOpen().catch(() => {})
    }

    const guardMs = pairingCodeTimeoutMs + PAIRING_RESPONSE_GRACE_MS
    const timer = setTimeout(() => {
      log?.warn?.(`Pairing code for +${normalizedNumber} expired without confirmation.`)
      abortPendingPairing()
    }, guardMs)
    timer.unref?.()

    const previous = {
      pairingCode: creds.pairingCode,
      me: creds.me
    }

    pendingPairing = {
      phoneNumber: normalizedNumber,
      expiresAt: Date.now() + pairingCodeTimeoutMs,
      timer,
      restore: () => {
        if (!creds.registered && !creds.account) {
          creds.pairingCode = previous.pairingCode
          creds.me = previous.me
        }
      }
    }

    // Keep temporary identity only in memory for companion_finish without writing incomplete creds to disk.
    creds.pairingCode = pairingCode
    creds.me = {
      id: jidEncode(normalizedNumber, 's.whatsapp.net'),
      name: '~'
    }

    let response
    try {
      const salt = randomBytes(32)
      const randomIv = randomBytes(16)
      const key = await derivePairingCodeKey(pairingCode, salt)
      const ciphered = aesEncryptCTR(creds.pairingEphemeralKeyPair.public, key, randomIv)
      const wrappedEphemeral = Buffer.concat([salt, randomIv, ciphered])

      response = await sock.query({
        tag: 'iq',
        attrs: {
          to: S_WHATSAPP_NET,
          type: 'set',
          id: sock.generateMessageTag(),
          xmlns: 'md'
        },
        content: [
          {
            tag: 'link_code_companion_reg',
            attrs: {
              jid: creds.me.id,
              stage: 'companion_hello',
              should_show_push_notification: 'true'
            },
            content: [
              {
                tag: 'link_code_pairing_wrapped_companion_ephemeral_pub',
                attrs: {},
                content: wrappedEphemeral
              },
              {
                tag: 'companion_server_auth_key_pub',
                attrs: {},
                content: creds.noiseKey.public
              },
              {
                tag: 'companion_platform_id',
                attrs: {},
                content: effectivePlatformId
              },
              {
                tag: 'companion_platform_display',
                attrs: {},
                content: effectivePlatformDisplay
              },
              {
                tag: 'link_code_pairing_nonce',
                attrs: {},
                content: new Uint8Array(1)
              }
            ]
          }
        ]
      })
    } catch (err) {
      abortPendingPairing()
      throw err
    }

    if (!response) {
      abortPendingPairing()
      throw createStatusError(
        'The server never answered the pairing request',
        DisconnectReason.timedOut,
        { phoneNumber: normalizedNumber }
      )
    }

    const registration = getBinaryNodeChild(response, 'link_code_companion_reg')
    const pairingRef = registration && getBinaryNodeChild(registration, 'link_code_pairing_ref')
    if (!pairingRef?.content) {
      abortPendingPairing()
      throw createStatusError(
        'The server accepted the pairing request without registering it',
        500,
        { response: binaryNodeToString(response) }
      )
    }

    return pairingCode
  }

  const cleanup = () => {
    abortPendingPairing()
    try {
      sock.ws?.off?.('CB:iq,,pair-success', onPairSuccess)
      sock.ws?.off?.('close', onSocketClose)
    } catch {}
  }

  return { patched: true, cleanup }
}
