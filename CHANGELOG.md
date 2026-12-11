# Marimo Changelog Archive
This document maintains the complete, chronological technical changelog history of **Marimo** (habNoir), built on top of `@rexxhayanasi/elaina-baileys`.

---

## 🚀 Marimo v1.0
Hey everyone,
Finally shipped it — **Marimo**, a WhatsApp Multi-Device bot built from scratch on top of **elaina-baileys** as the socket engine. Main focus was speed and connection stability.

**A few technical bits worth knowing in v1.0:**
- Login via Pairing Code (8-char) or QR Code, pick whichever on first run
- Menu media (video/voice note) gets cached in RAM and uploaded to the CDN only once, so responses feel instant, no re-upload on every call
- View-once detector that unwraps up to 10 layers of nested containers (`ephemeralMessage`, `viewOnceMessageV2`, etc.), so detection is more reliable
- Signal key store wrapped with in-memory caching, cutting down disk I/O during E2EE decryption
- Auto-reconnect on unexpected disconnects, plus automatic session cleanup on logout
- Modular plugin system — commands are auto-loaded from subfolders under `./plugins/<category>/`, just drop a new `.js` file and it gets picked up
- Prefix mode (single or multi-array) configurable straight from `config.json`, no code changes needed
- Built-in permission guards for commands (owner, group, admin, botAdmin, etc.)

Everything's open source, feel free to dig through it, learn from it, or build on top of it.
🔗 Repo: https://github.com/habNoir/marimo/

Found a bug or have a feature idea? Open an issue on the repo. Big thanks to everyone who supported the development process 🙏

> habNoir

---

## ✧ Marimo ── v1.5 ✧
› Comprehensive Technical Changelog / v1.0 to v1.5 Migration Audit

