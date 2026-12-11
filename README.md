<div align="center">

```
┌─────────────────────────────────────────────────────────────┐
│  Marimo ── v2.0.6                                           │
│  WhatsApp Multi-Device Autonomous Engine                    │
│  Built on Elaina-Baileys Modernized Socket Architecture     │
└─────────────────────────────────────────────────────────────┘
```

<p align="center">
<img src="https://img.shields.io/badge/Node.js-%3E%3D20-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js Version" />
<img src="https://img.shields.io/badge/Module-ESM-F7DF1E?style=flat-square&logo=javascript&logoColor=black" alt="ESM" />
<img src="https://img.shields.io/badge/Engine-Elaina--Baileys-7F5AF0?style=flat-square&logo=whatsapp&logoColor=white" alt="Elaina Baileys" />
<img src="https://img.shields.io/badge/Database-SQLite_(WAL)-003B57?style=flat-square&logo=sqlite&logoColor=white" alt="SQLite" />
<img src="https://img.shields.io/badge/License-MIT-blue?style=flat-square" alt="MIT License" />
</p>

</div>

## Overview

Marimo is a lightweight, high-performance WhatsApp Multi-Device bot built on top of [`elaina-baileys`](https://github.com/rexxzyid/elaina-baileys). Designed for speed, reliability, and clean Indonesian UX, it features non-blocking parallel command execution, automatic hot reload, hardened SQLite WAL session persistence, native HD media & auto-MP3 downloaders, adaptive zero-freeze animated/audio stickers, and deep View-Once/protocol inspection.

## Key Features

| Feature | Technical Description |
|---|---|
| Dual Connection Gateway | Supports 8-character pairing codes (auto-detecting WhatsApp Regular `android` vs Business `smb_android` companion profiles via dual-path `Node.js >= 20.6` `SMB_ANDROID` hook compatible with both modern `src/protocol/validate-connection.js` and legacy `src/Utils/validate-connection.js`, strict profile isolation keeping `webInfo` off `android`, `utils/pairingGuard.js` stanza guard, and incomplete-pairing SQLite rollback) and direct Web Browser (`Chrome Desktop`) terminal QR codes. |
| Recode-Safe Version Checker & Auto-Updater (`!update`) | Checks GitHub releases on startup and periodically, detects locally recoded files via Git blob SHA-1 (Git & non-Git ZIP installs), supports `safe`, `merge` (3-way), and `core` strategies, smart-merges `config.json` & `package.json`, locks custom paths via `ignoreFiles`/`.updateignore`, validates syntax with `node --check`, and creates automatic rollback snapshots (`.marimo-backups/`). |
| Automatic Hot Reload | Built-in foreground supervisor + recursive watcher (`utils/hotreload.js`) reloads `plugins/**`, `handler.js`, and `config.json` live with zero disconnect, and gracefully restarts on core `index.js` / `utils/**` edits after `node --check`. |
| Zero-Queue Parallel Engine | Non-blocking concurrent `messages.upsert` dispatch, O(1) command index, RAM-cached config, non-blocking chained reactions (`⌛ → ✔️ / ✖️`), `fireInitQueries: false` reconnect burst elimination, and bounded LRU RAM fast-path caches (`groupMetadata` 300 / `messages` 2000) with real-time `groups.update` & `group-participants.update` invalidation. |
| 24/7 Anti-Logout & Hardened SQLite WAL Store | Persists session keys without pruning live pre-keys via tuned `better-sqlite3` WAL mode, serialized `creds.update` writes, Anti-False-Logout transient `401` verification gate, `440` replacement cooldown, `30s` stability backoff reset, 60s Zombie/Half-Open WebSocket frame watchdog, `rate-overlimit` pairing stop-guard, hourly passive WAL checkpoints + 7-day CRM pruning, multi-batch `offline_batch` draining (`utils/offlineSync.js`), and top-level `<status>` ACKing. |
| Integrated User, Chat & Blacklist Management | Unified PN↔LID identity engine (`utils/accessManager.js`) powering `!user`/`!listuser`/`!unreg`, `!chat`/`!listchat`, and upgraded `!blacklist`/`!unblacklist`/`!listblacklist` with `defaultGroupBlacklist: true` (groups blocked by default until whitelisted via `!unblacklist` or `!chat allow`), chat mute, per-chat registration bypass, WhatsApp `@username` tracking, `#index` targeting, and compound durations (`1d12h`, `2w`). |
| Forensic Call Debugger (`!calldebug`) | Non-root Linked Device `CB:call` interceptor (`utils/calldebug.js`) that captures call signaling, decodes binary `<te>`/`<te2>` IPv4/IPv6 endpoints, classifies Meta/TURN relays vs peer IPs with geolocation, persists history in SQLite, and dispatches a single consolidated post-call report to self-chat (default `off`, toggle via `!calldebug on/off`). |
| Native HD Media & Auto-MP3 Downloaders | TikTok (`!tt`) and zero-CAPTCHA Instagram (`!ig`) downloaders automatically deliver HD videos/photos (`{ hd: true }`) along with `MP3` audio (when available), plus optional `mp3`/`mp4` modes. |
| Adaptive Zero-Freeze Sticker & Audio Sticker Engine | Fast 6-frame complexity & CRT-scanline/VHS-noise probe encodes full-canvas animated WebP strictly within WhatsApp Mobile limits (`≤ 840 KB`, `≤ 260 frames`, 0 seams) paired with 64k Opus + 32-bar waveform for `!sa`. |
| Deep View-Once Extractor (`!rvo`) | Powered by Android / SMB Android companion delivery, `ExtracViewOnceMessageTYPE`, `spoilerMessage` unwrapping, PDO resend fallback, and `BufferJSON` SQLite write-through persistence across all 7 View-Once types (text, image, video, audio, video note, document, sticker). |
| Channel Push (`!pushch`) | Publishes text, HD media, documents, PTT voice notes, and static/animated/Lottie/audio stickers directly to admin-managed WhatsApp Channels. |
| Zero-Delay CDN Media Relay | Caches pre-uploaded CDN tokens in RAM (`prepareWAMessageMedia` + `relayMessage`) for instant `!menu` and `!stats` delivery. |
| Live Photo / Motion Photo (`!fotolive`) | Converts short videos into native WhatsApp Motion Photos (ImgVid) encoded at H.264 `crf 17` 30fps + `192k` AAC. |
| BMKG Realtime Earthquake Alerts (`!gempa`) | Fetches official BMKG TEWS seismic data with HD Shakemap infographics and supports per-chat automatic real-time notifications (`on`/`off`/`status`). |
| Local Canvas Sticker Suite | Renders `!brat`, `!brat2` (animated with Apple emojis), `!bratg`, and `!fakexnxx` locally via `@napi-rs/canvas` and `sharp` without external API dependencies. |
| Consistent Indonesian UX & Strict Validation | All managed plugins and system notices use neutral, concise Indonesian with `*Bold*`, `` `backtick` ``, bullet `- `, zero waiting messages, strict input validation, and centralized error reporting (`utils/errorHandler.js`). |
| CRM Forensic Debugger Suite | Owner toolset (`!crm`, `!crm2`, `!insp`, `!proto`, `!adn`, `!fn`, `!relay`, `!lastchat`) for inspecting Protobuf schemas, decrypted secret envelopes, XML stanzas, and SQLite message history. |

## Directory Structure

```text
marimo/
├── index.js                   # Main entrypoint, hot-reload supervisor & WhatsApp socket core
├── handler.js                 # O(1) command dispatcher, dedup, registration & permission guards
├── config.json                # Bot metadata, owner numbers, prefix mode & permission messages
├── package.json               # ESM package metadata, dependencies & npm start script
├── CHANGELOG.md               # Full chronological release changelog
├── database/
│   ├── session/               # SQLite session storage (session.db, WAL mode)
│   └── crmdb.db               # SQLite message & XML stanza audit store
├── media/
│   ├── emoji-apple.json       # Apple emoji dataset for local Brat2 rendering
│   ├── impact.ttf             # Impact typography asset
│   ├── menu_gif.mp4           # Menu video asset (pre-uploaded CDN cache)
│   └── menu_voice.ogg         # Menu voice note asset (48kHz Mono Opus)
├── utils/
│   ├── accessManager.js       # Unified PN↔LID identity, duration/target validator & incoming access gate
│   ├── calldebug.js           # Raw CB:call forensic interceptor, binary IP decoder & single post-call reporter
│   ├── offlineSync.js         # Multi-batch offline_batch drainer & top-level <status> ACK resilience guard
│   ├── companionPlatform.js   # Auto Regular/Business detector, Android/SMB Android ESM hook & profile resolver
│   ├── pairingGuard.js        # Pairing code stanza guard & incomplete-pairing auth integrity helpers
│   ├── updater.js             # Recode-safe version checker, 3-way updater, smart config/pkg merger & rollback engine
│   ├── hotreload.js           # Automatic file watcher (instant reload + safe core restart + updater suspend hook)
│   ├── logger.js              # Structured terminal logger & event inspector
│   ├── errorHandler.js        # Centralized fault trap & non-blocking ⌛ → ✔️ / ✖️ lifecycle
│   ├── store.js               # Tuned SQLite WAL store (auth, contacts/usernames, groups, chats, users, bans, call_logs)
│   ├── crmstore.js            # SQLite protobuf store, batched upserts & secret decryption
│   ├── sticker.js             # Adaptive complexity-probed zero-freeze WebP/EXIF engine
│   └── myfunction.js          # Core helpers: RAM config cache, local 7-type View-Once extractor, media probes
└── plugins/
    ├── downloader/            # TikTok (!tt) & Instagram (!ig) HD + MP3 downloaders
    ├── fun/                   # Brat, Brat2 (animated), BratG, FakeXNXX
    ├── general/               # Menu & System Stats / Ping
    ├── owner/                 # Base Updater (!update), User & Chat Management (!user, !chat), Blacklist suite, Call Debug, Push Channel, Session Edit Stress-Test (!spamedit), CRM Suite
    ├── tools/                 # Gempa (BMKG), LivePhoto, RVO, Sticker, Sticker Audio, CRM Relay
    └── user/                  # Private-chat Member Registration (!register)
```

> Any `.js` module dropped inside a subfolder of `./plugins/` is automatically discovered, syntax-checked, and hot-mounted without restarting the bot.

## Prerequisites

- **Node.js**: v20.6.0 or newer (Node.js 22–24 recommended)
- **FFmpeg**: bundled automatically via `ffmpeg-static` and registered into `PATH` at startup
- **Git**

## Installation

**1. Clone the repository**

```bash
git clone https://github.com/habNoir/marimo.git
cd marimo
```

**2. Install dependencies**

```bash
npm install
```

Core dependencies:

| Package | Purpose |
|---|---|
| [`elaina-baileys`](https://github.com/rexxzyid/elaina-baileys) | Modernized WhatsApp Multi-Device socket engine (HD media, Audio Sticker, View-Once extractor) |
| `better-sqlite3` | High-performance native SQLite driver for ACID WAL persistence |
| `@napi-rs/canvas` | Rust-backed native Canvas renderer for local sticker generation |
| `sharp` | High-speed image resizing and WebP conversion (`libvips`) |
| `node-webpmux` | WebP container & EXIF metadata support |
| `ffmpeg-static` | Bundled FFmpeg binary for WebP, Opus, MP3, H.264, and metadata probing |
| `fluent-ffmpeg` | FFmpeg command helper |
| `axios` | HTTP client utility |
| `qrcode-terminal` | Terminal QR code renderer for device linking |
| `pino` | Low-overhead logger for Baileys core |

**3. Configure the bot**

Edit `config.json` to match your setup:

```json
{
  "botName": "Marimo",
  "ownerName": "habNoir",
  "botVersion": "2.0.6",
  "deviceProfile": "auto",
  "ownerNumbers": [
    "628138174768"
  ],
  "stickerData": {
    "packname": "Marimo",
    "author": "habNoir"
  },
  "channelID": "120363429995207955@newsletter",
  "callDebug": false,
  "defaultGroupBlacklist": true,
  "autoUpdate": {
    "enabled": true,
    "autoApply": false,
    "mode": "safe",
    "repo": "habNoir/marimo",
    "branch": "main",
    "checkIntervalHours": 6,
    "notifyOwner": true,
    "ignoreFiles": [
      "config.json"
    ]
  },
  "prefix": {
    "multi": false,
    "single": "!",
    "list": ["!", ".", "/", "#", "?"]
  },
  "messages": {
    "permission": {
      "owner": "*Akses Ditolak*\n\nPerintah ini hanya dapat digunakan oleh pemilik bot.",
      "group": "*Konteks Tidak Sesuai*\n\nPerintah ini hanya dapat digunakan di dalam grup.",
      "private": "*Konteks Tidak Sesuai*\n\nPerintah ini hanya dapat digunakan di chat pribadi.",
      "admin": "*Izin Diperlukan*\n\nPerintah ini hanya dapat digunakan oleh admin grup.",
      "botAdmin": "*Izin Bot Diperlukan*\n\nJadikan bot sebagai admin grup terlebih dahulu untuk menjalankan perintah ini.",
      "registered": "*Sudah Terdaftar*\n\nAkun kamu sudah terdaftar di sistem dan dapat menggunakan seluruh perintah bot."
    }
  }
}
```

| Field | Description |
|---|---|
| `botName` | Display name shown in menus, stickers, and logs |
| `ownerName` | Owner display name |
| `botVersion` | Version shown in `!menu` and `!stats` |
| `ownerNumbers` | Array of phone numbers granted owner privileges |
| `stickerData` | Default sticker pack name and publisher attribution |
| `channelID` | WhatsApp Channel JID used for newsletter attribution headers |
| `callDebug` | `true` enables post-call forensic reports to self-chat (default `false`, toggle via `!calldebug on/off`) |
| `defaultGroupBlacklist` | `true` blocks all groups by default for non-owners until whitelisted via `!unblacklist` or `!chat allow` (default `true`, toggle via `!chat defaultbl on/off`) |
| `autoUpdate` | Base version checker & recode-safe updater settings (`enabled`, `autoApply`, `mode`: `safe`/`merge`/`core`, `repo`, `branch`, `checkIntervalHours`, `notifyOwner`, `ignoreFiles`) |
| `prefix.multi` | `true` enables all prefixes in `prefix.list`; `false` uses only `prefix.single` |
| `messages.permission` | Standardized permission & registration notices |

## Running the Bot

Start Marimo using npm or Node directly:

```bash
npm start
```

Or:

```bash
node index.js
```

On the first run without an active session, choose an authentication method:

1. **Pairing Code** — enter your phone number in international format without a leading `+` or `0` (e.g. `628123456789`)
2. **QR Code** — scan the terminal QR matrix from **WhatsApp → Linked Devices → Link a Device**

While running, saving any file under `plugins/`, `handler.js`, `config.json`, `utils/`, or `index.js` is automatically validated and hot-reloaded without manual restarts.

## Available Commands

| Command | Category | Description | Access |
|---|---|---|---|
| `menu` / `help` | general | Menu utama atau daftar perintah per kategori (`!menu <kategori>`) | All Users |
| `stats` / `botstats` / `status` / `ping` | general | Profil bot, latensi, RAM, CPU, dan ukuran database SQLite | All Users |
| `tt` / `tiktok` / `ttdl` | downloader | Unduh video/slideshow TikTok HD + audio `MP3` otomatis (opsi `mp3`/`mp4`) | Registered |
| `ig` / `igdl` / `instagram` / `igstory` | downloader | Unduh post/reel/carousel Instagram HD + audio `MP3` video (opsi `mp3`/`mp4`) | Registered |
| `sticker` / `s` | tools | Ubah gambar atau video pendek (maks. `10 detik`) menjadi stiker WebP | Registered |
| `stickeraudio` / `staudio` / `saudio` / `sa` | tools | Buat stiker audio WhatsApp tajam bebas freeze (1 langkah, 2 langkah, atau URL audio) | Registered |
| `readvo` / `rvo` / `viewonce` | tools | Buka kembali pesan sekali lihat (teks, foto, video, suara, dokumen, stiker) | Registered |
| `fotolive` / `livephoto` / `livepic` | tools | Konversi video (maks. `30 detik`) menjadi WhatsApp Live Photo HD | Registered |
| `gempa` / `bmkg` / `infogempa` | tools | Info gempa terkini BMKG HD & kontrol notifikasi otomatis (`on`/`off`/`status`) | Registered |
| `createrelay` / `relaymsg` | tools | Generator pesan relay interaktif (list, buttons, card, location, contact, newsletter, order) | Registered |
| `brat` / `bratg` | fun | Stiker teks bergaya Brat (putih & pink) lokal berbasis Canvas | Registered |
| `brat2` / `abrat` / `animbrat` | fun | Stiker teks Brat animasi lokal lengkap dengan emoji Apple | Registered |
| `fakexnxx` | fun | Generator stiker kartu komentar (`nama\|komentar\|suka\|tidak_suka`) | Registered |
| `register` / `reg` | user | Registrasi akun pengguna (`!register nama.umur`) | Private Chat |
| `pushch` / `sendch` / `chpush` | owner | Publikasikan pesan/media/stiker audio langsung ke Saluran WhatsApp | Owner Only |
| `blacklist` / `ban` / `blockchat` | owner | Blokir pengguna (lintas PN/LID/`@username`) atau grup sementara (`1d12h`, `2w`) atau permanen | Owner Only |
| `unblacklist` / `unban` / `unblockchat` | owner | Buka blokir pengguna/grup (`#nomor`, nomor, JID, `expired`, `all`) sekaligus izinkan grup di mode default blacklist | Owner Only |
| `listblacklist` / `listban` | owner | Daftar blacklist lengkap dengan filter (`user`/`grup`/`permanen`/`sementara`), pencarian (`cari`), dan pagination | Owner Only |
| `user` / `usermanage` / `listuser` / `unreg` | owner | Manajemen pengguna terpadu (`list`, `cari`, `info`, `add`/`edit`, `unreg`, `resetwarn`, `blacklist`/`unblacklist`) | Owner Only |
| `chat` / `chatmanage` / `listchat` | owner | Manajemen chat & grup terpadu (`list`, `cari`, `info`, `allow`, `defaultbl`, `mute`/`unmute`, `bypass`, `blacklist`, `sync`) | Owner Only |
| `calldebug` / `cdebug` / `callinfo` / `lastcall` | owner | Kontrol Call Debug (`on`/`off`/`status`), riwayat panggilan (`last`), detail, dan stanza XML mentah (`raw`) | Owner Only |
| `spamedit` / `testedit` | owner | Uji kestabilan sesi melalui rangkaian edit pesan target bertahap (`<jumlah> [jeda_ms]`, `status`, `stop`) | Owner Only |
| `update` / `cekversi` / `version` / `autoupdate` | owner | Cek versi base, terapkan pembaruan aman anti-timpa recode (`safe`/`merge`/`core`), kelola `ignoreFiles`, backup & `rollback` | Owner Only |
| `crm` / `crm2` / `insp` / `adn` / `relay` / `lastchat` / `fn` / `proto` | owner | CRM Debug Suite untuk inspeksi Protobuf, stanza XML, dan riwayat SQLite | Owner Only |

## Plugin Specification

Plugins are ES modules placed inside `./plugins/<category>/<filename>.js` following the 4-phase contract (**Guard → Validate → Work → Deliver**) — no local `try/catch`, no waiting text messages, and consistent Indonesian `*Bold*` + `` `backtick` `` formatting:

```javascript
/**
 * @file plugins/general/contoh.js
 * Brief technical description of the plugin functionality.
 */

const handler = async (m, { conn, text, usedPrefix, command }) => {
  const cleanText = (text || '').trim()

  // 1. Guard: display usage guide when input is empty.
  if (!cleanText) {
    return await m.reply(
      `*Contoh Fitur*\n\n` +
      `Deskripsi singkat fungsi perintah ini.\n\n` +
      `*Format:*\n` +
      `\`${usedPrefix}${command} <teks>\`\n\n` +
      `*Contoh:*\n` +
      `\`${usedPrefix}${command} halo dunia\``
    )
  }

  // 2. Validate: enforce specific bounds without generic errors.
  if (cleanText.length > 100) {
    return await m.reply(
      `*Teks Terlalu Panjang*\n\n` +
      `Panjang teks maksimal \`100\` karakter.\n` +
      `- Input kamu : \`${cleanText.length}\` karakter`
    )
  }

  // 3. Work & 4. Deliver: let unexpected errors propagate to utils/errorHandler.js.
  return await m.reply(`*Hasil*\n\n- Input : \`${cleanText}\``)
}

