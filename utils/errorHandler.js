/**
 * @file utils/errorHandler.js
 * Centralized plugin execution lifecycle, error reporter, and uncaught exception traps.
 */

import logger from './logger.js'

const c = {
  reset: '\x1b[0m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  yellow: '\x1b[33m',
  gray: '\x1b[90m'
}

/**
 * Logs plugin execution failures to the console and dispatches a structured chat report.
 */
export async function handlePluginError(err, { m, command, usedPrefix }) {
  console.log(`\n${c.red}┌─ [-]  PLUGIN FAULT DETECTED ────────────────────────────────${c.reset}`)
  console.log(`${c.gray}│${c.reset}  Command ➜ ${c.yellow}${usedPrefix}${command}${c.reset}`)
  console.log(`${c.gray}│${c.reset}  Caller  ➜ ${c.yellow}${m.pushName || m.senderNumber}${c.reset} (${m.sender})`)
  console.log(`${c.gray}│${c.reset}  Message ➜ ${c.red}${err?.message || err}${c.reset}`)

  if (err?.stack) {
    const stackLines = err.stack.split('\n').slice(1, 4)
    for (const line of stackLines) {
      console.log(`${c.gray}│${c.reset}  ${c.dim}${line.trim()}${c.reset}`)
    }
  }
  console.log(`${c.red}└─────────────────────────────────────────────────────────────┘${c.reset}\n`)

  const originLine = err?.stack ? err.stack.split('\n')[1]?.trim() : 'Unknown Origin'

  try {
    await m.reply(
      `*Terjadi Kesalahan Eksekusi*\n\n` +
      `- Perintah : \`${usedPrefix}${command}\`\n` +
      `- Pesan : \`${err?.message || 'Kesalahan tidak diketahui'}\`\n` +
      `- Sumber : \`${originLine}\`\n\n` +
      `Detail lengkap telah dicatat di konsol server.`
    )
  } catch {}
}

/**
 * Executes a plugin entrypoint with chained non-blocking hourglass and completion reactions.
 */
export async function executePlugin(plugin, m, extra) {
  // Dispatch completion reaction after pending reaction so hourglass never overwrites final status.
  const pendingReact = m.react ? m.react('⌛').catch(() => {}) : Promise.resolve()

  try {
    logger.running(`Executing Command [${extra.usedPrefix}${extra.command}] from ${m.pushName || m.senderNumber}`)

    if (typeof plugin === 'function') {
      await plugin(m, extra)
    } else if (typeof plugin?.default === 'function') {
      await plugin.default(m, extra)
    } else {
      throw new Error('Plugin entrypoint is not a valid callable function')
    }

    if (m.react) {
      pendingReact.then(() => m.react('✔️')).catch(() => {})
    }

    logger.success(`Command [${extra.usedPrefix}${extra.command}] executed cleanly.`)
  } catch (err) {
    if (m.react) {
      pendingReact.then(() => m.react('✖️')).catch(() => {})
    }

    await handlePluginError(err, {
      m,
      command: extra.command,
      usedPrefix: extra.usedPrefix
    })
  }
}

/**
 * Registers global process-level traps for uncaught exceptions and unhandled rejections.
 */
export function initGlobalErrorTrap() {
  process.on('uncaughtException', (err) => {
    logger.error('Global Uncaught Exception Trapped', err)
  })

  process.on('unhandledRejection', (reason) => {
    logger.error('Global Unhandled Promise Rejection', reason)
  })
}

export default {
  handlePluginError,
  executePlugin,
  initGlobalErrorTrap
}