This changelog documents the complete architectural transformation of Marimo from the initial v1.0 baseline (https://github.com/habNoir/marimo) to version 1.5. Key focuses include replacing file-based state with an ACID-compliant SQLite relational store, eliminating media dispatch latency via pre-uploaded CDN relays, deep protocol envelope unwrapping, and expanding the plugin ecosystem.

✧ Detailed Technical Breakdown ✧

[+] 1. Database & State Layer Migration (better-sqlite3 WAL Mode)
    › Replaced useMultiFileAuthState with useSqliteAuthState backed by better-sqlite3 v13.
    › Relocated database storage to ./database/session/session.db with WAL (Write-Ahead Logging) pragma enabled, eliminating thousands of loose JSON pre-key files and resolving Windows NTFS I/O file-locking bottlenecks.
    › Implemented a unified relational SQLite store in ./utils/store.js featuring compiled Prepared Statements and atomic Transactions:
      - contacts: Ingress storage for JIDs, contact names, push names, and phone numbers with ON CONFLICT upsert rules.
      - lid_mappings: Bidirectional index mapping between modern WhatsApp @lid identifiers and phone-number @s.whatsapp.net addresses.
      - messages: Ingress and egress message persistence integrated directly into sock.getMessage, enabling automated E2EE decryption retry handling to rescue messages previously stalled in "Waiting for this message" state.
      - groups: Persistent group metadata caching integrated into cachedGroupMetadata to minimize redundant server IQ queries.

[+] 2. Authentication & Startup Lifecycle Stabilization (hab.js)
    › Patched the Cold-Restart Authentication Loop:
      - Root Cause: WhatsApp Web Companion protocol identifies active logins via creds.me without consistently flipping the legacy mobile SMS flag creds.registered to true.
      - Fix: Refactored startup gate in hab.js to evaluate Boolean(state.creds.me?.id || state.creds.registered), preventing redundant QR/pairing code CLI prompts when credentials already exist in the database.
      - State Synchronization: Automatically enforces state.creds.registered = true upon creds.update whenever state.creds.me.id is populated.
    › Startup Queue Tuning: Configured syncFullHistory: false, shouldSyncHistoryMessage: () => false, fireInitQueries: false, and maxRetryQueueSize: 32 to discard legacy message backlogs and achieve instantaneous socket readiness.
    › Silent Session Suppressor: Retained global console interceptor to block hardcoded libsignal raw SessionEntry byte buffer dumps from cluttering the terminal.

[+] 3. Zero-Upload-Latency Media Engine (.menu & myfunction.js)
    › Pre-Uploaded CDN Caching:
      - Addressed the 3-6 second upload latency caused by re-encrypting and uploading 2MB MP4 files to WhatsApp servers on every command execution.
      - Video and audio buffers are uploaded exactly once to WhatsApp CDN servers via prepareWAMessageMedia and cached in memory (RAM).
      - Subsequent .menu calls dispatch the cached CDN media tokens directly via relayMessage, dropping delivery latency globally to sub-100ms across all chats.
    › Fixed FFmpeg Video Bloat: Replaced H.264 baseline transcoding with stream copying (-c:v copy -an), preserving original 2MB file size and preventing 10MB inflation.
    › PTT Voice Note Playback Fix:
      - Enforced strict WhatsApp Voice Note encoding: 48kHz Mono Libopus (-ar 48000 -ac 1 -b:a 48k).
      - Stripped container tags and album art via -map_metadata -1 and synced timestamps with -avoid_negative_ts make_zero, resolving 0:00 duration freezes on mobile clients.
      - Implemented getAudioDuration to extract exact millisecond durations from FFmpeg stderr streams without requiring external ffprobe binaries.
      - Audio PTT is dispatched standalone without quoting the caller's message.
    › Layout & Attribution: Structured .menu output using the box(title, rows) visual format and attached verified channel attribution headers (forwardedNewsletterMessageInfo).

[+] 4. Deep Protocol Unwrapping & View Once Detection (myfunction.js)
    › Multi-Tiered View Once Detection (detectViewOnce):
      - Evaluates key.isViewOnce flags set directly during Baileys stanza decryption.
      - Inspects nested protobuf wrappers (viewOnceMessage, viewOnceMessageV2, viewOnceMessageV2Extension).
      - Performs deep JSON token inspection to prevent single-view media from being bypassed.
    › Recursive Payload Extraction (getMessageContent):
      - Recursively unrolls up to 10 layers of nested containers (ephemeralMessage, viewOnceMessageV2, documentWithCaptionMessage, associatedChildMessage) so the inner media node remains intact.
    › Logger Safeguard: Updated ./utils/logger.js to append the [VIEW ONCE / 1X] tag and eliminated early returns that previously discarded View Once packets with empty caption text.

[+] 5. Ingress & Channel Routing Unblocked
    › Removed the @newsletter ignore filter across hab.js (shouldIgnoreJid), handler.js, and ./utils/logger.js.
    › Added m.isNewsletter flag in smsg to distinguish broadcast channels from private chats and groups.
    › Channel posts, newsletter reactions, and admin metadata updates are now actively captured and displayed in the terminal event log.

[+] 6. Core Function Refactoring & Utilities (./utils/myfunction.js)
    › Relocated myfunction.js from project root to ./utils/myfunction.js and updated all relative module import graphs across handler.js, logger.js, and plugin files.
    › Fixed ESM Scope ReferenceError: Replaced broken CommonJS require() calls in getSystemInfo() with safe fs.readFileSync JSON ingestion for @rexxhayanasi/elaina-baileys metadata.
    › Enhanced getTimeInfo() to compute dynamic UTC timezone offsets (e.g. UTC+7 / UTC+8).
    › Added downloadMedia: Automatically inspects and unwraps inner media nodes (imageMessage, videoMessage, stickerMessage, audioMessage, documentMessage) and validates directPath and URL presence, resolving the "No valid media URL or directPath present" exception.
    › Added fetchBuffer: Native fetch abstraction for streaming remote API image buffers with automated HTTP error status checks.

[+] 7. Subsystem Tools & Sticker Generation Expansion (./plugins/tools/)
    › Added ./plugins/tools/sticker.js: Full-scale WebP sticker generator powered by wa-sticker-formatter (StickerTypes.FULL, medium quality compression, 9-second video threshold).
    › Added ./plugins/tools/brat.js: Text-to-sticker generator powered by external API streaming via fetchBuffer.
    › Added ./plugins/tools/bratg.js: Brat Girl variant text-to-sticker generator.
    › Added ./plugins/tools/fakeXNXX.js: Parameterized quote sticker generator with pipe-delimited argument parsing (name|quote|likes|dislikes).
    › Clean UX Formatting: Standardized tool responses into clean plain English Markdown without heavy unicode frames.

[+] 8. Error Barriers & Command Telemetry
    › Fixed Plugin Command Matching in handler.js: Corrected lookup logic to evaluate module.default.command and module.command across Arrays, Strings, and Regular Expressions.
    › Centralized Error Interceptor (errorHandler.js): Enclosed all plugin executions in an automated fault wrapper that catches exceptions, prints formatted stack traces to the console, and alerts the chat without crashing the Node.js process.
    › Distinct Command Logging: Added logger.command in ./utils/logger.js to separate regular chat events from executed commands.
    › Config-Driven Prefix Controller: Integrated config.json prefix engine allowing seamless runtime switching between single-prefix mode and multi-prefix arrays.

✧ File Modification Matrix (v1.0 vs v1.5) ✧

› .gitignore                ➔ Added database/, *.db, *.db-shm, *.db-wal.
› package.json              ➔ Added better-sqlite3 (^13.0.3) and wa-sticker-formatter (^4.4.4).
› config.json               ➔ Added stickerData and channelID parameters; updated prefix rules.
› hab.js                    ➔ Migrated auth to SQLite store; resolved session loop; unblocked channels.
› handler.js                ➔ Updated myfunction path; unblocked channels; fixed command matching.
› ./utils/store.js          ➔ NEW: SQLite database schema, WAL pragma, and event bindings.
› ./utils/myfunction.js     ➔ Relocated; added downloadMedia, fetchBuffer, detectViewOnce, getMessageContent.
› ./utils/logger.js         ➔ Updated import paths; unblocked channels; enhanced View Once logging.
› ./utils/errorHandler.js   ➔ Centralized plugin execution wrapper and global uncaught trap.
› ./utils/sticker.js        ➔ NEW: wa-sticker-formatter abstraction.
› ./plugins/general/menu.js ➔ Added pre-uploaded CDN relay, box layout, and PTT voice note.
› ./plugins/general/ping.js ➔ Verified execution benchmark.
› ./plugins/tools/sticker.js➔ NEW: Full-scale static & animated sticker creator.
› ./plugins/tools/brat.js   ➔ NEW: Brat text sticker generator.
› ./plugins/tools/bratg.js  ➔ NEW: Brat girl sticker generator.
› ./plugins/tools/fakeXNXX.js➔ NEW: Parameterized quote sticker generator.

✧ Technical Stack Summary ✧

› Baileys     : @rexxhayanasi/elaina-baileys
› Persistence : SQLite (better-sqlite3 v13 / WAL Mode)
› Runtime     : Node.js (Native ESM, >= 20.0.0)
› Media Core  : FFmpeg (ffmpeg-static) & wa-sticker-formatter
› Developer   : habNoir

> habNoir

---

## ✧ Marimo ── v1.5.2 ✧
› Patch Release / Execution Lifecycle & Telemetry

This patch enhances command execution observability by introducing an automated message reaction lifecycle and real-time in-chat exception reporting.

✧ Technical Changes ✧

[+] Automated Command Reaction Lifecycle
    › Implemented m.react helper in ./utils/myfunction.js utilizing native Baileys reaction protocol stanzas ({ react: { text, key } }) with silent fault tolerance.
    › Integrated execution state transitions directly into executePlugin (./utils/errorHandler.js):
      - Ingress State  : Dispatches pending indicator (⌛) immediately upon command match.
      - Resolved State : Updates reaction to success indicator (✔️) upon clean completion.
      - Rejected State : Updates reaction to failure indicator (✖️) when a fault is caught.
    › Global Enforcement: Operates centrally across all current and future plugins without requiring boilerplate code in individual handlers.

[+] In-Chat Fault Telemetry & Traceability
    › Enhanced handlePluginError in ./utils/errorHandler.js to extract exact file origins and line numbers from caught Error.stack traces.
    › Automated Chat Reporting: When a plugin encounters a runtime fault, a structured diagnostic notice is dispatched directly to the active chat context:
      - Command Trigger
      - Exception Reason
      - Origin File & Line Reference
    › Dual Telemetry: Preserves detailed terminal stack traces while providing immediate debugging context directly within WhatsApp.

> habNoir

---

## ✧ Marimo ── v1.5.3 ✧
› Release Type : Minor
› Build Target : Node.js (Native ESM)

This release focuses on adding robust View Once message handling and plugin support so hidden or ephemeral media can be detected, cached, and processed without disrupting normal message flow.

✧ Changes ✧

[+] Added
    › Added a dedicated View Once detection and cache system to identify ephemeral media wrapped in nested message containers
    › Added support for reading View Once content through the plugin system, including the `readvo` / `rvo` / `viewonce` command flow
    › Added plugin-friendly handling for View Once payloads so commands can react to hidden media while preserving standard command execution
    › Added deeper detection coverage for `ephemeralMessage`, `viewOnceMessage`, `viewOnceMessageV2`, and related encrypted payload variants

[!] Fixed
    › Fixed handling for encrypted and nested View Once messages that previously failed to be recognized properly
    › Fixed message classification issues where hidden one-time media could be misread or skipped by the dispatcher
    › Fixed plugin execution reliability when a message arrived as a View Once payload instead of a normal direct message
    › Fixed stale or invalid cached View Once entries by enforcing TTL-based cleanup

[^] Performance
    › Optimized View Once cache pruning to reduce memory waste and keep message processing efficient
    › Reduced unnecessary work in the message pipeline by short-circuiting non-media or non-ephemeral paths earlier
    › Improved dispatch efficiency through centralized message normalization and event filtering

[~] Refactored
    › Refactored message preprocessing to normalize View Once state before plugin matching and command execution
    › Reorganized shared utility logic so View Once detection, media extraction, and cache handling are managed in a single consistent layer
    › Cleaned up plugin and handler integration to support dynamic subfolder-based plugin loading more consistently
    › Improved logging output for View Once traffic so hidden media events are easier to trace in runtime logs

[-] Deprecated
    › Deprecated legacy assumptions that only direct, non-ephemeral message objects were valid for normal plugin dispatch
    › Removed reliance on fragile one-off message handling patterns that were not resilient to nested WhatsApp ephemeral wrappers

✧ Metadata ✧

› Version : 1.5.3
› Engine  : @rexxhayanasi/elaina-baileys
› Storage : SQLite (WAL Mode)
› Author  : habNoir

## ✧ Marimo ── v1.5.4 ✧
› Maintenance & Patch Release / Session Protocol, Buffer Guards, & Downloader Subsystem

This release addresses core Baileys protocol-level session buffering, eliminates duplicate command re-executions during socket reconnections, automates SQLite signal pre-key garbage collection, stabilizes authentication gates, and introduces a native TikTok downloader plugin.

✧ Detailed Technical Breakdown ✧

[+] 1. Protocol Retry Buffer & Key Leak Guard (utils/store.js & hab.js)
    › Integrated custom msgRetryCounterCache adapter into makeWASocket options, delivering persistent in-memory E2EE decryption retry tracking.
    › Configured maxMsgRetryCount: 5 to cap decryption retries, preventing infinite request loops when WhatsApp re-transmits pre-keys, completely resolving session buffering stalls.

[+] 2. Automated SQLite Signal Pre-Key Garbage Collection (utils/store.js & hab.js)
    › Implemented store.pruneSessionKeys() to automatically prune obsolete Signal pre-keys from signal_keys table where CAST(id AS INTEGER) < (firstUnuploadedPreKeyId - 30).
    › Eliminated libsignal search stalls ("Closing open session in favor of incoming prekey bundle" & raw byte buffer dumps) caused by pre-key bloat.
    › Automated purge of stored messages older than 3 days during startup, connection open, and hourly background cycles.

[+] 3. Message Deduplication & Timestamp Age Guard (handler.js)
    › In-Memory Deduplication: Bound a 5,000-key sliding window Set (isMessageProcessed & markMessageProcessed) to guarantee every message ID (remoteJid:id) is executed at most once.
    › Message Timestamp Guard: Enforced a 60-second age limit (now - msgTimestamp > 60s) and startup threshold (msgTimestamp < BOT_START_TIME - 15s).
    › Offline Sync Filtering: Bypasses buffered stanzas and legacy offline sync payloads received during socket reconnection, preventing duplicate command re-execution ("resend command loop").

[+] 4. Session Startup Gate & Cold-Restart Pairing Fix (hab.js)
    › Refactored startup gate to evaluate Boolean(state.creds.registered || state.creds.me?.id).
    › Auto-Connection Priority: Ensures existing SQLite session database automatically connects without prompting CLI user for pairing code / QR code.
    › Strict Prompt Triggering: Restricted CLI pairing/QR prompts exclusively to clean/empty database states or explicit DisconnectReason.loggedOut (401) events.

[+] 5. Downloader Subsystem Expansion (./plugins/downloader/tiktok.js)
    › Added ./plugins/downloader/tiktok.js: High-speed TikTok video and audio downloader plugin (`.tt`, `.tiktok`, `.ttdl`).
    › Dual Scraping Engine: Implements primary ssstik.io direct HTML parsing with fallback to TikWM API (`https://www.tikwm.com/api/`).
    › Audio & Video Modes: Supports mp3 audio extraction (dispatched via native WhatsApp audio stanza) and mp4 video download.

✧ File Modification Matrix (v1.5.3 vs v1.5.4) ✧

› package.json                  ➔ Bumped version to 1.5.4.
› .gitignore                    ➔ Appended agent workspace rules.
› hab.js                        ➔ Integrated msgRetryCounterCache; added pruneSessionKeys; fixed auth gate.
› handler.js                    ➔ Added BOT_START_TIME, message timestamp age filter, and deduplication guard.
› ./utils/store.js              ➔ Added msgRetryCounterCache, isMessageProcessed, markMessageProcessed, and pruneSessionKeys.
› ./plugins/downloader/tiktok.js➔ NEW: Dual-engine TikTok mp3/mp4 downloader plugin.

✧ Metadata ✧

› Version : 1.5.4
› Engine  : @rexxhayanasi/elaina-baileys
› Storage : SQLite (WAL Mode)
› Author  : habNoir

> habNoir

---

## ✧ Marimo ── v1.6.0 ✧
› Major Feature Release / User Management, Blacklist Engine, & Telemetry

This major release introduces a mandatory Private-Chat User Registration system with Daily Warning Rate Limiting, a flexible User & Group Blacklist Engine with granular duration controls (seconds to permanent), a comprehensive Bot & Server Infrastructure Statistics plugin (.stats), and UI refinements.

✧ Detailed Technical Breakdown ✧

[+] 1. User Management & Registration Subsystem (utils/store.js & handler.js)
    › Relational User Schema: Created `users` table in SQLite (`jid`, `name`, `age`, `registeredAt`, `warnedAt`).
    › Private Chat Registration: Added `.register name.age` command (`plugins/user/register.js`), restricted exclusively to private chat context (`handler.private = true`).
    › Registration Enforcement: Middleware in `handler.js` blocks unregistered users from calling commands, requiring membership validation before command execution.
    › Daily Warning Rate Limiter:
      - Unregistered users attempting commands receive 1 warning notice.
      - Dual-Dispatch Warning: If triggered in a group, warning is replied in-group AND sent as a private message to user.
      - 24-Hour Cooldown: Records `warnedAt` timestamp in SQLite. Subsequent command attempts from the user within 24 hours are silently ignored to prevent chat spam.

[+] 2. Flexible User & Chat Blacklist Subsystem (utils/store.js & handler.js)
    › Relational Blacklist Schema: Created `blacklist` table in SQLite (`targetJid`, `type`, `reason`, `blacklistedAt`, `expiresAt`).
    › Granular Time Units: Supports `s` (seconds), `m` (minutes), `h` (hours), `d` (days).
    › Default Permanent Rule: Omitting time duration (or using `0`/`perm`) automatically marks the entry as Permanent (`expiresAt = 0`).
    › Flexible Target Resolution (`plugins/owner/blacklist.js`):
      - Quoted Message  ➔ Targets quoted sender JID.
      - Mention (@tag)   ➔ Targets tagged user JID.
      - Phone Number    ➔ Targets parsed user JID (e.g. `628123456789@s.whatsapp.net`).
      - In-Group Exec   ➔ Auto-detects current Group JID (`m.chat`).
    › Owner Override: Bot owners (`m.isOwner`) remain immune to blacklist rules.
    › Owner Commands: Added `.blacklist`, `.unblacklist`, and `.listblacklist` in `plugins/owner/`.

[+] 3. Infrastructure & Bot Statistics Subsystem (plugins/general/stats.js)
    › Added `.stats` / `.botstats` / `.status` command in `plugins/general/stats.js`.
    › Comprehensive Telemetry: Reports total registered users, active blacklists, group count, cached contacts, system uptime, RAM usage, CPU model/cores, Node.js version, and Baileys version.
    › Pre-Uploaded Media Relay: Utilizes `prepareWAMessageMedia` and `generateWAMessageFromContent` with newsletter contextInfo (`forwardedNewsletterMessageInfo`) matching the `.menu` media engine.

[+] 4. UI & Menu Layout Alignment (plugins/general/menu.js)
    › Standardized Box Layout: Replaced unicode header frame arrows with `⇒` across box structures in `.menu` and `.stats`.
    › Improved Mobile Readability: Formatted all plugin usage cards and error bounds for compact smartphone viewports.

✧ File Modification Matrix (v1.5.4 vs v1.6.0) ✧

› package.json                  ➔ Bumped version to 1.6.0.
› hab.js                        ➔ Maintained WAL SQLite connection graph.
› handler.js                    ➔ Integrated Blacklist check & Registration Daily Warn Middleware.
› ./utils/store.js              ➔ Added `users` & `blacklist` DDL, queries, and controller methods.
› ./plugins/general/menu.js     ➔ Updated box frame unicode arrows to `⇒`.
› ./plugins/general/stats.js    ➔ NEW: Infrastructure telemetry plugin with CDN media relay.
› ./plugins/user/register.js   ➔ NEW: Private-chat user registration command.
› ./plugins/owner/blacklist.js  ➔ NEW: Owner user & group blacklist manager with time parser.
› ./plugins/owner/unblacklist.js➔ NEW: Owner unblacklist command.
› ./plugins/owner/listblacklist.js ➔ NEW: Owner active blacklist inspector.

✧ Metadata ✧

› Version : 1.6.0
› Engine  : @rexxhayanasi/elaina-baileys
› Storage : SQLite (WAL Mode)
› Author  : habNoir

> habNoir

---

## ✧ Marimo ── v1.6.1 ✧
› Major Release / Native Motion Photo, CRM Debugger Suite, Sarcastic System Messages, & High-Quality Media

This release upgrades media and Motion Photo sending to match native @rexxhayanasi/elaina-baileys specifications, integrates Nixel's CRM Debugger Suite, introduces sarcastic system messages, and adds local animated brat stickers.

✧ Detailed Technical Breakdown ✧

[+] 1. Native Motion Photo / ImgVid Engine (plugins/tools/livephoto.js)
    › Refactored livephoto plugin to utilize native Baileys `conn.sendMessage(m.chat, { image, video, caption })` syntax.
    › Implemented H.264 30fps `yuv420p` + `+faststart` video stream optimization for smooth playback without frame drops on iOS/Android.

[+] 2. CRM Debugger Suite (plugins/owner/crm.js & utils/crmstore.js)
    › High-Level Function Generator (`!fn`): Generates ready-to-run Baileys `conn.sendMessage` code for text, media, location, contact, buttons, lists, and cards.
    › Protobuf Schema Inspector (`!proto`): Decodes and lists all `proto.WebMessageInfo` fields, IDs, types, and enums.
    › SQLite History Browser (`!lastchat`): Browses past message history stored in SQLite database (`./database/crmdb.db`).
    › Stanza XML Inspector (`!adn`): Extracts raw XML stanza tags (`tag`, `attrs`, `content`).
    › Interactive Payload Card (`!crm2`): Sends interactive code snippets for quick copying.

[+] 3. Interactive Relay Messages Generator (plugins/tools/crm.js)
    › Added `!crm`: Interactive relay generator for Lists, Quick Reply Buttons, Native Flow Cards, Location, VCards, Newsletters, and Orders.

[+] 4. Configurable Sarcastic System Messages (config.json & utils/myfunction.js)
    › Added 12 sarcastic wait messages (`config.messages.wait`) & custom permission denial messages (`config.messages.permission`).
    › Integrated `getWaitMessage()` helper across all media & download plugins.

[+] 5. Infrastructure & Bot Statistics Overhaul (plugins/general/stats.js)
    › Enhanced `.stats` command reporting Bot Profile, SQLite DB sizes (`session.db` & `crmdb.db`), Node.js Process Memory footprint, CPU topology, and Server Infrastructure.

[+] 6. High Quality Media & Link Previews (hab.js)
    › Enabled `generateHighQualityLinkPreview: true` and `linkPreviewImageThumbnailWidth: 640` for HD image preview cards.

[+] 7. Native Animated Brat Sticker (plugins/fun/brat2.js)
    › Added `.brat2` command for local canvas & FFmpeg animated webp rendering without external APIs.

✧ File Modification Matrix (v1.6.0 vs v1.6.1) ✧

› config.json                   ➔ Added messages.wait & messages.permission arrays.
› hab.js                        ➔ Bound crmstore & enabled HQ link previews.
› handler.js                    ➔ Integrated custom permission denial messages.
› ./utils/myfunction.js        ➔ Added getWaitMessage helper.
› ./utils/crmstore.js          ➔ NEW: SQLite database message & node store.
› ./plugins/general/stats.js    ➔ Updated stats telemetry layout with Unicode arrow styling.
› ./plugins/tools/livephoto.js  ➔ NEW: Upgraded native Motion Photo plugin.
› ./plugins/tools/crm.js        ➔ NEW: Interactive relay messages generator.
› ./plugins/owner/crm.js        ➔ NEW: CRM Debugger Suite.
› ./plugins/fun/brat2.js        ➔ NEW: Native animated brat sticker generator.

✧ Metadata ✧

› Version : 1.6.1
› Engine  : @rexxhayanasi/elaina-baileys
› Storage : SQLite (WAL Mode)
› Author  : habNoir

> habNoir

---

## ✧ Marimo ── v1.6.2 ✧
› Minor Feature Release / BMKG Realtime Earthquake Subsystem & Shakemap Infographics

This release introduces the BMKG Realtime Earthquake plugin (`.gempa`, `.bmkg`, `.infogempa`), which fetches official live seismic activity data from BMKG Indonesia and dispatches formatted reports alongside Shakemap infographics.

✧ Detailed Technical Breakdown ✧

[+] 1. BMKG Realtime Earthquake Subsystem (plugins/tools/gempa.js)
    › Added `.gempa` / `.bmkg` / `.infogempa` command in `plugins/tools/gempa.js`.
    › Live BMKG API Parsing: Fetches JSON data from official TEWS endpoint (`https://data.bmkg.go.id/DataMKG/TEWS/autogempa.json`).
    › Shakemap Infographic Rendering: Downloads and dispatches the corresponding map image (`Shakemap`) as a WhatsApp media stanza with detailed metrics (Date, Time, Magnitude, Depth, Epicenter Location, Tsunami Potential, and Felt Areas).

[+] 2. SQLite Gempa Subscriber & State Schema (utils/store.js)
    › Relational Gempa Schema: Created `gempa_subscribers` table (`chatJid`, `enabled`, `updatedAt`) and `gempa_state` table (`key`, `value`, `updatedAt`).
    › Prepared Statements & Controllers:
      - `upsertGempaSubscriber` / `getGempaSubscriber` / `listGempaSubscribers` for managing broadcast target chats.
      - `getGempaState` / `setGempaState` for recording dispatched earthquake IDs to prevent duplicate broadcasts.
      - Exposed store methods: `setGempaNotify`, `getGempaNotify`, `getGempaSubscribers`, `getLastGempaState`, and `setLastGempaState`.

[+] 3. Workspace Dependencies & Configuration Alignment
    › Dependency Management: Installed `axios` (`^1.20.0`) in `package.json`.
    › Git Rules: Appended `package-lock.json` to `.gitignore` to keep git diffs lightweight.
    › Configuration Sync: Aligned `botVersion` in `config.json` to `1.6.2`.
    › Documentation: Synchronized `README.md` directory structure, dependencies, and available command matrix.

✧ File Modification Matrix (v1.6.1 vs v1.6.2) ✧

› .gitignore                    ➔ Added package-lock.json rule.
› package.json                  ➔ Bumped version to 1.6.2 and added axios dependency.
› config.json                   ➔ Aligned botVersion to 1.6.2.
› README.md                     ➔ Synchronized v1.6.2 documentation, directory tree, and command catalog.
› ./utils/store.js              ➔ Added gempa_subscribers & gempa_state tables, prepared statements, and subscriber store methods.
› ./plugins/tools/gempa.js     ➔ NEW: BMKG Realtime Earthquake report plugin with Shakemap infographic relay.

✧ Metadata ✧

› Version : 1.6.2
› Engine  : @rexxhayanasi/elaina-baileys
› Storage : SQLite (WAL Mode)
› Author  : habNoir

> habNoir

---

## ✧ Marimo ── v1.6.3 ✧
› Patch Release / BMKG Real-Time Alerts & Runtime Reliability

This release expands the earthquake information command into a subscription-based alert system that checks BMKG for new events and notifies opted-in chats. It also hardens media processing and fixes persistence of the last reported earthquake state.

✧ Detailed Technical Breakdown ✧

[+] 1. BMKG Real-Time Earthquake Notifications (hab.js & plugins/tools/gempa.js)
    › Added a background watcher that polls the official BMKG TEWS endpoint every 60 seconds after the WhatsApp connection is ready.
    › Added `.gempa on`, `.gempa off`, and `.gempa status` to manage and inspect per-chat alert subscriptions; group changes require admin or owner permission.
    › New events are broadcast to subscribed chats with earthquake details and the Shakemap image when available, with a text-only fallback.
    › The initial poll records the current event without broadcasting it, preventing an alert burst when the watcher starts.

[+] 2. Earthquake State Persistence Fix (utils/store.js)
    › Corrected `setLastGempaState` to use the existing `setGempaState` prepared statement, allowing the latest event ID to be stored and duplicate alerts to be avoided.

[+] 3. Safer FFmpeg Media Processing (utils/myfunction.js & utils/sticker.js)
    › Replaced shell-command execution with `execFile` argument lists for audio conversion, video stream copying, and animated WebP sticker encoding.
    › Resolve the FFmpeg binary from `FFMPEG_PATH`, `ffmpeg-static`, or the system `ffmpeg` executable.
    › Standardized temporary media cleanup with forced removal.

[+] 4. Media & CRM Reliability Updates
    › Set the menu voice message's `ptt` flag explicitly so it is sent as a push-to-talk voice note.
    › Improved CRM debug data handling with optional protobuf enum access and a guard for missing stored message data; unexpected failures can reach centralized error handling.
    › Live Photo temporary files are now removed reliably, and video processing failures are allowed to surface instead of silently falling back to the original buffer.

✧ File Modification Matrix (v1.6.2 vs v1.6.3) ✧

› hab.js                       ➔ Added the periodic BMKG earthquake watcher and subscriber broadcasts.
› ./plugins/tools/gempa.js     ➔ Added subscription management commands and status reporting.
› ./utils/store.js             ➔ Fixed persistence of the latest earthquake state.
› ./utils/myfunction.js        ➔ Switched FFmpeg operations to argument-safe `execFile` calls.
› ./utils/sticker.js           ➔ Switched animated sticker encoding to `execFile` and improved temp-file cleanup.
› ./plugins/general/menu.js    ➔ Explicitly marked the menu voice message as PTT.
› ./plugins/owner/crm.js       ➔ Hardened protobuf and stored-message handling.
› ./plugins/tools/livephoto.js ➔ Improved temporary-file cleanup and error propagation.

✧ Metadata ✧

› Version : 1.6.3
› Engine  : @rexxhayanasi/elaina-baileys
› Storage : SQLite (WAL Mode)
› Author  : habNoir

> habNoir


---

## ✧ Marimo ── v1.6.4 ✧
› Feature Release / Channel Push, Audio Sticker, Instagram Downloader & GitHub Baileys Source

This release introduces WhatsApp Channel publishing with admin verification, a full-featured Audio Sticker generator aligned with `rexxzyid/elaina-baileys`, an Instagram downloader, persistent SQLite View-Once caching, and switches the Baileys dependency directly to the upstream GitHub repository.

✧ Detailed Technical Breakdown ✧

[+] 1. WhatsApp Channel Push Plugin (plugins/owner/pushch.js)
    › Added owner-only `.pushch` command (aliases: `sendch`, `chpush`) accepting Channel invite links (`whatsapp.com/channel/...`, `wa.me/channel/...`), full `@newsletter` JIDs, or raw numeric channel IDs.
    › Implemented strict bot admin/owner verification via `newsletterMetadata` (`viewer_metadata.role`) with JID re-query and `newsletterSubscribed` fallback, blocking non-admin channels and inactive channel states.
    › Full content publishing support via reply (or attached media / inline text):
      - Text messages, images, videos, GIFs (`gifPlayback`), video notes (`ptvMessage`), and cached View-Once media.
      - Documents preserving original `fileName`, `mimetype`, `pageCount`, and captions.
      - All sticker formats: static WebP, animated WebP (RIFF `VP8X`/`ANIM`/`ANMF` inspection), avatar stickers, Lottie/1P (`.was` via `isLottie`), and non-WebP normalization fallback.
      - Audio and voice notes automatically transcoded to OGG/Opus PTT (`audio/ogg; codecs=opus`, `ptt: true`) with exact `seconds` duration and 64-bar `waveform` generation for newsletter compatibility.

[+] 2. Audio Sticker Generator (plugins/tools/stickeraudio.js)
    › Added `.stickeraudio` command (aliases: `staudio`, `saudio`, `sa`) following the `elaina-baileys` `sendStAudioMessage` / `audioStickerMessage` protobuf specification.
    › Supports dual dispatch: uses native `conn.sendStAudioMessage` when available and falls back seamlessly to `prepareWAMessageMedia` + `generateWAMessageFromContent` + `relayMessage` with identical wire structure.
    › Four creation workflows:
      - One-step video with sound (automatically extracts animated WebP sticker with EXIF and OGG/Opus audio; saves visual draft automatically if the video is silent).
      - One-step visual (sticker/image/video) paired with a direct audio URL.
      - One-step image/video attachment sent while replying to an audio or voice note.
      - Two-step visual ↔ audio pairing with a 5-minute TTL draft store and `.saudio cancel` reset.

[+] 3. Instagram Media Downloader (plugins/downloader/instagram.js)
    › Added `.ig` downloader command (aliases: `igdl`, `instagram`, `igstory`) supporting posts, reels, carousel albums, and stories via URL or username.

[+] 4. Media & Persistent View-Once Caching Enhancements (utils/myfunction.js, utils/store.js, handler.js)
    › Added `convertBufferToPtt` (FFmpeg OGG/Opus mono 48kHz transcoding with duration and waveform), `generateAudioWaveform` (64-bar PCM amplitude extraction), and `hasAudioStream` audio track probing.
    › Extended `downloadMedia` to unwrap and download `ptvMessage` video notes.
    › Added SQLite `viewonce` table (`saveViewOnce`, `getViewOnce`, `pruneViewOnce`) with RAM + SQLite write-through caching (24h persistence across restarts) and moved `cacheIncomingViewOnce` ahead of the offline-sync timestamp guard in `handler.js`.

[+] 5. Upstream Baileys GitHub Source & Workspace Updates (package.json, config.json, .gitignore)
    › Updated `@rexxhayanasi/elaina-baileys` in `package.json` to `github:rexxzyid/elaina-baileys` to track upstream GitHub releases directly.
    › Aligned project version to `1.6.4` in `package.json` and `config.json`.

✧ File Modification Matrix (v1.6.3 vs v1.6.4) ✧

› package.json                       ➔ Switched `@rexxhayanasi/elaina-baileys` to `github:rexxzyid/elaina-baileys` and bumped version to 1.6.4.
› config.json                        ➔ Aligned `botVersion` to 1.6.4.
› handler.js                         ➔ Moved View-Once media caching before the offline-sync timestamp guard.
› ./utils/store.js                   ➔ Added SQLite `viewonce` table and prepared statements (`saveViewOnce`, `getViewOnce`, `pruneViewOnce`).
› ./utils/myfunction.js              ➔ Added `ptvMessage` download support, `hasAudioStream`, `generateAudioWaveform`, `convertBufferToPtt`, and SQLite-backed View-Once cache.
› ./plugins/owner/pushch.js          ➔ NEW: WhatsApp Channel push plugin with admin check, all-sticker support, and auto-PTT conversion.
› ./plugins/tools/stickeraudio.js    ➔ NEW: Audio Sticker generator with native `sendStAudioMessage` + proto fallback and 4 creation flows.
› ./plugins/downloader/instagram.js  ➔ NEW: Instagram post, reel, carousel, and story downloader.
› CHANGELOG.md                       ➔ Added v1.6.4 technical release changelog.

✧ Metadata ✧

› Version : 1.6.4
› Engine  : @rexxhayanasi/elaina-baileys (github:rexxzyid/elaina-baileys)
› Storage : SQLite (WAL Mode)
› Author  : habNoir

> habNoir

---

## ✧ Marimo ── v1.6.5 ✧
› Reliability & Quality Release / View-Once Extractor Migration, Full-Quality Audio Stickers, Persistent Dedup & Local Canvas Renderers

This release migrates the entire View-Once subsystem to upstream `elaina-baileys` `ExtracViewOnceMessageTYPE`, resolves animated WebP corruption and duration limits for Audio Stickers, removes noisy `libsignal` terminal dumps, eliminates stale command replays after restarts or network lag, strips text waiting messages across all plugins (retaining emoji execution reactions), and replaces dead third-party sticker APIs with local `@napi-rs/canvas` renderers.

✧ Detailed Technical Breakdown ✧

[+] 1. View-Once Migration to `ExtracViewOnceMessageTYPE` (utils/myfunction.js, utils/store.js, handler.js, hab.js, plugins/tools/rvo.js, plugins/owner/pushch.js)
    › Integrated per-socket `ExtracViewOnceMessageTYPE` (`getViewOnceExtractor`, `cacheViewOnceMessage`, `extractViewOnceMessage`) from `rexxzyid/elaina-baileys` with SQLite write-through persistence.
    › Full support across all 7 View-Once types (`text`, `image`, `video`, `audio`, `ptv`, `document`, `sticker`) and all nested wrappers (`viewOnceMessage`, `viewOnceMessageV2`, `viewOnceMessageV2Extension`, `ephemeralMessage`).
    › Enabled caching for self-sent/linked-device View-Once messages (`fromMe: true` and `messages.upsert` `type === 'append'`).
    › Added 4-layer recovery (`ExtracViewOnceMessageTYPE` RAM → SQLite `viewonce` → direct quoted extraction → SQLite `messages` table lookup via `store.loadMessageById` with `proto.Message.fromObject` hydration) to survive stripped `quotedMessage` previews and `@lid`/`@s.whatsapp.net` JID differences.

[+] 2. Animated WebP & Audio Sticker Quality Overhaul (utils/sticker.js, plugins/tools/stickeraudio.js, plugins/owner/pushch.js)
    › Fixed `VP8X` alpha bit (`0x10`) corruption caused by `node-webpmux` by injecting WhatsApp EXIF chunks directly into RIFF `VP8X` (`VP8X = 0x1a`: Alpha + EXIF + Animation) without altering `ANMF` frames.
    › Switched animated encoding to full-canvas `512×512` `libwebp` + `format=yuva420p` frames, eliminating `libwebp_anim` sub-rectangle delta seam lines and block artifacts.
    › Added `unlimited: true` (`q:v 100`, full video duration, original FPS, zero size-budget downgrade) for Audio Stickers (`stickeraudio.js`), matching upstream `elaina-baileys` behavior.
    › Updated `pushch.js` to preserve `audioStickerMessage` when publishing audio stickers to channels and reject non-admin/inactive channels silently without wait text.

[+] 3. Anti-Spam Session Logs & Persistent Stale-Command Guard (hab.js, handler.js, utils/store.js)
    › Extended `libsignal` console interceptor in `hab.js` across `console.log`, `console.info`, `console.warn`, and `console.error` (plus `SessionEntry` object detection) to silence `Closing session: SessionEntry` dumps completely.
    › Migrated message deduplication (`isMessageProcessed` / `markMessageProcessed`) to a persistent SQLite `processed_messages` table with automatic 7-day pruning (`pruneProcessedMessages`), preventing executed commands from re-firing across restarts.
    › Added protobuf `Long`-safe timestamp parsing (`extractTimestampMs`), reconnect cutoff tracking (`markSocketConnected()` on every `connection === 'open'`), and a strict 20-second staleness limit to ignore lag-delayed or offline backlog commands.

[+] 4. Waiting Message Removal (config.json, utils/myfunction.js, plugins/**)
    › Removed `messages.wait` from `config.json`, `getWaitMessage()` from `utils/myfunction.js`, and all intermediate text waiting replies across all 12 plugins while keeping automatic `⌛` → `✔️` / `✖️` reactions in `utils/errorHandler.js` intact.

[+] 5. Local Canvas Sticker Renderers & Live Bug Fixes (plugins/fun/*, plugins/downloader/instagram.js, plugins/tools/crm.js)
    › Replaced dead `api.deline.web.id` (`ENOTFOUND`) endpoints in `brat.js`, `bratg.js`, and `fakeXNXX.js` with zero-dependency local `@napi-rs/canvas` + `sharp` 512×512 renderers.
    › Fixed `instagram.js` webpack module `7027` signer to `await` its Promise export and `.unref()` VM timers to prevent event-loop hangs.
    › Removed duplicate `crm` command alias from `plugins/tools/crm.js` (resolving collision with `plugins/owner/crm.js`; all 57 commands now collision-free).

✧ File Modification Matrix (v1.6.4 vs v1.6.5) ✧

› package.json & config.json         ➔ Bumped version to 1.6.5 and removed `messages.wait`.
› hab.js                             ➔ Silenced all `libsignal` console methods, cached `append` view-once messages, wired `markSocketConnected()` and `pruneProcessedMessages()`.
› handler.js                         ➔ Migrated to `cacheViewOnceMessage`, added `Long`-safe timestamp parser and strict reconnect/lag guards.
› ./utils/store.js                   ➔ Added `processed_messages` table, `loadMessageById()`, and text+media `viewonce` persistence.
› ./utils/myfunction.js              ➔ Integrated per-socket `ExtracViewOnceMessageTYPE` with 4-layer recovery; removed `getWaitMessage()`.
› ./utils/sticker.js                 ➔ Added lossless `VP8X` EXIF injection, full-frame `libwebp` + `yuva420p`, and unlimited `q:v 100` mode for audio stickers.
› ./plugins/tools/rvo.js             ➔ Rebuilt on `extractViewOnceMessage` supporting all 7 view-once types.
› ./plugins/owner/pushch.js          ➔ Added `audioStickerMessage` preservation, `extractViewOnceMessage` routing, and immediate silent admin check.
› ./plugins/tools/stickeraudio.js    ➔ Removed duration limits, enabled unlimited `q:v 100` visual encoding, and removed wait texts.
› ./plugins/fun/brat.js, bratg.js, fakeXNXX.js ➔ Replaced dead external API with local `@napi-rs/canvas` rendering.
› ./plugins/downloader/instagram.js  ➔ Awaited Promise export on webpack module `7027` and `.unref()`ed VM timers.
› ./plugins/tools/crm.js             ➔ Removed duplicate `crm` command alias.
› ./plugins/** (12 plugins)          ➔ Stripped all text waiting/processing messages.
› CHANGELOG.md                       ➔ Added v1.6.5 release changelog.

✧ Metadata ✧

› Version : 1.6.5
› Engine  : @rexxhayanasi/elaina-baileys v1.4.12 (github:rexxzyid/elaina-baileys)
› Storage : SQLite (WAL Mode)
› Author  : habNoir

> habNoir


---

## ✧ Marimo ── v1.7.0 ✧
› Major Architecture, Performance & UX Standardization Release / Entrypoint `index.js`, Automatic Hot Reload, Zero-Queue Concurrency, Anti-500 Session Hardening, Native HD Media + Auto-MP3 Downloaders, Adaptive Quality-First Stickers & Full Indonesian Plugin Standardization

This major release overhauls Marimo across five pillars: runtime speed & session stability (eliminating command queueing and recurring status `500` disconnects), automatic zero-disconnect hot reload, native HD media & auto-MP3 downloaders, an adaptive complexity-probed zero-freeze WebP encoder for animated/audio stickers, and complete Indonesian output standardization with strict validation across all managed plugins and system messages.

✧ Detailed Technical Breakdown ✧

[+] 1. Entrypoint Migration & Packaging (`hab.js` ➔ `index.js`, `package.json`, `config.json`)
    › Renamed primary bot entrypoint from `hab.js` to `index.js` (`git mv`) and updated `"main": "index.js"`.
    › Added `"start": "node index.js"` in `package.json` so the bot launches cleanly via `npm start`.
    › Bumped project & runtime version to `1.7.0` across `package.json` and `config.json`.
    › Updated core file watchers in `utils/hotreload.js` and architecture documentation to reference `index.js`.

[+] 2. Automatic Hot Reload System (`utils/hotreload.js` & `index.js`)
    › Built a lightweight foreground process supervisor inside `index.js` (zero DB lock contention, clean Windows Ctrl+C handling, automatic respawn on exit code `75`).
    › Instant zero-disconnect hot reload for `plugins/**/*.js` (mount, reload, unmount with `node --check` syntax guard), `config.json` (JSON validation + RAM cache invalidation), and `handler.js` (live in-process handler swap + O(1) command index rebuild).
    › Syntax-checked graceful core restart when `index.js` or `utils/**/*.js` changes, preventing stale ESM module cache issues.

[+] 3. Zero-Queue Concurrency, Performance & Anti-500 Session Hardening (`index.js`, `handler.js`, `utils/store.js`, `utils/crmstore.js`, `utils/myfunction.js`, `utils/errorHandler.js`)
    › Zero-Queue Command Dispatch: Removed sequential `await` blocking in `messages.upsert` so fast commands (`!ping`, `!menu`) execute concurrently alongside heavy downloads/FFmpeg jobs without queueing.
    › Non-Blocking Reactions (`utils/errorHandler.js`): Fired `⌛` reaction concurrently and chained `✔️` / `✖️` completion reactions after it, eliminating startup round-trip latency while preserving strict reaction ordering.
    › Fixed Recurring Status `500` (`badSession` / `Stream Errored`) Disconnects:
      - Stopped `store.pruneSessionKeys()` from deleting active Signal `pre-key` rows.
      - Enabled `INITIAL_BOOTSTRAP` history sync and `fireInitQueries: true` so Baileys receives initial LID↔PN mappings cleanly.
      - Added single-socket reconnect sequence guard (`activeConnSeq`), dead-socket teardown, exponential backoff with jitter, serialized `creds.update` write queue, `keepAliveIntervalMs: 25000`, `connectTimeoutMs: 30000`, and WAL `TRUNCATE` checkpointing on shutdown.
    › Hot-Path Optimizations:
      - O(1) command lookup index (`stringCommandMap` + `regexCommandList`) in `handler.js` with fast-path prefix gate before SQLite dedup and in-flight deduplicated `groupMetadata` caching.
      - RAM-cached `getConfig()`, O(N) chunked `downloadMedia()`, and zero-`JSON.stringify` structural `detectViewOnce()` in `utils/myfunction.js`.
      - Tuned SQLite PRAGMAs (`WAL`, `synchronous = NORMAL`, `busy_timeout = 5000`, `temp_store = MEMORY`, `cache_size`, `mmap_size`), added indexes (`idx_messages_id`, `idx_messages_timestamp`, `idx_processed_at`), and batched `crmstore` `messages.upsert` writes inside a single transaction while skipping protocol/reaction noise.

[+] 4. Native HD Media (`{ hd: true }`), Metadata Probing & Auto-MP3 Downloaders (`plugins/downloader/*`, `plugins/tools/*`, `utils/myfunction.js`)
    › Upgraded `@rexxhayanasi/elaina-baileys` to upstream HEAD (`a364c6e`) and registered `ffmpeg-static` directory in `process.env.PATH` so Baileys's internal thumbnail extractor works natively on Windows.
    › Added `probeVideoMetadata()` (width, height, rotation-aware aspect ratio, duration, `hasAudio`, `jpegThumbnail`), `convertBufferToMp3()` (192k stereo MP3), `convertBufferToAudioStickerOpus()` (64k Opus `-application audio` + 32-bar waveform), and `prepareLivePhotoMedia()` (H.264 `crf 17`, `192k` AAC) in `utils/myfunction.js`.
    › TikTok Downloader (`plugins/downloader/tiktok.js`): Prioritizes 1080p `hdplay`, sends `{ video/image, hd: true }` and prefetches + sends `audio/mpeg` (`.mp3`) in parallel; supports optional `mp3`/`mp4` modes.
    › Instagram Downloader (`plugins/downloader/instagram.js`): Replaced Cloudflare Turnstile-blocked scraping with open-source InstaFix OpenGraph mirrors (`eeinstagram.com`, `uuinstagram.com`, `kkinstagram.com`), sending HD images/videos/carousels + concurrent MP3 extraction for videos with sound and optional `mp3`/`mp4` modes.
    › Enabled `{ hd: true }` on `rvo.js`, `gempa.js`, and the BMKG watcher in `index.js` (skipped on `@newsletter`), while keeping `livephoto.js` native ImgVid and `pushch.js` raw channel delivery intact.

[+] 5. Adaptive Quality-First Zero-Freeze Animated & Audio Sticker Engine (`utils/sticker.js`, `plugins/tools/stickeraudio.js`)
    › Engineered a fast 6-frame complexity & noise probe (`probeFrameBytes`) that measures per-frame WebP byte cost in ~200–500ms before full encoding:
      - Clean videos receive zero blur, anti-aliased `area` downscaling, and peak sharpness (`512×512` HD for short clips, `384×384` for ~19s clips).
      - Heavy CRT-scanline / VHS-grain / high-entropy videos automatically trigger pre-scale anti-scanline cleanup (`avgblur=sizeX=1:sizeY=2` + `hqdn3d=4:3:6:4`), cutting noise bytes by ~48% and jumping resolution from blurry `192×192` to crisp `320×320`–`352×352` at full 24s duration in ~3s (8× faster).
    › Enforced empirically verified WhatsApp Mobile ceilings (`≤ 840 KB` including EXIF and `≤ 260 frames`, 0 sub-rectangle seams) so audio stickers never freeze on Android/iOS.
    › Updated `stickeraudio.js` with `getWebPDimensions()`, `emojis: '🔊'`, `isAvatar/isAiSticker/isLottie: false`, 64k Opus + 32-bar waveform, view-once & audio-document support, and Indonesian cancel aliases (`batal`/`hapus`).

[+] 6. Full Indonesian Output Standardization & Strict Validation (`plugins/**`, `handler.js`, `config.json`, `utils/errorHandler.js`, `utils/crmstore.js`)
    › Standardized all 20 managed plugins (excluding `clonerow.js`), `config.json`, `handler.js`, `utils/errorHandler.js`, and `index.js` earthquake alerts to neutral, concise, professional Indonesian with consistent `*Bold*` headers, `` `backtick` `` commands/formats/examples/IDs/limits, `- ` bullets, zero body emojis, and zero waiting messages.
    › Preserved ASCII box layouts for `menu.js`, `stats.js`, and `lastchat` in Indonesian with `*Bold*` + `` `backtick` `` styling, plus Indonesian day/month names in `getTimeInfo()`.
    › Tightened input validation across all plugins (rejecting unknown menu categories, invalid gempa subcommands, invalid downloader modes, invalid CRM flags/`lastchat` counts, bad blacklist targets/self-ban attempts, and invalid `fakexnxx`/`register` fields with contextual Indonesian guidance).
    › Eliminated all remaining local `try/catch` blocks inside plugins (`livephoto.js` ➔ `utils/myfunction.js`, `owner/crm.js` ➔ `utils/crmstore.js`) and added `m.mentionedJid` hydration in `smsg()`.

✧ File Modification Matrix (v1.6.5 vs v1.7.0) ✧

› hab.js ➔ index.js                 ➔ Renamed entrypoint, built-in hot-reload supervisor, zero-queue dispatch, anti-500 reconnect hardening, Indonesian BMKG alerts.
› package.json & config.json        ➔ Bumped version to 1.7.0, set `"main": "index.js"`, added `"start": "node index.js"`, localized permission messages.
› handler.js                        ➔ O(1) command index, fast-path prefix check, deduplicated group metadata cache, Indonesian system messages.
› ./utils/hotreload.js              ➔ NEW: Instant zero-disconnect hot reloader for plugins, handler, config, plus graceful core restart.
› ./utils/store.js                  ➔ Tuned SQLite PRAGMAs & indexes, stopped deleting live pre-keys, added `saveGroupMetadata()` and `close()`.
› ./utils/crmstore.js               ➔ Batched `messages.upsert` transactions, added `decryptSecretEnvelope()` and `close()`.
› ./utils/errorHandler.js           ➔ Non-blocking chained reactions (`⌛ → ✔️/✖️`) and Indonesian fault reporting.
› ./utils/myfunction.js             ➔ Cached `getConfig()`, O(N) `downloadMedia()`, structural `detectViewOnce()`, `probeVideoMetadata()`, `convertBufferToMp3()`, `convertBufferToAudioStickerOpus()`, `prepareLivePhotoMedia()`, `m.mentionedJid`, Indonesian `getTimeInfo()`.
› ./utils/sticker.js                ➔ Adaptive 6-frame complexity/noise-probed quality-first encoder (`≤ 840 KB`, `≤ 260 frames`, zero-freeze).
› ./plugins/downloader/*            ➔ Standardized Indonesian HD + direct MP3 downloaders with optional `mp3`/`mp4` modes and InstaFix mirrors.
› ./plugins/{fun,general,owner,tools,user}/* ➔ Standardized 20 plugins to Indonesian `*Bold*` + `` `backtick` `` format, strict validation, zero waiting messages, zero `try/catch`.
› README.md & CHANGELOG.md          ➔ Updated documentation and appended v1.7.0 release notes.

✧ Metadata ✧

› Version : 1.7.0
› Engine  : @rexxhayanasi/elaina-baileys (github:rexxzyid/elaina-baileys HEAD)
› Storage : SQLite (WAL Mode)
› Author  : habNoir

> habNoir


---

## ✧ Marimo ── v1.7.1 ✧
› Maintenance & Feature Release / Non-Root Forensic Call Debugger (`!calldebug`), Single Post-Call Report Pipeline, Multi-Batch Offline Queue Catch-Up & `<status>` Stanza ACK Resilience

This release introduces a non-root WhatsApp Linked Device Call Debugger inspired by call signaling inspection tools (dispatched once per call to self-chat after completion, disabled by default) and resolves a critical silent-socket bug caused by upstream Baileys offline batch stalling and unacknowledged `<status>` stanzas.

✧ Detailed Technical Breakdown ✧

[+] 1. Forensic Call Debugger Subsystem (`utils/calldebug.js`, `plugins/owner/calldebug.js`, `utils/store.js`, `index.js`, `config.json`)
    › Raw Signaling Interceptor (`bindCallDebugger(sock)`):
      - Hooks directly into raw `CB:call` binary nodes on `sock.ws` without requiring root/Xposed.
      - Captures full call lifecycle signaling (`offer`, `preaccept`, `accept`, `relaylatency`, `reject`, `terminate`, `timeout`), client platform & app version, audio/video codecs (`opus`, video `enc`/orientation), network medium, encryption/capability tags, relay latencies (latest/min/avg), and ring/talk durations.
    › Binary Endpoint Decoder & IP Geolocation:
      - Decodes binary `<te>`, `<te2>`, `<rte>`, and `<relay>` payloads (6–8 byte IPv4+port and 18–20 byte IPv6+port) alongside string IP attributes.
      - Classifies peer public IPs, private/LAN IPs, and Meta/TURN relays (including `57.144.x.x`, `2a03:2880:`, `face:b00c`, `<te2>`, and STUN/TURN ports `3478`/`3480`), enriching peer & relay IPs via cached `ip-api.com` lookups (ISP, ASN, city/region/country, timezone, VPN/proxy/hosting flags).
    › Strict Single Post-Call Dispatch & Peer/Self Separation:
      - Ignores non-terminal E2E negotiation rejects (`reason="enc"`, `e2e`, `retry`, `decryption_failed`, `no_session`) and skips stale `offline` call replays on reconnect.
      - Uses a debounced 3-second quiet settle window (capped at 10s) after a true terminal stanza (`terminate` / `timeout` / real `reject`) so trailing packets (such as `<accept>` arriving milliseconds after `accepted_elsewhere`) merge into one complete session.
      - Enforces a hard per-`callId` deduplication map (`dispatchedCalls`, 30-min TTL) guaranteeing at most **1** Call Debug message per call to the bot's own self-chat.
      - Separates stanzas originating from the bot's own device (`isJidSelf`) from peer stanzas so own platform/IPs (`Perangkat Sendiri`, `IP Perangkat Sendiri`) never overwrite peer identity or peer endpoints.
    › SQLite Persistence & Owner Controls:
      - Added `call_logs` table (capped at 100 latest calls) and prepared CRUD helpers in `utils/store.js`.
      - Added `"callDebug": false` default setting in `config.json` (persisted dynamically via `setCallDebugEnabled`).
      - Added owner-only plugin `plugins/owner/calldebug.js` (`!calldebug`, `!cdebug`, `!callinfo`, `!lastcall`) supporting `on`, `off`, `status`, `last [jumlah]`, `detail [#id]`, and `raw [#id] [-file]`.

[+] 2. Offline Catch-Up Multi-Batch Drain & `<status>` Stanza ACK Guard (`utils/offlineSync.js`, `index.js`, `handler.js`)
    › Resolved Silent Connected Session Stall (Upstream Baileys >100 `offline_batch` Bug):
      - Root Cause: When an account accumulated more than 100 queued offline stanzas (`offline_preview`), upstream Baileys only sent a single `<ib><offline_batch count="100"/></ib>` and never requested subsequent batches — causing WhatsApp's server to hold back both the remaining backlog and all new real-time messages indefinitely even though `connection === 'open'` and the linked session remained intact.
      - Fix: Built userland `bindOfflineSyncGuard(sock)` in `utils/offlineSync.js` (survives `npm install` without patching `node_modules`) that tracks `offline` frames and continuously requests subsequent `offline_batch count="100"` chunks with a 4-second idle-stall watchdog until `<ib><offline>` arrives, logging live sync progress to the terminal.
    › Top-Level `<status>` Stanza ACK Guard:
      - Added a `CB:status` listener in `utils/offlineSync.js` that replies with `<ack class="status" .../>` for accounts receiving status updates as top-level `<status>` nodes, preventing recurring ~50-minute `Stream Errored (ack)` / `badSession` disconnects and offline redelivery loops.
    › Post-Connect Real-Time Window Tuning (`handler.js`):
      - Increased `STALE_MESSAGE_MAX_AGE_MS` from `20s` to `45s` while keeping `readyCutoff` strict so real-time messages arriving while a large offline backlog finishes draining are processed cleanly without replaying pre-connect history.

✧ File Modification Matrix (v1.7.0 vs v1.7.1) ✧

› package.json & config.json        ➔ Bumped version to 1.7.1; added `"callDebug": false` default flag.
› index.js                          ➔ Wired `bindOfflineSyncGuard(sock)` + teardown cleanup and `bindCallDebugger(sock)`.
› handler.js                        ➔ Tuned `STALE_MESSAGE_MAX_AGE_MS` to 45s for post-drain live message continuity.
› ./utils/calldebug.js              ➔ NEW: Non-root `CB:call` forensic engine, binary IPv4/IPv6 decoder, Meta/TURN classifier, single post-call self-chat dispatcher.
› ./utils/offlineSync.js            ➔ NEW: Multi-batch `offline_batch` drainer + idle-stall watchdog and `CB:status` ACK guard.
› ./utils/store.js                  ➔ Added `call_logs` table, index, prepared statements, and call log CRUD methods.
› ./plugins/owner/calldebug.js      ➔ NEW: Owner command plugin (`calldebug`, `cdebug`, `callinfo`, `lastcall`) for toggling and inspecting call debug logs.
› README.md & CHANGELOG.md          ➔ Updated documentation, config schema, command table, and appended v1.7.1 release notes.

✧ Metadata ✧

› Version : 1.7.1
› Engine  : @rexxhayanasi/elaina-baileys (github:rexxzyid/elaina-baileys HEAD)
› Storage : SQLite (WAL Mode)
› Author  : habNoir

> habNoir


---

## ✧ Marimo ── v1.8.0 ✧
› Integrated User & Chat Management Release / Unified PN↔LID Validation Engine, Default Group Blacklist Policy, Complete User/Chat/Blacklist Lists & `@rexxhayanasi/elaina-baileys` Upstream Sync (`4ed00f9`)

This release introduces a unified User & Chat Management architecture backed by SQLite, upgrades blacklist/unblacklist/listing with strict cross-alias (`PN ↔ LID` and `@username`) validation, enables default-deny blacklist protection for all groups (`defaultGroupBlacklist: true`), and syncs with upstream `@rexxhayanasi/elaina-baileys` (`4ed00f9`).

✧ Detailed Technical Breakdown ✧

[+] 1. Unified Identity, Access & Validation Engine (`utils/accessManager.js`, `utils/store.js`, `utils/myfunction.js`, `handler.js`)
    › Cross-Alias `PN ↔ LID` & `@username` Unification:
      - Automatically harvests `participantAlt` / `remoteJidAlt` pairs on incoming `messages.upsert` and bridges `sock.signalRepository.lidMapping` so users cannot bypass bans or duplicate registrations across `@lid` and `@s.whatsapp.net`.
      - Upgraded `smsg()` in `utils/myfunction.js` with `m.senderAlt`, `m.botLid`, and LID-aware `m.isOwner` detection; upgraded `handler.js` admin/botAdmin checks to match across linked aliases.
      - Centralized `evaluateIncomingAccess()` gate in `utils/accessManager.js` enforcing: Chat Blacklist ➔ Default Group Blacklist ➔ User Blacklist (PN+LID) ➔ Chat Mute (with auto-expiry) ➔ Per-Chat Registration Bypass ➔ Unified User Registration (PN+LID), while always preserving Owner access.
    › Shared Validators & Parsers:
      - Unified target resolver (`resolveCommandTarget`) supporting reply, `@mention`, `@username`, local/international phone numbers (`08...` auto-normalized to `628...`, `+628...`), full JIDs (`@s.whatsapp.net`, `@lid`, `@g.us`), `here`/`sini` shortcuts, and `#nomor` list index references.
      - Compound duration parser (`30s`, `15m`, `2h`, `7d`, `2w`, `1d12h`, `2h30m`, `0`/`permanen`, capped at `3650d`), strict registration profile validator (`nama.umur` shared by `!register` and `!user add`), owner/bot protection across PN & LID, and validated pagination (`paginateList`).
    › Non-Destructive SQLite Schema Upgrade (`utils/store.js`):
      - Safely migrated `users` (`pn`, `lid`, `lastSeenAt`, `commandCount`, `updatedAt`), `blacklist` (`altJid`, `targetName`, `blacklistedBy`, `updatedAt`), and `contacts` (`username`) via idempotent `PRAGMA table_info` + `ALTER TABLE`.
      - Added `chats` table (`jid`, `type`, `name`, `muted`, `mutedUntil`, `muteReason`, `bypassRegister`, `whitelisted`, `commandCount`, `lastActiveAt`, `updatedAt`) plus periodic pruning (`pruneExpiredAccessControls()` in `index.js`).

[+] 2. Default Group Blacklist Policy (`config.json`, `utils/accessManager.js`, `utils/store.js`)
    › Added `"defaultGroupBlacklist": true` in `config.json`: every group (`@g.us`) is blocked by default for non-owners (including newly joined groups) unless explicitly whitelisted (`chats.whitelisted = 1`).
    › Private chats remain unaffected and owner access stays active across all groups so owners can run `!unblacklist` or `!chat allow` inside any group to grant access.
    › Permanent `!blacklist` on a previously whitelisted group automatically revokes its whitelist; temporary `!blacklist <durasi>` blocks for the requested period without losing whitelist state.
    › Global policy can be toggled live via `!chat defaultbl on|off`.

[+] 3. Upgraded Blacklist Suite & New User/Chat Management Plugins (`plugins/owner/*`, `plugins/user/register.js`, `plugins/general/stats.js`)
    › `plugins/owner/blacklist.js` (`!blacklist`, `!ban`, `!blockchat`): supports optional `user`/`grup` scope, `08...`/`@lid`/`@username`/`here`, compound durations, reason-only permanent bans, alias deduplication, update diff display, and owner/bot LID protection.
    › `plugins/owner/unblacklist.js` (`!unblacklist`, `!unban`, `!unblockchat`): supports fast `#nomor` removal from `!listblacklist`, cross-alias PN/LID removal, automatic group whitelisting under `defaultGroupBlacklist`, plus confirmed bulk cleanup (`expired`, `all user`, `all grup`, `all confirm`).
    › `plugins/owner/listblacklist.js` (`!listblacklist`, `!listban`): adds summary counters, default group policy indicator, strict filters (`user`, `grup`, `permanen`, `sementara`), keyword search (`cari <kata>`), pagination (`10`/page), resolved group/contact names, `#nomor` references, and expiry timestamps.
    › `plugins/owner/usermanage.js` (`!user`, `!usermanage`, `!listuser`, `!unreg`): complete owner user management (`list [terdaftar|belum|blacklist]`, `cari`, `info`, `add`/`edit`, `unreg`, `resetwarn`, `blacklist`/`unblacklist`) displaying PN, LID, `@username`, registration profile, and activity stats.
    › `plugins/owner/chatmanage.js` (`!chat`, `!chatmanage`, `!listchat`): complete owner chat & group management (`list [grup|pribadi|blacklist|izin|mute|bebas]`, `cari`, `info`, `allow`, `defaultbl`, `mute`/`unmute`, `bypass`, `blacklist`/`unblacklist`, `sync`).
    › `plugins/user/register.js` & `plugins/general/stats.js`: wired unified PN↔LID registration checks, multi-word names (`Budi Santoso.20`), and accurate registered-user / active-blacklist counts.

[+] 4. Upstream `@rexxhayanasi/elaina-baileys` Sync (`a364c6e` ➔ `4ed00f9`)
    › Synced engine to commit `4ed00f9` bringing official WA Web pairing code stanza fixes (`9f318cd`), LID-mode USync contact protocol alignment (`8ec324b`), `username.update` notifications (`269a149`), and `<unavailable type="view_once">` ciphertext stub handling (`4ed00f9`).
    › Replaced dependency on the removed upstream `extract-view-once.js` (`5361236`) with hardened native `LocalViewOnceExtractor` supporting all 7 view-once types in RAM + SQLite and added `isUnavailableViewOnceStub()` guards in `utils/myfunction.js` and `handler.js` to prevent false cache error logs on empty view-once placeholders.
    › Added `username.update` and `contacts.upsert`/`contacts.update` username persistence in `utils/store.js` with `@username` lookup and display across user management commands.

✧ File Modification Matrix (v1.7.1 vs v1.8.0) ✧

› package.json & config.json        ➔ Bumped version to 1.8.0; set `"defaultGroupBlacklist": true` and `"callDebug": false`.
› index.js                          ➔ Wired periodic `store.pruneExpiredAccessControls()` cleanup.
› handler.js                        ➔ Replaced ad-hoc checks with `evaluateIncomingAccess()`, added alias-aware admin checks and empty view-once stub guard.
› ./utils/accessManager.js          ➔ NEW: Centralized PN↔LID/@username identity resolver, duration/target/registration validators, default group blacklist helpers, and incoming access gate.
› ./utils/store.js                  ➔ Added `chats` table, safe schema migrations (`users`, `blacklist`, `contacts.username`), LID auto-harvesting, `username.update` listener, and alias-aware user/chat/blacklist APIs.
› ./utils/myfunction.js             ➔ Hardened `LocalViewOnceExtractor` for all 7 types, added `isUnavailableViewOnceStub()`, added `m.senderAlt`/`m.botLid` & LID-aware `m.isOwner` in `smsg()`.
› ./plugins/owner/blacklist.js      ➔ Upgraded with unified validation, compound durations, `08...`/`@lid`/`@username` support, and whitelist revocation.
› ./plugins/owner/unblacklist.js    ➔ Upgraded with `#nomor` removal, group whitelisting, cross-alias cleanup, and bulk `expired`/`all` modes.
› ./plugins/owner/listblacklist.js  ➔ Upgraded with filters, search, pagination, resolved names, `#nomor` index, and default group policy status.
› ./plugins/owner/usermanage.js     ➔ NEW: Owner user management plugin (`user`, `usermanage`, `listuser`, `unreg`).
› ./plugins/owner/chatmanage.js     ➔ NEW: Owner chat & group management plugin (`chat`, `chatmanage`, `listchat`).
› ./plugins/user/register.js        ➔ Integrated unified PN↔LID identity and shared registration validator.
› ./plugins/general/stats.js        ➔ Updated to display accurate registered user and active blacklist counts.
› README.md & CHANGELOG.md          ➔ Updated documentation, config schema, command table, and appended v1.8.0 release notes.

✧ Metadata ✧

› Version : 1.8.0
› Engine  : @rexxhayanasi/elaina-baileys (github:rexxzyid/elaina-baileys @ 4ed00f9)
› Storage : SQLite (WAL Mode)
› Author  : habNoir

> habNoir


---

## ✧ Marimo ── v1.8.5 ✧
› Pairing Code Resilience & Recode-Safe Auto-Updater Release / `elaina-baileys` `de8a2e8` Sync, Handshake-Aware Pairing Guard, SQLite Auth Hardening & Multi-Mode Base Updater (`!update`)

This release resolves a critical pairing code timeout bug caused by an upstream stanza regression, hardens SQLite session persistence against incomplete half-paired credentials, syncs `@rexxhayanasi/elaina-baileys` to `de8a2e8` (WA Web client revision `1057098192`), and introduces a recode-safe version checker and auto-updater designed specifically for customized deployments.

✧ Detailed Technical Breakdown ✧

[+] 1. Pairing Code Protocol Guard & Authentication Hardening (`utils/pairingGuard.js`, `utils/store.js`, `index.js`)
    › Fixed Pairing Code Timeout (`408` Silent Server Drop):
      - Diagnosed upstream `@rexxhayanasi/elaina-baileys` commit `9f318cd`, which moved `jid` off `<link_code_companion_reg>` attributes into a nested `<link_code_primary_by_phone_deprecated><link_code_companion_reg jid="..."/></link_code_primary_by_phone_deprecated>` child that WhatsApp servers silently drop until timeout.
      - Built `bindPairingCodeGuard()` in `utils/pairingGuard.js` to detect the upstream stanza bug automatically, send the compliant `companion_hello` IQ with `jid` on `<link_code_companion_reg>`, roll back temporary `creds.me` / `creds.pairingCode` on failure/timeout/socket close, and automatically turn into a no-op once upstream reverts the regression.
    › Hardened SQLite Session Integrity (`utils/store.js`, `index.js`):
      - Wrapped `useSqliteAuthState.saveCreds()` with `canPersistAuthCreds()` so half-paired credentials (`me.id` present while `registered: false` and `account` missing) are never written to `session.db`.
      - Added startup detection (`isIncompletePairingCreds()`) in `index.js` to purge stale half-paired credentials cleanly before `makeWASocket`'s `ensureAuthCreds()` check, and migrated legacy completed QR sessions automatically (`migrateLegacyAuthCreds()`).
      - Replaced the blind `setTimeout(..., 3000)` pairing code trigger with handshake-aware triggering on the first `qr` update (with a 10-second open-socket fallback) and proper flag reset when a connection drops before pairing completes.
    › Synced `@rexxhayanasi/elaina-baileys` to `de8a2e8`:
      - Updated WA Web client revision pin to `[2, 3000, 1057098192]` (`4bd52ef`) with synchronized `WAProto` definitions (`audioStickerPackMessage`, `AudioMessage.caption`, `PollCreationMessage.shuffleOptions`) and upstream `ensureAuthCreds()` / `abortPendingPairing()` (`de8a2e8`).
    › Dynamic Terminal Version Banner (`utils/logger.js`):
      - Replaced hardcoded `v1.5` strings in `logger.banner()` and `logger.connected()` with live version reading from `package.json`.

[+] 2. Recode-Safe Base Version Checker & Auto-Updater (`utils/updater.js`, `plugins/owner/update.js`, `utils/hotreload.js`, `config.json`)
    › 6-Layer Recode Protection Engine (`utils/updater.js`):
      - Per-File Recode Detection: compares local files against upstream base commits (Git `HEAD`, `merge-base`, or `database/update-manifest.json` for non-Git ZIP installations) using CRLF-normalized Git blob SHA-1 hashes so Windows line endings never trigger false positives. Custom untracked files and plugins are never modified or deleted.
      - Three Update Strategies (`autoUpdate.mode`):
        - `safe` *(default)*: updates only unmodified tracked files and adds new files; skips every locally recoded file untouched and stores upstream copies in `.marimo-backups/<id>/pending/` for manual review.
        - `merge`: runs lossless 3-way `git merge-file` on non-overlapping edits with `node --check` verification, while safely aborting and preserving original files whenever overlapping conflicts occur (never writes conflict markers into live code).
        - `core`: updates only core runtime files (`index.js`, `handler.js`, `utils/*`, `package.json`) while leaving the entire `plugins/` directory untouched.
      - Smart-Merge for `config.json` & `package.json`: preserves 100% of existing user configuration (`botName`, `ownerNumbers`, `prefix`, custom keys) and extra user-installed npm dependencies/scripts while adding only new upstream schema keys and updating core package versions.
      - Permanent File Locking: supports locking custom files/directories via `config.json -> autoUpdate.ignoreFiles` or `.updateignore`.
      - Atomic Staging, Syntax Gate & Rollback: downloads all target files into memory first with bounded parallel retries (concurrency `6`, 3 attempts, 30s timeout), suspends hot-reloading mid-write (`stopHotReloader.setSuspended`), writes pre-update snapshots into `.marimo-backups/` (retaining the latest 5), verifies every touched `.js` file with `node --check` (auto-rolling back on syntax or `npm install` failure), and triggers clean supervisor restarts (`exit 75`) when core files change.
    › Startup & Periodic Version Watcher (`startUpdateWatcher` in `index.js`):
      - Runs 8 seconds after boot and every `checkIntervalHours` (default `6` hours), logging update availability and recode counts to console and notifying owners once per new commit on WhatsApp (`autoApply: false` by default so code is never altered silently unless explicitly enabled).
    › Owner Management Plugin (`plugins/owner/update.js`):
      - Added `!update` (aliases: `cekversi`, `version`, `autoupdate`) with subcommands `check [mode]`, `apply [mode]`, `mode <safe|merge|core>`, `auto <on|off>`, `ignore <list|add|del> [path]`, `backups`, and `rollback [id]`.

✧ File Modification Matrix (v1.8.0 vs v1.8.5) ✧

› package.json & config.json        ➔ Bumped version to `1.8.5`; added `autoUpdate` configuration block; updated `@rexxhayanasi/elaina-baileys` to `de8a2e8`.
› .gitignore                        ➔ Ignored `.marimo-backups/` update snapshot directory.
› index.js                          ➔ Integrated `bindPairingCodeGuard`, handshake-aware pairing code trigger, startup incomplete-auth recovery, updater runtime hooks, and `startUpdateWatcher`.
› ./utils/pairingGuard.js           ➔ NEW: Self-disabling pairing code stanza guard (`9f318cd` workaround) and shared auth integrity/migration helpers.
› ./utils/updater.js                ➔ NEW: Recode-safe version checker, 3-way merge updater, smart `config.json`/`package.json` merger, parallel retry downloader, snapshot backup, and rollback engine.
› ./utils/store.js                  ➔ Guarded SQLite `saveCreds()` against incomplete pairing credentials and added legacy QR session auto-migration.
› ./utils/hotreload.js              ➔ Added `setSuspended()` pause/resume hook so multi-file updates never trigger premature mid-write restarts.
› ./utils/logger.js                 ➔ Loaded terminal banner and connection status version dynamically from `package.json`.
› ./plugins/owner/update.js         ➔ NEW: Owner command plugin (`update`, `cekversi`, `version`, `autoupdate`) for version checking, recode-safe updates, file locking, backups, and rollback.
› README.md & CHANGELOG.md          ➔ Updated version banner, feature matrix, directory tree, config schema, command table, and appended v1.8.5 release notes.

✧ Metadata ✧

› Version : 1.8.5
› Engine  : @rexxhayanasi/elaina-baileys (github:rexxzyid/elaina-baileys @ de8a2e8)
› Storage : SQLite (WAL Mode)
› Author  : habNoir

> habNoir


---

## ✧ Marimo ── v1.9.0 ✧
› Auto-Detected Android/SMB Companion Pairing, Web QR Mode & Hardened View-Once Release / `elaina-baileys` `802175c` (`v1.4.12`) Sync, `SMB_ANDROID` ESM Hook, `BufferJSON` Store Persistence & Pre-Auth Version Gate

This release resolves View-Once media stripping caused by web-class companion fanout (`view_once_unavailable_fanout`) by introducing Android and WhatsApp Business (`SMB_ANDROID`) companion linking with 8-character Pairing Code support, automatic Regular vs Business account detection, clean Web Browser fallback for QR mode, hardened `BufferJSON` View-Once persistence with PDO resend fallback, and a blocking pre-auth startup version check.

✧ Detailed Technical Breakdown ✧

[+] 1. Auto-Detect Android & SMB Android Companion Profiles + Web QR Mode (`utils/companionPlatform.js`, `utils/pairingGuard.js`, `index.js`, `config.json`)
    › In-Memory `SMB_ANDROID` Companion Hook (`utils/companionPlatform.js`):
      - Installed a lightweight Node `module.registerHooks` ESM load hook before `@rexxhayanasi/elaina-baileys` imports so `validate-connection.js` emits `UserAgent.Platform.SMB_ANDROID` with `webInfo` and `DeviceProps.ANDROID_PHONE` when linking WhatsApp Business accounts, without modifying any files inside `node_modules`.
      - Added `config.json -> deviceProfile` supporting `auto` *(default)*, `android`, `smb_android`, and `web`.
    › Android Pairing Code Platform Normalization (`utils/pairingGuard.js`):
      - Normalized `companion_platform_id` (`9` / `0` ➔ `1`) inside `link_code_companion_reg` stanzas when using Android browser tuples so 8-character Pairing Codes succeed without `[500] bad-request` rejections on both `android` and `smb_android` profiles.
    › Automatic Account Detection & Dual Auth Routing (`index.js`, `utils/companionPlatform.js`):
      - Added `detectAccountProfile()` using `https://wa.me/<phone>` OpenGraph metadata (`Business Account` / `Akun Bisnis` vs regular Messenger) with a `4.5s` fail-safe timeout and `database/companion-hint.json` persistence.
      - `[1] Pairing Code` *(with `deviceProfile: "auto"`)* automatically detects whether the target phone uses WhatsApp Regular (`android`) or WhatsApp Business (`smb_android`) before allocating the pairing code, and automatically switches `android` ↔ `smb_android` on retry if pairing fails before completion.
      - `[2] QR Code` *(with `deviceProfile: "auto"`)* routes directly to the `web` (`Chrome Desktop`) profile without external probing or companion switching.

[+] 2. View-Once Extraction Hardening, `BufferJSON` Persistence & PDO Fallback (`utils/myfunction.js`, `utils/store.js`, `handler.js`, `plugins/tools/rvo.js`)
    › Synced `@rexxhayanasi/elaina-baileys` to `802175c` (`v1.4.12`):
      - Updated WA Web client revision to `1057286283` with upstream `spoilerMessage` + View-Once handling (`ed81016`) and pairing stanza alignment (`f45a339`).
    › `BufferJSON` SQLite Serialization (`utils/store.js`):
      - Switched message serialization and revival in `utils/store.js` to `proto.Message.fromObject` + `BufferJSON` replacer/reviver with `reviveLegacyBuffers()`, preventing `mediaKey`, `fileSha256`, and `fileEncSha256` buffers from turning into `null` on SQLite round-trips.
    › Multi-Layer View-Once Recovery & Pre-Cache Fixes (`utils/myfunction.js`, `handler.js`, `plugins/tools/rvo.js`):
      - Added `spoilerMessage` unwrapping, `viewOnceInFlight` deduplication, `fileSha256`/`thumbnailHash` snapshot matching, `crmstore` fallback lookup, `recordUnavailableViewOnce()`, PDO `PLACEHOLDER_MESSAGE_RESEND` fallback requests, and `extractViewOnceSafe()`.
      - Removed premature `store.markMessageProcessed(..., true)` locking in `handler.js` during incoming View-Once pre-caching so command dispatch and `!rvo` replies are never skipped.
      - Updated `plugins/tools/rvo.js` with clear contextual notices distinguishing web-companion server strips from recoverable payloads.

[+] 3. Pre-Auth Startup Version Check & Deferred Owner Notification (`index.js`, `utils/updater.js`)
    › Blocking Pre-Auth Update Check:
      - Added `runStartupVersionCheck()` so the startup version check completes before the interactive `[1] Pairing Code` / `[2] QR Code` authentication prompt appears (guarded by an `8s` timeout and single retry).
      - Added `skipInitialCheck: true` and `onSocketConnected()` to `startUpdateWatcher()` so available-update owner notifications are delivered cleanly once the WhatsApp socket connects.

[+] 4. Documentation & Acknowledgements (`README.md`, `CHANGELOG.md`)
    › Updated `README.md` with `deviceProfile` configuration schema, `utils/companionPlatform.js` architecture entry, View-Once/companion feature highlights, bumped `1.9.0` badges/banners, and added `Elen` to Acknowledgements.

✧ File Modification Matrix (v1.8.5 vs v1.9.0) ✧

› package.json & config.json        ➔ Bumped version to `1.9.0`; added `"deviceProfile": "auto"`; synced `@rexxhayanasi/elaina-baileys` to `v1.4.12` (`802175c`).
› index.js                          ➔ Added pre-auth `runStartupVersionCheck()`, auto-detect Pairing Code vs direct Web QR routing, `android` ↔ `smb_android` retry failover, and `companion-hint.json` persistence.
› ./utils/companionPlatform.js      ➔ NEW: `SMB_ANDROID` ESM load hook (`module.registerHooks`), `wa.me` OpenGraph Business/Regular detector, companion hint persistence, and profile resolver.
› ./utils/pairingGuard.js           ➔ Added `companion_platform_id` normalization (`9`/`0` ➔ `1`) for Android/SMB Android Pairing Code stanzas.
› ./utils/store.js                  ➔ Upgraded message persistence to `BufferJSON` replacer/reviver with legacy buffer revival.
› ./utils/myfunction.js             ➔ Added `spoilerMessage` unwrapping, `viewOnceInFlight` dedup, hash-based snapshot matching, `crmstore` & PDO resend fallbacks, and `extractViewOnceSafe()`.
› ./utils/updater.js                ➔ Added startup pre-auth version check mode and deferred socket-ready owner notification hook.
› handler.js                        ➔ Fixed incoming View-Once pre-cache processing lock before command dispatch.
› ./plugins/tools/rvo.js            ➔ Upgraded contextual View-Once error/unavailability notices and companion profile diagnostics.
› README.md & CHANGELOG.md          ➔ Bumped version to `1.9.0`, added `Elen` to Acknowledgements, documented `deviceProfile`, and appended v1.9.0 release notes.

✧ Metadata ✧

› Version : 1.9.0
› Engine  : @rexxhayanasi/elaina-baileys (github:rexxzyid/elaina-baileys @ 802175c / v1.4.12)
› Storage : SQLite (WAL Mode)
› Author  : habNoir

> habNoir


---

## ✧ Marimo ── v2.0.0 ✧
› 24/7 Session Stability Architecture, Zero-SQLite LRU RAM Caches, Dual-Path `SMB_ANDROID` Hook (`Node.js >= 20.6`), `!spamedit` Stress-Test Plugin & Repository-Wide Codebase Comment Standardization

This major release hardens Marimo for uninterrupted 24/7 server deployments by introducing an Anti-False-Logout `401` verification gate, a `60s` Zombie/Half-Open WebSocket watchdog, bounded LRU RAM fast-path caches across `groupMetadata` and `messages`, hourly SQLite WAL passive checkpoints + `crmdb` retention pruning, a dual-path `SMB_ANDROID` ESM hook supporting both modern and legacy `elaina-baileys` layouts across `Node.js >= 20.6`, the owner `!spamedit` session edit benchmark plugin, and uniform JSDoc + why-only comment standardization across every JavaScript module.

✧ Detailed Technical Breakdown ✧

[+] 1. Dual-Path `SMB_ANDROID` ESM Hook & `Node.js >= 20.6` Compatibility (`utils/companionPlatform.js`, `index.js`)
    › Dual-Path Validate-Connection Patching:
      - Upgraded `isValidateConnectionUrl()` and `patchValidateConnectionSource()` in `utils/companionPlatform.js` to match both modern `elaina-baileys` (`src/protocol/validate-connection.js` + `isAndroidBrowser(config.browser)`) and legacy (`src/Utils/validate-connection.js` + `config.browser[1]`) module layouts.
      - Enforced strict companion isolation so standard `android` profiles never emit `webInfo`, while ONLY `smb_android` injects `UserAgent.Platform.SMB_ANDROID` + `webInfo`.
    › Broad Node.js ESM Loader Support (`>= 20.6`):
      - Added a `module.register('data:text/javascript,...')` ESM loader fallback for `Node.js 20.6–22.14` alongside native `module.registerHooks` (`Node.js >= 22.15`), exported `isSmbAndroidHookSupported()`, and updated the startup warning threshold in `index.js` to `Node.js >= 20.6`.

[+] 2. Zero-SQLite LRU RAM Fast-Path Caches & 24/7 Storage Maintenance (`utils/store.js`, `utils/crmstore.js`, `handler.js`, `index.js`)
    › Bounded LRU RAM Caches (`utils/store.js`):
      - Added bounded LRU RAM caches (`groupMetaRamCache` max `300` / `5m` TTL; `messageRamCache` & `messageByIdRamCache` max `2000` / `30m` TTL) so hot Baileys `cachedGroupMetadata` and `getMessage` callbacks hit RAM without repeated SQLite reads or `JSON.parse` overhead.
      - Synchronized RAM caches automatically on `groups.upsert`, `groups.update`, and `saveGroupMetadata()`, invalidated immediately on `group-participants.update`, and exported `invalidateGroupMetadata()`, `pruneRamCaches()`, and `checkpointWal()` (`PRAGMA wal_checkpoint(PASSIVE)`).
      - Excluded `status@broadcast` writes from `store.bind` and `crmstore.saveMessagesBatchTx` batches.
    › Bounded Handler Cache & Scheduled Pruning (`handler.js`, `utils/crmstore.js`, `index.js`):
      - Capped `handler.js` `groupCache` at `MAX_GROUP_CACHE = 300` entries and exported `invalidateGroupCache()` triggered on real-time `groups.update` and `group-participants.update` socket events.
      - Exported `crmstore.pruneOldRecords(maxAgeDays = 7)` and scheduled `store.pruneRamCaches()` (`15m`), `store.checkpointWal()` (`1h`), and `crmstore.pruneOldRecords(7)` (`1h`) in `index.js`.

[+] 3. 24/7 Session Stability, Anti-False-Logout Gate & Socket Watchdog (`index.js`)
    › Reconnect & Auth Resilience:
      - Enabled `fireInitQueries: true` on `makeWASocket` so `serverProps` (`lidTrustedTokenIssueToLid`, `privacyTokenOn1to1`), privacy settings, and blocklist stay synchronized on connect.
      - Added an Anti-False-Logout `401` Verification Gate (`consecutive401`, `hasEverOpened`, `hardLogoutDetail` regex `device_removed|logged_out|deleted`) that performs one clean `5s` verification reconnect on transient `401` disconnects before purging SQLite credentials.
      - Added a `15s` + jitter backoff cooldown on `DisconnectReason.connectionReplaced` (`440`) and a `30s` `stabilityTimer` gate after `connection === 'open'` before resetting `reconnectAttempt` and `consecutive401`.
    › Zombie WebSocket Watchdog & Networking Guards:
      - Added a `60s` socket frame watchdog (`lastFrameAt` updated on `ws` `frame` events) that probes idle `> 5m` sockets via `sendPresenceUpdate('available')` with a `10s` timeout and cleanly reconnects silently dropped or half-open WebSockets.
      - Added an explicit `rate-overlimit` shutdown guard in `triggerPairingCodeRequest()` and `AbortSignal.timeout(10000)` on BMKG weather fetches.

[+] 4. Session Edit Stress-Test Plugin & Repository-Wide Comment Standardization (`plugins/owner/spamedit.js`, `all .js modules`, `README.md`, `CHANGELOG.md`)
    › Owner Session Edit Stress-Test Plugin (`plugins/owner/spamedit.js`):
      - Added `!spamedit` / `!testedit` (`<jumlah> [jeda_ms]`, `status`, `stop`) for measuring sequential `MESSAGE_EDIT` stability and O(1) min/avg/max edit latency directly against an active socket session without arbitrary upper limits.
    › Codebase-Wide JSDoc & Why-Only Comment Standardization (`40 .js` modules):
      - Cleaned legacy, duplicate, and decorative comments across `index.js`, `handler.js`, `utils/*.js`, and `plugins/**/*.js`, standardizing every `.js` file with a `@file` header, concise JSDoc blocks on exported functions, uniform 4-phase markers (`Guard` / `Validate` / `Work` / `Deliver`) inside plugins, and why-only inline notes.

[+] 5. Group E2EE Decryption Fixes, PN/LID Retry Fallback, Batched SQLite Writes & `elaina-baileys` `v1.4.13` Sync (`index.js`, `handler.js`, `utils/store.js`)
    › Group Metadata TTL & SQLite Stale Invalidation (`utils/store.js`, `index.js`, `handler.js`):
      - Updated `getGroupMetadata(groupId, { maxAgeMs })` to enforce SQLite `updatedAt` freshness (`5m` TTL) and added `markGroupStale` (`updatedAt = 0`) on `invalidateGroupMetadata()` and `group-participants.update`, eliminating stale participant lists and missing SenderKeys ("Waiting for this message...").
      - Wrapped `sock.groupMetadata` to persist fresh fetches to SQLite/RAM automatically, and applied `{ maxAgeMs: GROUP_CACHE_TTL_MS }` to `handler.js` `getCachedGroupOnly()`.
    › PN ↔ LID Retry Receipt Fallback & Outbound RAM Capture (`utils/store.js`, `index.js`):
      - Added `getMessageByIdRam` / `getMessageById` ID fallback inside `loadMessage(remoteJid, id)` so E2EE retry receipts arriving under an alternate PN or LID JID resolve reliably.
      - Wrapped `sock.sendMessage` with `store.rememberMessage()` so outbound messages enter RAM immediately before `upsertMessage` nextTick.
    › Batched SQLite Writes, Debounced Creds & Engine Sync (`utils/store.js`, `index.js`, `handler.js`):
      - Replaced synchronous per-message SQLite inserts in `messages.upsert` with `pendingMessageWrites` batched transactions (`1500ms` / `50` rows, flushed synchronously in `store.close()`).
      - Added `200ms` `creds.update` write coalescing (`scheduleCredsSave` / `flushCredsNow`), surfaced genuine `libsignal` / Baileys `pino` (`level: 'error'`) decryption errors, expanded `CLOCK_SKEW_TOLERANCE_MS` to `10s`, and synced `@rexxhayanasi/elaina-baileys` to `v1.4.13` (WA Web rev `1058158725`).

✧ File Modification Matrix (v1.9.0 vs v2.0.0) ✧

› package.json & config.json        ➔ Bumped release version from `1.9.0` to `2.0.0`; synced `@rexxhayanasi/elaina-baileys` to `v1.4.13`.
› index.js                          ➔ Enabled `fireInitQueries: true`, `5m` TTL `cachedGroupMetadata`, `sock.groupMetadata` & `sock.sendMessage` store wrappers, `200ms` debounced `creds.update` (`flushCredsNow`), `pino` `error` logging, Anti-False-Logout `401` gate, `440` cooldown, `30s` stability reset timer, `60s` Zombie WebSocket watchdog, `rate-overlimit` pairing stop-guard, real-time group cache invalidation, `AbortSignal.timeout(10000)`, scheduled WAL/CRM maintenance, and standardized comments.
› handler.js                        ➔ Capped `groupCache` to `300` entries, enforced `5m` SQLite freshness in `getCachedGroupOnly()`, expanded `CLOCK_SKEW_TOLERANCE_MS` to `10s`, exported `invalidateGroupCache()`, and standardized `@file` / JSDoc comments.
› ./utils/companionPlatform.js      ➔ Upgraded dual-path `SMB_ANDROID` hook (`src/protocol` + `src/Utils`), added Node `20.6+` `module.register` fallback, exported `isSmbAndroidHookSupported()`, and standardized comments.
› ./utils/store.js                  ➔ Added bounded LRU RAM caches (`groupMetaRamCache` 300, `messageRamCache` / `messageByIdRamCache` 2000), `maxAgeMs` SQLite group TTL + `markGroupStale` invalidation, PN/LID `id` fallback in `loadMessage()`, `rememberMessage()` + batched `messages.upsert` flushing (`flushPendingMessages()`), `status@broadcast` skip, `pruneRamCaches()`, `checkpointWal()`, and standardized comments.
› ./utils/crmstore.js               ➔ Excluded `status@broadcast` in `saveMessagesBatchTx`, added 7-day `pruneOldRecords()`, and standardized JSDoc comments.
› ./plugins/owner/spamedit.js       ➔ NEW: Owner session edit stress-test command (`!spamedit` / `!testedit`) with `status`/`stop` and latency stats.
› ./utils/*.js & ./plugins/**/*.js  ➔ Standardized `@file` headers, JSDoc contracts, plugin 4-phase markers, and why-only inline comments across all 40 JS files (updated `getAppVersion()` fallback to `2.0.0` in `utils/logger.js`).
› README.md & CHANGELOG.md          ➔ Bumped version to `2.0.0`, updated `Node.js >= 20.6`, documented 24/7 hardening, LRU caches, `!spamedit`, and appended v2.0.0 release & stability hotfix notes.

✧ Metadata ✧

› Version : 2.0.0
› Engine  : @rexxhayanasi/elaina-baileys (github:rexxzyid/elaina-baileys @ v1.4.13)
› Storage : SQLite (WAL Mode)
› Author  : habNoir

> habNoir


---

## ✧ Marimo ── v2.0.5 ✧
› Group Voice Chat (`!playcall` / `!pc`) YouTube VoIP Engine, Silent Passive Voice Chat Auto-Join, Strict Cross-Group Concurrency Lock, Unlimited Group Member Support & Log/Cache Refinements

This release introduces live WhatsApp Group Voice Chat ("Berbincang Grup") music streaming via `!playcall` powered by `baileys-voip` and `node-datachannel`, passive detection to auto-join existing active group Voice Chats, strict cross-group locking, caller-prioritized unlimited group support, cleaner Baileys/libsignal terminal output, and non-blocking group subject warming for event logs.

✧ Detailed Technical Breakdown ✧

[+] 1. Group Voice Chat (`Berbincang Grup`) YouTube Audio Streaming (`utils/voipPlayer.js`, `plugins/tools/playcall.js`, `package.json`)
    › Silent Voice Chat Offer & Relay Transport (`utils/voipPlayer.js`):
      - Implemented `applyVoiceChatOfferTransform()` (`lightweight="1"` and `<silence reason="lightweight"/>`) and `normalizeVoiceChatGroupAck()` (UDP `<te2>` preference, `token_id`/`auth_token_id` fallback, and `<group_info>` attribute defaults across all `class="call"` ACKs/call stanzas including `offer`, `preaccept`, and `accept`).
      - Built a `node-datachannel`-backed ICE/UDP relay dialer (`createVoiceChatRelayDialer` + `buildRelayAnswerSdp`) and integrated `@rexxhayanasi/elaina-baileys/voip` (`CallManager`, `AudioPlayer`, `createAudioResource`) with `node-datachannel` (`^0.33.7`) in `package.json`.
      - Kept `utils/voipPlayer.js` and its internal VoIP logger completely silent (`level: 'silent'`) with no `[PlayCall]` console spam.
    › Full Queue & Controls Plugin (`plugins/tools/playcall.js`):
      - Added `!playcall` / `!pc` (`handler.group = true`) supporting YouTube URL playback, track queuing, `now`/`replace`, `add`/`queue`, `status`/`info`, `skip`/`next`, `mute`/`unmute`, and `stop`/`end`/`leave`.

[+] 2. Unlimited Group Size, Strict Cross-Group Lock & Active Voice Chat Auto-Join (`utils/voipPlayer.js`, `plugins/tools/playcall.js`, `index.js`)
    › Caller-Prioritized Unlimited Group Member Handling:
      - Removed group participant limits; `collectRemoteGroupTargets()` places the requester (`requestedByJid`) first among remote participants and passes up to `31` destinations to `manager.placeGroupCall(..., { group: groupJid })` so any group size with `>= 1` remote member is accepted cleanly.
    › Strict Cross-Group Concurrency Lock (`getPlayCallConflict`, `pendingCallStart`):
      - Enforced an immediate cross-group lock from the start of `!playcall` (before YouTube audio download) through active playback/teardown, rejecting any `playcall` command/subcommand from another group with `busy_other_group` and preventing duplicate same-group initialization races (`busy_same_group`).
    › Passive Voice Chat Observation & Auto-Join (`bindVoiceChatObserver`, `tryJoinExistingGroupVoiceChat`):
      - Bound `bindVoiceChatObserver(sock)` inside `index.js` to track incoming group Voice Chat `<offer group-jid="...">` stanzas and clear ended calls on `<terminate>`, `<reject>`, `missed`, and `endedElsewhere`.
      - When a group already has an active Voice Chat, `playYouTubeInGroupCall()` joins via `pendingEntry.call.accept()` (`action: 'joined'`) and falls back cleanly to creating a new session if the offer is stale.

[+] 3. Socket Noise Reduction & Non-Blocking Group Log Warming (`index.js`, `handler.js`)
    › Quiet Default Pino Level & Broadened Libsignal Filter (`index.js`):
      - Defaulted Baileys `pino` log level to `process.env.BAILEYS_LOG_LEVEL || 'silent'` and broadened `LIBSIGNAL_NOISE_PATTERNS` prefix matches (`Closing session`, `Opening session`, `Removing old closed session`).
    › Non-Blocking Event Log Group Subject Resolution (`handler.js`):
      - Added `getGroupForLog()` with `store.getGroupSubject()` lookup and a `5m` cooldown (`GROUP_SUBJECT_WARM_COOLDOWN_MS`) background warm-up via `resolveGroupMetadata()` for uncached groups.

✧ File Modification Matrix (v2.0.0 vs v2.0.5) ✧

› package.json & package-lock.json ➔ Bumped version from `2.0.0` to `2.0.5`; added `"node-datachannel": "^0.33.7"` (with `@rexxhayanasi/elaina-baileys` synced at commit `a063cdd` / `v1.4.13`).
› config.json, utils/logger.js & README.md ➔ Updated release version strings/fallbacks to `2.0.5`.
› index.js                          ➔ Wired `bindVoiceChatObserver(sock)`, broadened `LIBSIGNAL_NOISE_PATTERNS`, and set default Baileys `pino` level to `process.env.BAILEYS_LOG_LEVEL || 'silent'`.
› handler.js                        ➔ Added non-blocking `getGroupForLog()` with `5m` warm-up cooldown for group chat terminal logging.
› ./utils/voipPlayer.js             ➔ NEW: VoIP Group Voice Chat engine with YouTube audio downloader, WebSocket offer/ACK proxies, silent logger, unlimited member selector, strict `getPlayCallConflict` lock, and `bindVoiceChatObserver` auto-join.
› ./plugins/tools/playcall.js       ➔ NEW: Group `!playcall` / `!pc` music streaming plugin with queue controls, strict cross-group validation, and auto-join reporting.
› CHANGELOG.md                      ➔ Appended v2.0.5 technical release notes.

✧ Metadata ✧

› Version : 2.0.5
› Engine  : @rexxhayanasi/elaina-baileys (github:rexxzyid/elaina-baileys @ a063cdd / v1.4.13)
› Storage : SQLite (WAL Mode)
› Author  : habNoir

> habNoir


---

## ✧ Marimo ── v2.0.6 ✧
› Multi-Tier YouTube Fallback (`LOGIN_REQUIRED` Fix), Pre-Mastered `StreamType.Raw` VoIP Audio & Bufferbloat Control, Self-Healing Group Epoch Encryption, Active Voice Chat `411`/`412` Recovery & Pairing Stabilization (`516`/`401`)

This release hardens `!playcall` audio quality, multi-participant Voice Chat stability, datacenter YouTube downloads, active Voice Chat auto-join & `411`/`412` recovery, and Regular WhatsApp Pairing Code reliability (`516`/`401`).

✧ Detailed Technical Breakdown ✧

[+] 1. Multi-Tier YouTube Fallback & VoIP PCM Audio Mastering (`utils/voipPlayer.js`, `plugins/tools/playcall.js`)
    › Datacenter `LOGIN_REQUIRED` / HTML Rejection Bypass (`resolveAndDownloadYouTubeAudio`):
      - Added `ANDROID_VR` to `INNERTUBE_CLIENTS` alongside `ANDROID`/`IOS` and prevented recoverable playability failures (`LOGIN_REQUIRED`, `UNPLAYABLE`, HTTP errors) from aborting before fallback tiers execute.
      - Added `fetchYouTubeOembedMeta()` (`youtube.com/oembed`) for reliable track metadata and chained `fetchFallbackAudioCandidates()` (`apis.davidcyriltech.my.id/download/ytmp3` + `ytmp4`) plus optional local `yt-dlp` fallback (`YTDLP_PATH` / `YT_COOKIES_PATH`), rejecting HTML/JSON error pages early inside `downloadAudioStreamToFile()`.
    › Pre-Transcoded Anti-Clipping `StreamType.Raw` Audio (`transcodeAudioToVoipPcm`, `startTrackPlayback`):
      - Pre-transcodes downloaded tracks via `ffmpeg-static` into clean `16 kHz` mono `s16le` `.pcm` files with dynamic loudness normalization & anti-clipping headroom (`volume=0.78,highpass=f=55,lowpass=f=7600,dynaudnorm=f=150:g=15:p=0.85:m=6,alimiter=limit=0.88`, with minimal filter fallbacks), computing exact PCM duration before playback starts and streaming via `fs.createReadStream(..., { highWaterMark: 64 * 1024 })` (`StreamType.Raw`) with zero live FFmpeg CPU spikes.
    › DataChannel Bufferbloat & SDP Tuning (`createVoiceChatRelayDialer`, `buildRelayAnswerSdp`):
      - Reduced `RELAY_SHED_ALL_BYTES` from `120_000` to `24_000` bytes to prevent multi-second SCTP queue lag spikes when peers stutter, and aligned `a=max-message-size:1500`.

[+] 2. Multi-Participant Group Rekey Resilience & `411`/`412` Voice Chat Recovery (`utils/voipPlayer.js`, `plugins/tools/playcall.js`)
    › Resilient Group Epoch Key Rotation (`assertSessionsResilient`, `getUSyncDevicesResilient`, `warmGroupCallSessions`):
      - Wrapped `sock.assertSessions()` and `sock.getUSyncDevices()` with `8s` timeouts + per-JID `Promise.allSettled` fallbacks and added automatic single-retry forced session assertion inside `createVoiceChatSignalRepositoryProxy().encryptMessage()` so a single stale/laggy device never breaks `requireAll` group call rekeying.
      - Proactively warms group participant sessions in the background at call start/join, `participantJoin`, `rosterUpdate`, and `groupRekeyFailed`, and ensures `AudioPlayer` resumes cleanly across `skip`, `replace`, and state transitions via `ensureSessionPlayback()`.
    › Active Voice Chat Retention & `411`/`412` Precondition Recovery (`recordIncomingOfferNode`, `tryJoinExistingGroupVoiceChat`, `playYouTubeInGroupCall`):
      - Extended `extractOfferGroupJid()` to check `<group_info>` and `node.attrs.from`, stripped `offline` flags during `manager.ingest()` replay, added `resetCallManager()` replay when an existing `VoipEngine` already processed a `callId` before `!pc stop`, and separated `removePendingOnlyById()` from `removeObservedCallById()` so ring timeouts preserve `observedGroupOffers` for up to `6h` until `group_call_ended`.
      - Refreshes live `sock.groupMetadata(groupJid)` before placing offers instead of using 5-minute-cached metadata, awaits `pendingTeardownPromise` (`hangup()` race-guard), prioritizes `@lid` targets & requester aliases (`store.getAllAliases` / `getLid`), filters non-user/Meta-AI JIDs (`isValidGroupCallTargetJid`), rejects unsupported `isCommunityAnnounce` groups cleanly, pre-warms requester devices (`primaryTargets[0]`), retries `412` with `[primaryTargets[0]]`, and falls back to `phash`-tagged lightweight offers (`resolveGroupVoiceChatPhash`) on large groups (`> 31` participants).
      - Added distinct `411` and large-group `412` guidance in `plugins/tools/playcall.js`.

[+] 3. WhatsApp Regular & Android Companion Pairing Stabilization (`utils/companionPlatform.js`, `utils/pairingGuard.js`, `index.js`)
    › Accurate Companion Routing & Handshake Alignment:
      - Routed `WhatsApp Regular` accounts (and default unconfirmed detections) cleanly to `web` (`Chrome Desktop`) in `detectAccountProfile()` while preserving `smb_android` (`SMB Android Companion` with `!rvo`) for WhatsApp Business accounts, eliminating `516` -> `401` rejections on Regular accounts on first try.
      - Aligned `android` and `smb_android` browser tuples to `['Android', 'Chrome', '14.0.0']` (`getCompanionPlatformId` = `'1'`), kept `patchValidateConnectionSource()` emitting `webInfo` strictly for `smb_android` / `web` (preserving native `!payload.webInfo` for `android`), and ensured `bindPairingCodeGuard` awaits `waitForSocketOpen()` before sending fallback queries.
      - Added immediate credential flushing (`flushCredsNow()`) on `isNewLogin`, `cancelPendingCredsSave()` prior to `clearAuth()`, pre-open `516` loop detection (`preOpen516Count >= 2`), and automatic `android`/`smb_android` -> `web` Pairing Code failover in `index.js`.

✧ File Modification Matrix (v2.0.5 vs v2.0.6) ✧

› package.json, config.json, utils/logger.js & README.md ➔ Bumped release version from `2.0.5` to `2.0.6`.
› ./utils/voipPlayer.js             ➔ Added multi-tier YouTube fallback + `oEmbed` + HTML rejection, pre-transcoded `StreamType.Raw` `.pcm` mastering, `24_000` byte relay shed cap + `max-message-size:1500`, resilient `assertSessions`/`getUSyncDevices`/`encryptMessage` proxies + session pre-warming, `ensureSessionPlayback()`, offline-safe `observedGroupOffers` + `resetCallManager()`, live `groupMetadata` refresh, `pendingTeardownPromise` guard, and `412` single-requester retry.
› ./plugins/tools/playcall.js       ➔ Added distinct `411` and `412` Voice Chat diagnostics and `Tidak diketahui` duration fallback.
› ./utils/companionPlatform.js      ➔ Aligned `android`/`smb_android` browser tuples to `['Android', 'Chrome', '14.0.0']`, kept `webInfo` scoped cleanly to `smb_android` / `web`, and routed Regular accounts to stable `web` Pairing Code while keeping `smb_android` for Business.
› ./utils/pairingGuard.js           ➔ Awaited `sock.waitForSocketOpen()` before custom pairing requests when fallback guard triggers.
› index.js                          ➔ Flushed creds on `isNewLogin`, canceled pending debounced saves before `clearAuth()`, handled pre-open `516` restart/loop detection, added `android`/`smb_android` -> `web` Pairing Code failover, and logged resolved companion modes clearly.
› CHANGELOG.md                      ➔ Appended v2.0.6 release notes.

✧ Metadata ✧

› Version : 2.0.6
› Engine  : @rexxhayanasi/elaina-baileys (github:rexxzyid/elaina-baileys @ a063cdd / v1.4.13)
› Storage : SQLite (WAL Mode)
› Author  : habNoir

> habNoir