handler.help = ['contoh <teks>']
handler.tags = ['general']
handler.command = ['contoh']

// Optional permission guards (ditangani handler.js):
// handler.owner = true
// handler.group = true
// handler.private = true
// handler.admin = true
// handler.botAdmin = true

export default handler
```

## Terminal Logging Standard

| Symbol | Meaning | Description |
|---|---|---|
| `[+]` | Success | Successful operations, hot reloads, and connections |
| `[-]` | Failed | Errors and caught execution exceptions |
| `[!]` | Warning | Warnings, reconnect drops, or permission rejections |
| `[*]` | Info | General operational notices |
| `[~]` | Process | Background tasks, core restarts, and cryptographic handshakes |
| `[>]` | Running | Command dispatch and execution states |

## Acknowledgements

- **Allah SWT**, for making the development of this project possible
- **My parents**, for their endless support and prayers
- **Elen**, for her constant love, support, and encouragement
- **AI**, for assisting with development and documentation
- **[elaina-baileys](https://github.com/rexxzyid/elaina-baileys)**, the library this project is built on
- **My friends**, for their support, ideas, and encouragement
- **Everyone else** who contributed, directly or indirectly, to this project

## License

This project is licensed under the **[MIT License](LICENSE)**.

<div align="center">

─────────────────────────────────────────────────────────────

*Developed by habNoir — built for speed and reliability.*

─────────────────────────────────────────────────────────────

</div>
