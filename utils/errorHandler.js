import logger from './logger.js'

const c = {
  reset: '\x1b[0m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  yellow: '\x1b[33m',
  gray: '\x1b[90m'
}

// ─── ERROR REPORTER (CONSOLE + WHATSAPP CHAT) ─────────────────────────────────
export async function handlePluginError(err, { m, command, usedPrefix }) {
  // 1. Log formatted error details to terminal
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

  // 2. Extract origin file and line number trace
  const originLine = err?.stack ? err.stack.split('\n')[1]?.trim() : 'Unknown Origin'

  // 3. Dispatch structured error notice directly to WhatsApp chat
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

// ─── AUTOMATED REACTION & EXECUTION LIFECYCLE ─────────────────────────────────
export async function executePlugin(plugin, m, extra) {
  // Fire pending reaction concurrently so the plugin begins immediately with 0ms wait,
  // while chaining the completion reaction after it to guarantee ⌛ always precedes ✔️/✖️.
  const pendingReact = m.react ? m.react('⌛').catch(() => {}) : Promise.resolve()

  try {
    logger.running(`Executing Command [${extra.usedPrefix}${extra.command}] from ${m.pushName || m.senderNumber}`)

    // 1. Execute plugin entrypoint immediately (zero wait on ⌛ roundtrip)
    if (typeof plugin === 'function') {
      await plugin(m, extra)
    } else if (typeof plugin?.default === 'function') {
      await plugin.default(m, extra)
    } else {
      throw new Error('Plugin entrypoint is not a valid callable function')
    }

    // 2. Resolved reaction: Success (✔️) ordered after pending ⌛
    if (m.react) {
      pendingReact.then(() => m.react('✔️')).catch(() => {})
    }

    logger.success(`Command [${extra.usedPrefix}${extra.command}] executed cleanly.`)
  } catch (err) {
    // 3. Rejected reaction: Failure (✖️) ordered after pending ⌛
    if (m.react) {
      pendingReact.then(() => m.react('✖️')).catch(() => {})
    }

    // 4. Log traceback to console and notify chat
    await handlePluginError(err, {
      m,
      command: extra.command,
      usedPrefix: extra.usedPrefix
    })
  }
}

// ─── GLOBAL UNCAUGHT PROCESS TRAP ─────────────────────────────────────────────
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