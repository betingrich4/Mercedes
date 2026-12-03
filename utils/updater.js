import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import logger from './logger.js'
import { getConfig, invalidateConfigCache } from './myfunction.js'

const execFileAsync = promisify(execFile)

const DEFAULT_REPO = 'habNoir/marimo'
const DEFAULT_BRANCH = 'main'
const DEFAULT_MODE = 'safe'
const VALID_MODES = new Set(['safe', 'merge', 'core'])
const CHECK_CACHE_TTL_MS = 5 * 60 * 1000
const MAX_BACKUPS = 5
const FETCH_TIMEOUT_MS = 30_000
const DOWNLOAD_CONCURRENCY = 6

const BACKUP_ROOT_REL = '.marimo-backups'
const MANIFEST_REL = path.join('database', 'update-manifest.json')
const UPDATEIGNORE_REL = '.updateignore'

// Files/directories that the updater must NEVER overwrite or delete raw.
const HARD_PROTECTED_PREFIXES = [
  'database/',
  'data/',
  'node_modules/',
  '.git/',
  '.agents/',
  '.marimo-backups/'
]

const HARD_PROTECTED_EXACT = new Set([
  '.env',
  '.env.local',
  '.gitignore',
  '.updateignore',
  'package-lock.json',
  'plugins/owner/clonerow.js'
])

const CORE_FILE_EXACT = new Set([
  'index.js',
  'handler.js',
  'package.json',
  'config.json',
  'LICENSE',
  'CHANGELOG.md',
  'README.md'
])

const runtimeHooks = {
  setHotReloadSuspended: null,
  requestCoreRestart: null
}

let cachedCheck = null
let cachedCheckAt = 0
let updateInProgress = false

export function registerUpdaterRuntimeHooks(hooks = {}) {
  if (typeof hooks.setHotReloadSuspended === 'function') {
    runtimeHooks.setHotReloadSuspended = hooks.setHotReloadSuspended
  }
  if (typeof hooks.requestCoreRestart === 'function') {
    runtimeHooks.requestCoreRestart = hooks.requestCoreRestart
  }
}

export function normalizeRelPath(filePath) {
  return String(filePath || '')
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '')
    .trim()
}

export function getUpdateConfig(rootDir = process.cwd()) {
  let rawCfg = {}
  try {
    const cfgPath = path.resolve(rootDir, 'config.json')
    if (fs.existsSync(cfgPath)) {
      rawCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
    } else {
      rawCfg = getConfig() || {}
    }
  } catch {
    rawCfg = getConfig() || {}
  }

  const section = rawCfg.autoUpdate && typeof rawCfg.autoUpdate === 'object' ? rawCfg.autoUpdate : {}
  const mode = VALID_MODES.has(String(section.mode || '').toLowerCase())
    ? String(section.mode).toLowerCase()
    : DEFAULT_MODE

  const ignoreFiles = Array.isArray(section.ignoreFiles)
    ? section.ignoreFiles.map(normalizeRelPath).filter(Boolean)
    : ['config.json']

  const intervalHours = Number(section.checkIntervalHours)
  return {
    enabled: section.enabled !== false,
    autoApply: Boolean(section.autoApply),
    mode,
    repo: String(section.repo || DEFAULT_REPO).trim() || DEFAULT_REPO,
    branch: String(section.branch || DEFAULT_BRANCH).trim() || DEFAULT_BRANCH,
    checkIntervalHours: Number.isFinite(intervalHours) && intervalHours >= 1 ? intervalHours : 6,
    notifyOwner: section.notifyOwner !== false,
    ignoreFiles
  }
}

export function saveUpdateConfigPatch(patch = {}, rootDir = process.cwd()) {
  const cfgPath = path.resolve(rootDir, 'config.json')
  const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
  const current = getUpdateConfig(rootDir)
  raw.autoUpdate = {
    enabled: current.enabled,
    autoApply: current.autoApply,
    mode: current.mode,
    repo: current.repo,
    branch: current.branch,
    checkIntervalHours: current.checkIntervalHours,
    notifyOwner: current.notifyOwner,
    ignoreFiles: current.ignoreFiles,
    ...patch
  }
  fs.writeFileSync(cfgPath, JSON.stringify(raw, null, 2) + '\n', 'utf8')
  invalidateConfigCache()
  return raw.autoUpdate
}

export function readPackageMeta(rootDir = process.cwd()) {
  try {
    const pkgPath = path.resolve(rootDir, 'package.json')
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
    return {
      name: pkg.name || 'marimo',
      version: String(pkg.version || '0.0.0').trim(),
      dependencies: pkg.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {}
    }
  } catch {
    return { name: 'marimo', version: '0.0.0', dependencies: {} }
  }
}

export function compareSemver(a, b) {
  const parse = (v) =>
    String(v || '0.0.0')
      .replace(/^v/i, '')
      .split('-')[0]
      .split('.')
      .map((n) => parseInt(n, 10) || 0)
  const pa = parse(a)
  const pb = parse(b)
  const len = Math.max(pa.length, pb.length, 3)
  for (let i = 0; i < len; i++) {
    const da = pa[i] || 0
    const db = pb[i] || 0
    if (da > db) return 1
    if (da < db) return -1
  }
  return 0
}

/**
 * Computes Git's exact blob SHA-1 hash for a buffer, normalizing CRLF -> LF for text files
 * so Windows line endings never trigger false-positive recode detection.
 */
export function computeGitBlobSha(buffer, normalizeText = true) {
  let payload = Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer), 'utf8')
  if (normalizeText && !payload.includes(0)) {
    const text = payload.toString('utf8')
    if (text.includes('\r\n')) {
      payload = Buffer.from(text.replace(/\r\n/g, '\n'), 'utf8')
    }
  }
  const header = Buffer.from(`blob ${payload.length}\0`, 'utf8')
  return createHash('sha1').update(header).update(payload).digest('hex')
}

function isHardProtected(relPath) {
  const norm = normalizeRelPath(relPath)
  if (!norm) return true
  if (HARD_PROTECTED_EXACT.has(norm)) return true
  if (norm.startsWith('.env.')) return true
  for (const prefix of HARD_PROTECTED_PREFIXES) {
    if (norm.startsWith(prefix)) return true
  }
  return false
}

function isCoreFile(relPath) {
  const norm = normalizeRelPath(relPath)
  if (CORE_FILE_EXACT.has(norm)) return true
  if (norm.startsWith('utils/')) return true
  return false
}

function isRuntimeRestartFile(relPath) {
  const norm = normalizeRelPath(relPath)
  return norm === 'index.js' || norm === 'package.json' || (norm.startsWith('utils/') && norm.endsWith('.js'))
}

function globToRegex(pattern) {
  const norm = normalizeRelPath(pattern)
  const escaped = norm
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '::DOUBLE_STAR::')
    .replace(/\*/g, '[^/]*')
    .replace(/::DOUBLE_STAR::/g, '.*')
  return new RegExp(`^${escaped}$`, 'i')
}

export function loadUserIgnorePatterns(rootDir = process.cwd()) {
  const cfg = getUpdateConfig(rootDir)
  const patterns = new Set(cfg.ignoreFiles || [])
  const ignoreFilePath = path.resolve(rootDir, UPDATEIGNORE_REL)
  if (fs.existsSync(ignoreFilePath)) {
    try {
      const lines = fs.readFileSync(ignoreFilePath, 'utf8').split(/\r?\n/)
      for (const rawLine of lines) {
        const line = rawLine.trim()
        if (!line || line.startsWith('#')) continue
        patterns.add(normalizeRelPath(line))
      }
    } catch {}
  }
  return [...patterns]
}

export function isUserIgnoredPath(relPath, patterns) {
  const norm = normalizeRelPath(relPath)
  if (!norm || norm === 'config.json') return false // config.json is smart-merged separately
  for (const raw of patterns || []) {
    const p = normalizeRelPath(raw)
    if (!p || p === 'config.json') continue
    if (p.endsWith('/')) {
      if (norm.startsWith(p)) return true
      continue
    }
    if (p.includes('*')) {
      if (globToRegex(p).test(norm)) return true
      continue
    }
    if (norm === p || norm.startsWith(`${p}/`)) return true
  }
  return false
}

function readManifest(rootDir = process.cwd()) {
  const p = path.resolve(rootDir, MANIFEST_REL)
  if (!fs.existsSync(p)) return null
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'))
  } catch {
    return null
  }
}

function writeManifest(data, rootDir = process.cwd()) {
  const p = path.resolve(rootDir, MANIFEST_REL)
  const dir = path.dirname(p)
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(p, JSON.stringify(data, null, 2) + '\n', 'utf8')
}

async function runGit(args, rootDir = process.cwd(), timeoutMs = 10_000) {
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd: rootDir,
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024
    })
    return { ok: true, stdout: stdout.trim(), stderr: stderr.trim() }
  } catch (err) {
    return {
      ok: false,
      stdout: String(err.stdout || '').trim(),
      stderr: String(err.stderr || err.message || '').trim(),
      code: err.code
    }
  }
}

export async function getLocalGitState(rootDir = process.cwd()) {
  const gitDir = path.resolve(rootDir, '.git')
  if (!fs.existsSync(gitDir)) {
    return { isGitRepo: false, headSha: null, branch: null, dirtyFiles: new Set() }
  }
  const head = await runGit(['rev-parse', 'HEAD'], rootDir)
  if (!head.ok || !head.stdout) {
    return { isGitRepo: false, headSha: null, branch: null, dirtyFiles: new Set() }
  }
  const branchRes = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], rootDir)
  const statusRes = await runGit(['status', '--porcelain'], rootDir)
  const dirtyFiles = new Set()
  if (statusRes.ok && statusRes.stdout) {
    for (const line of statusRes.stdout.split(/\r?\n/)) {
      if (!line || line.length < 4) continue
      const code = line.slice(0, 2)
      if (code === '??') continue // untracked custom files are NOT recoded tracked files
      let filePart = line.slice(3).trim()
      if (filePart.includes(' -> ')) {
        filePart = filePart.split(' -> ').pop().trim()
      }
      filePart = filePart.replace(/^"|"$/g, '')
      dirtyFiles.add(normalizeRelPath(filePart))
    }
  }
  return {
    isGitRepo: true,
    headSha: head.stdout,
    branch: branchRes.ok ? branchRes.stdout : null,
    dirtyFiles
  }
}

async function fetchWithRetry(url, init, parseAs = 'json', attempts = 3, timeoutMs = FETCH_TIMEOUT_MS) {
  let lastErr = null
  for (let i = 0; i < attempts; i++) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const res = await fetch(url, { ...init, signal: controller.signal })
      if (!res.ok) {
        const err = new Error(
          parseAs === 'json'
            ? `GitHub API HTTP ${res.status} (${url})`
            : `Gagal mengunduh berkas (HTTP ${res.status})`
        )
        err.status = res.status
        // Do not retry deterministic 4xx (except 408/429).
        if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
          throw err
        }
        lastErr = err
      } else {
        return parseAs === 'json' ? await res.json() : Buffer.from(await res.arrayBuffer())
      }
    } catch (err) {
      if (err?.status >= 400 && err?.status < 500 && err?.status !== 408 && err?.status !== 429) {
        throw err
      }
      lastErr = err?.name === 'AbortError'
        ? new Error(`Koneksi ke GitHub timeout (${Math.round(timeoutMs / 1000)} detik).`)
        : err
    } finally {
      clearTimeout(timer)
    }
    if (i < attempts - 1) {
      await new Promise((r) => setTimeout(r, 600 * (i + 1)))
    }
  }
  throw lastErr || new Error('Gagal menghubungi server GitHub.')
}

async function fetchJson(url, opts = {}) {
  return await fetchWithRetry(
    url,
    {
      headers: {
        'User-Agent': 'Marimo-Base-Updater',
        Accept: 'application/vnd.github+json'
      }
    },
    'json',
    opts.attempts ?? 3,
    opts.timeoutMs ?? FETCH_TIMEOUT_MS
  )
}

async function fetchBufferRaw(url, opts = {}) {
  return await fetchWithRetry(
    url,
    { headers: { 'User-Agent': 'Marimo-Base-Updater' } },
    'buffer',
    opts.attempts ?? 3,
    opts.timeoutMs ?? FETCH_TIMEOUT_MS
  )
}

async function fetchRemoteTreeMap(repo, ref, opts = {}) {
  const treeRes = await fetchJson(
    `https://api.github.com/repos/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`,
    opts
  )
  const map = new Map()
  for (const item of treeRes?.tree || []) {
    if (item.type === 'blob' && item.path && item.sha) {
      map.set(normalizeRelPath(item.path), item.sha)
    }
  }
  return map
}

async function checkJsSyntax(absPath) {
  try {
    await execFileAsync(process.execPath, ['--check', absPath], { timeout: 10_000 })
    return { ok: true }
  } catch (err) {
    const detail = String(err.stderr || err.message || 'Syntax error')
      .trim()
      .split(/\r?\n/)
      .slice(0, 4)
      .join('\n')
    return { ok: false, error: detail }
  }
}

/**
 * Deep-merges ONLY missing keys from `remoteObj` into `localObj`, preserving every
 * existing user customization while keeping `botVersion` aligned with the updated release.
 */
export function smartMergeConfig(localObj, remoteObj, remoteVersion) {
  const addedKeys = []

  const mergeMissing = (target, source, prefix = '') => {
    if (!source || typeof source !== 'object' || Array.isArray(source)) return target
    const out = Array.isArray(target) ? [...target] : { ...(target || {}) }
    for (const key of Object.keys(source)) {
      const fullKey = prefix ? `${prefix}.${key}` : key
      if (!(key in out)) {
        out[key] = structuredClone(source[key])
        addedKeys.push(fullKey)
      } else if (
        out[key] &&
        source[key] &&
        typeof out[key] === 'object' &&
        typeof source[key] === 'object' &&
        !Array.isArray(out[key]) &&
        !Array.isArray(source[key])
      ) {
        out[key] = mergeMissing(out[key], source[key], fullKey)
      }
    }
    return out
  }

  const merged = mergeMissing(localObj || {}, remoteObj || {})
  if (remoteVersion && merged.botVersion !== remoteVersion) {
    merged.botVersion = remoteVersion
  }
  return { merged, addedKeys }
}

/**
 * Merges upstream package.json while preserving extra custom dependencies and scripts
 * that the user added in their own recode.
 */
export function smartMergePackageJson(localPkg, remotePkg) {
  const localDeps = { ...(localPkg?.dependencies || {}) }
  const remoteDeps = { ...(remotePkg?.dependencies || {}) }
  const mergedDeps = { ...localDeps }
  const changedDeps = []

  for (const [dep, remoteVer] of Object.entries(remoteDeps)) {
    if (localDeps[dep] !== remoteVer) {
      mergedDeps[dep] = remoteVer
      changedDeps.push(`${dep}@${remoteVer}`)
    }
  }

  const mergedScripts = {
    ...(remotePkg?.scripts || {}),
    ...(localPkg?.scripts || {})
  }

  const merged = {
    ...remotePkg,
    ...localPkg,
    version: remotePkg?.version || localPkg?.version,
    dependencies: mergedDeps,
    scripts: mergedScripts
  }

  return { merged, changedDeps, depsChanged: changedDeps.length > 0 }
}

async function resolveBaseBlobSha(relPath, { baseTreeMap, manifest, baseCommit, gitState, rootDir }) {
  if (baseTreeMap && baseTreeMap.has(relPath)) {
    return baseTreeMap.get(relPath)
  }
  if (manifest?.files && manifest.files[relPath]) {
    return manifest.files[relPath]
  }
  if (gitState?.isGitRepo && baseCommit) {
    const res = await runGit(['rev-parse', `${baseCommit}:${relPath}`], rootDir)
    if (res.ok && /^[0-9a-f]{40}$/i.test(res.stdout)) {
      return res.stdout
    }
  }
  return null
}

async function resolveBaseFileBuffer(relPath, { baseCommit, repo, gitState, rootDir }) {
  if (gitState?.isGitRepo && baseCommit) {
    try {
      const { stdout } = await execFileAsync('git', ['show', `${baseCommit}:${relPath}`], {
        cwd: rootDir,
        encoding: 'buffer',
        timeout: 10_000,
        maxBuffer: 8 * 1024 * 1024
      })
      return Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout)
    } catch {}
  }
  if (baseCommit && repo) {
    try {
      return await fetchBufferRaw(
        `https://raw.githubusercontent.com/${repo}/${baseCommit}/${encodeURI(relPath)}`
      )
    } catch {}
  }
  return null
}

async function attemptThreeWayMerge(localBuf, baseBuf, remoteBuf, rootDir) {
  if (!baseBuf) return { ok: false, reason: 'missing_base' }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marimo-merge-'))
  try {
    const localFile = path.join(tmpDir, 'local')
    const baseFile = path.join(tmpDir, 'base')
    const remoteFile = path.join(tmpDir, 'remote')
    const norm = (b) =>
      b.includes(0) ? b : Buffer.from(b.toString('utf8').replace(/\r\n/g, '\n'), 'utf8')
    fs.writeFileSync(localFile, norm(localBuf))
    fs.writeFileSync(baseFile, norm(baseBuf))
    fs.writeFileSync(remoteFile, norm(remoteBuf))

    try {
      const { stdout } = await execFileAsync(
        'git',
        ['merge-file', '-p', localFile, baseFile, remoteFile],
        { cwd: rootDir, encoding: 'buffer', timeout: 10_000, maxBuffer: 8 * 1024 * 1024 }
      )
      return { ok: true, merged: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout) }
    } catch (err) {
      // Exit code > 0 means overlapping conflict lines; never write conflict markers to live code.
      const conflictPreview = err.stdout
        ? Buffer.isBuffer(err.stdout)
          ? err.stdout
          : Buffer.from(err.stdout)
        : null
      return { ok: false, reason: 'conflict', conflictPreview }
    }
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    } catch {}
  }
}

/**
 * Checks local installation against upstream GitHub repository and classifies
 * every changed file into safe, config_merge, locked, recoded_conflict, or skipped_core_mode.
 */
export async function checkForUpdates(options = {}) {
  const rootDir = options.rootDir || process.cwd()
  const force = Boolean(options.force)
  const cfg = getUpdateConfig(rootDir)
  const effectiveMode = VALID_MODES.has(options.mode) ? options.mode : cfg.mode
  const netOpts = {
    attempts: Number.isInteger(options.attempts) && options.attempts >= 1 ? options.attempts : 3,
    timeoutMs: Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : FETCH_TIMEOUT_MS
  }

  if (!force && cachedCheck && Date.now() - cachedCheckAt < CHECK_CACHE_TTL_MS && cachedCheck.mode === effectiveMode) {
    return cachedCheck
  }

  const localPkg = readPackageMeta(rootDir)
  const gitState = await getLocalGitState(rootDir)
  const manifest = readManifest(rootDir)
  const userIgnorePatterns = loadUserIgnorePatterns(rootDir)

  const localCommit = manifest?.baseCommit || gitState.headSha || null
  const [branchCommit, remotePkgRaw] = await Promise.all([
    fetchJson(`https://api.github.com/repos/${cfg.repo}/commits/${encodeURIComponent(cfg.branch)}`, netOpts),
    fetchBufferRaw(`https://raw.githubusercontent.com/${cfg.repo}/${encodeURIComponent(cfg.branch)}/package.json`, netOpts)
  ])

  const remoteCommit = branchCommit?.sha || null
  const remoteCommitShort = remoteCommit ? remoteCommit.slice(0, 7) : 'unknown'
  const remoteCommitDate = branchCommit?.commit?.committer?.date || branchCommit?.commit?.author?.date || null
  const remoteCommitMessage = String(branchCommit?.commit?.message || '').split(/\r?\n/)[0].trim()
  const remotePkg = JSON.parse(remotePkgRaw.toString('utf8'))
  const remoteVersion = String(remotePkg.version || '0.0.0').trim()

  const semverCmp = compareSemver(remoteVersion, localPkg.version)
  let commitsAhead = []
  let upstreamFiles = []
  let baseCommitForDiff = localCommit
  let compareStatus = null

  if (localCommit && remoteCommit && localCommit !== remoteCommit) {
    try {
      const cmp = await fetchJson(
        `https://api.github.com/repos/${cfg.repo}/compare/${encodeURIComponent(localCommit)}...${encodeURIComponent(remoteCommit)}`,
        netOpts
      )
      compareStatus = cmp?.status || null
      // If user made local commits on their own fork, GitHub reports `diverged` and provides merge_base_commit!
      if (cmp?.merge_base_commit?.sha) {
        baseCommitForDiff = cmp.merge_base_commit.sha
      }
      commitsAhead = (cmp?.commits || []).map((c) => ({
        sha: String(c.sha || '').slice(0, 7),
        message: String(c.commit?.message || '').split(/\r?\n/)[0].trim(),
        date: c.commit?.author?.date || null
      }))
      upstreamFiles = (cmp?.files || []).map((f) => ({
        path: normalizeRelPath(f.filename),
        status: f.status || 'modified',
        previousPath: f.previous_filename ? normalizeRelPath(f.previous_filename) : null
      }))
    } catch {
      // Base commit not known on upstream (e.g. local custom commits on a fork).
      // Try local git merge-base against origin/upstream branch before falling back to full tree diff.
      baseCommitForDiff = null
      if (gitState.isGitRepo) {
        for (const ref of [`upstream/${cfg.branch}`, `origin/${cfg.branch}`]) {
          const mb = await runGit(['merge-base', 'HEAD', ref], rootDir)
          if (mb.ok && /^[0-9a-f]{40}$/i.test(mb.stdout)) {
            try {
              const cmp = await fetchJson(
                `https://api.github.com/repos/${cfg.repo}/compare/${encodeURIComponent(mb.stdout)}...${encodeURIComponent(remoteCommit)}`,
                netOpts
              )
              baseCommitForDiff = cmp?.merge_base_commit?.sha || mb.stdout
              compareStatus = cmp?.status || null
              commitsAhead = (cmp?.commits || []).map((c) => ({
                sha: String(c.sha || '').slice(0, 7),
                message: String(c.commit?.message || '').split(/\r?\n/)[0].trim(),
                date: c.commit?.author?.date || null
              }))
              upstreamFiles = (cmp?.files || []).map((f) => ({
                path: normalizeRelPath(f.filename),
                status: f.status || 'modified',
                previousPath: f.previous_filename ? normalizeRelPath(f.previous_filename) : null
              }))
              break
            } catch {}
          }
        }
      }
    }
  }

  const remoteTreeMap = await fetchRemoteTreeMap(cfg.repo, remoteCommit, netOpts)
  let baseTreeMap = null
  if (baseCommitForDiff && baseCommitForDiff !== remoteCommit) {
    try {
      baseTreeMap = await fetchRemoteTreeMap(cfg.repo, baseCommitForDiff, netOpts)
    } catch {
      baseTreeMap = null
    }
  }

  // If compare returned no file list (ZIP install or diverged local fork with unknown base commit),
  // inspect all non-protected files from the remote tree.
  if (upstreamFiles.length === 0 && (semverCmp > 0 || (localCommit && localCommit !== remoteCommit) || !localCommit)) {
    for (const relPath of remoteTreeMap.keys()) {
      if (isHardProtected(relPath)) continue
      upstreamFiles.push({ path: relPath, status: 'modified', previousPath: null })
    }
  }

  const plan = {
    safeUpdate: [],
    newFiles: [],
    configMerge: false,
    packageMerge: false,
    recodedConflicts: [],
    lockedFiles: [],
    skippedCoreMode: [],
    removableFiles: [],
    alreadyUpToDate: []
  }

  const seenPaths = new Set()
  for (const entry of upstreamFiles) {
    const relPath = normalizeRelPath(entry.path)
    if (!relPath || seenPaths.has(relPath)) continue
    seenPaths.add(relPath)

    if (isHardProtected(relPath)) continue

    if (relPath === 'config.json') {
      const absCfg = path.resolve(rootDir, 'config.json')
      const remoteSha = remoteTreeMap.get('config.json')
      if (fs.existsSync(absCfg)) {
        const localSha = computeGitBlobSha(fs.readFileSync(absCfg))
        if (localSha !== remoteSha) {
          plan.configMerge = true
        }
      } else {
        plan.newFiles.push(relPath)
      }
      continue
    }

    if (relPath === 'package.json') {
      const absPkg = path.resolve(rootDir, 'package.json')
      const remoteSha = remoteTreeMap.get('package.json')
      if (fs.existsSync(absPkg)) {
        const localSha = computeGitBlobSha(fs.readFileSync(absPkg))
        if (localSha !== remoteSha) {
          plan.packageMerge = true
        }
      }
      continue
    }

    if (isUserIgnoredPath(relPath, userIgnorePatterns)) {
      plan.lockedFiles.push(relPath)
      continue
    }

    if (effectiveMode === 'core' && !isCoreFile(relPath)) {
      plan.skippedCoreMode.push(relPath)
      continue
    }

    const absPath = path.resolve(rootDir, relPath)
    const existsLocally = fs.existsSync(absPath)

    if (entry.status === 'removed' || !remoteTreeMap.has(relPath)) {
      if (!existsLocally) continue
      const localSha = computeGitBlobSha(fs.readFileSync(absPath))
      const baseSha = await resolveBaseBlobSha(relPath, {
        baseTreeMap,
        manifest,
        baseCommit: baseCommitForDiff,
        gitState,
        rootDir
      })
      if (baseSha && localSha === baseSha && !gitState.dirtyFiles.has(relPath)) {
        plan.removableFiles.push(relPath)
      } else {
        // User recoded a file that upstream removed -> keep it safe!
        plan.recodedConflicts.push(relPath)
      }
      continue
    }

    const remoteSha = remoteTreeMap.get(relPath)
    if (!existsLocally) {
      plan.newFiles.push(relPath)
      continue
    }

    const localSha = computeGitBlobSha(fs.readFileSync(absPath))
    if (localSha === remoteSha) {
      plan.alreadyUpToDate.push(relPath)
      continue
    }

    // Determine whether the user recoded this file locally.
    const isDirty = gitState.dirtyFiles.has(relPath)
    const baseSha = await resolveBaseBlobSha(relPath, {
      baseTreeMap,
      manifest,
      baseCommit: baseCommitForDiff,
      gitState,
      rootDir
    })

    const matchesBase = Boolean(baseSha && localSha === baseSha)
    if (!isDirty && matchesBase) {
      plan.safeUpdate.push(relPath)
    } else {
      // Either dirty in git, or differs from base commit, or unknown base (ZIP recode safety!) -> treat as recoded!
      plan.recodedConflicts.push(relPath)
    }
  }

  const actionableCount =
    plan.safeUpdate.length +
    plan.newFiles.length +
    plan.removableFiles.length +
    (plan.configMerge ? 1 : 0) +
    (plan.packageMerge ? 1 : 0)

  const hasVersionUpdate = semverCmp > 0
  const hasCommitUpdate = Boolean(
    remoteCommit &&
      localCommit !== remoteCommit &&
      compareStatus !== 'behind' &&
      (commitsAhead.length > 0 || actionableCount > 0 || plan.recodedConflicts.length > 0)
  )
  const hasUpdate = hasVersionUpdate || hasCommitUpdate

  const result = {
    checkedAt: Date.now(),
    repo: cfg.repo,
    branch: cfg.branch,
    mode: effectiveMode,
    isGitRepo: gitState.isGitRepo,
    localVersion: localPkg.version,
    remoteVersion,
    localCommit,
    localCommitShort: localCommit ? localCommit.slice(0, 7) : 'non-git',
    remoteCommit,
    remoteCommitShort,
    remoteCommitDate,
    remoteCommitMessage,
    hasUpdate,
    hasVersionUpdate,
    semverCmp,
    baseCommitForDiff,
    commitsAhead,
    dirtyTrackedCount: gitState.dirtyFiles.size,
    plan,
    actionableCount,
    remoteTreeMap
  }

  cachedCheck = result
  cachedCheckAt = Date.now()
  return result
}

function pruneOldBackups(rootDir = process.cwd()) {
  const backupRoot = path.resolve(rootDir, BACKUP_ROOT_REL)
  if (!fs.existsSync(backupRoot)) return
  const dirs = fs
    .readdirSync(backupRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name.startsWith('backup-'))
    .map((d) => ({
      name: d.name,
      full: path.join(backupRoot, d.name),
      mtime: fs.statSync(path.join(backupRoot, d.name)).mtimeMs
    }))
    .sort((a, b) => b.mtime - a.mtime)

  for (const stale of dirs.slice(MAX_BACKUPS)) {
    try {
      fs.rmSync(stale.full, { recursive: true, force: true })
    } catch {}
  }
}

export function listBackups(rootDir = process.cwd()) {
  const backupRoot = path.resolve(rootDir, BACKUP_ROOT_REL)
  if (!fs.existsSync(backupRoot)) return []

  const items = []
  for (const entry of fs.readdirSync(backupRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith('backup-')) continue
    const metaPath = path.join(backupRoot, entry.name, 'backup-meta.json')
    if (!fs.existsSync(metaPath)) continue
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'))
      items.push({
        id: entry.name,
        ...meta
      })
    } catch {}
  }
  return items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
}

function copyFileToBackup(absSrc, backupFilesDir, relPath) {
  const dest = path.join(backupFilesDir, relPath)
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.copyFileSync(absSrc, dest)
}

async function restoreFromBackupDir(backupDir, meta, rootDir) {
  const filesDir = path.join(backupDir, 'files')
  for (const rel of meta.createdFiles || []) {
    const abs = path.resolve(rootDir, rel)
    try {
      if (fs.existsSync(abs)) fs.unlinkSync(abs)
    } catch {}
  }
  for (const rel of [...(meta.modifiedFiles || []), ...(meta.removedFiles || [])]) {
    const src = path.join(filesDir, rel)
    const dest = path.resolve(rootDir, rel)
    if (!fs.existsSync(src)) continue
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.copyFileSync(src, dest)
  }
  invalidateConfigCache()
}

/**
 * Safely applies upstream updates without destroying local recodes:
 * - Pre-stages all downloads in memory before touching disk
 * - Creates a full snapshot backup for 1-command rollback
 * - Smart-merges config.json & package.json (keeps user settings & custom dependencies)
 * - Skips recoded conflicts (safe mode) or 3-way merges non-overlapping edits (merge mode)
 * - Saves skipped upstream files into `.marimo-backups/<id>/pending/` for manual review
 * - Runs `node --check` on every updated JS file; auto-rolls back if any syntax check fails
 */
export async function applyUpdate(options = {}) {
  if (updateInProgress) {
    throw new Error('Proses pembaruan lain sedang berjalan. Tunggu hingga selesai.')
  }

  const rootDir = options.rootDir || process.cwd()
  const cfg = getUpdateConfig(rootDir)
  const mode = VALID_MODES.has(options.mode) ? options.mode : cfg.mode

  updateInProgress = true
  try {
    const check = await checkForUpdates({ force: true, mode, rootDir })
    const { plan, remoteCommit, remoteVersion, localVersion, localCommit, baseCommitForDiff } = check

    const candidateRecoded = mode === 'merge' ? [...plan.recodedConflicts] : []
    const totalCandidates =
      plan.safeUpdate.length +
      plan.newFiles.length +
      plan.removableFiles.length +
      candidateRecoded.length +
      (plan.configMerge ? 1 : 0) +
      (plan.packageMerge ? 1 : 0)

    if (!check.hasUpdate && totalCandidates === 0) {
      return {
        applied: false,
        upToDate: true,
        check,
        updatedFiles: [],
        mergedFiles: [],
        addedFiles: [],
        removedFiles: [],
        skippedRecoded: plan.recodedConflicts,
        lockedFiles: plan.lockedFiles,
        skippedCoreMode: plan.skippedCoreMode,
        configAddedKeys: [],
        changedDeps: [],
        needsRestart: false,
        backupId: null
      }
    }

    // Download all needed upstream files into memory BEFORE modifying a single file on disk.
    const toDownload = new Set([
      ...plan.safeUpdate,
      ...plan.newFiles,
      ...plan.recodedConflicts,
      ...(plan.configMerge ? ['config.json'] : []),
      ...(plan.packageMerge ? ['package.json'] : [])
    ])

    const downloaded = new Map()
    const downloadQueue = [...toDownload]
    const workers = Array.from(
      { length: Math.min(DOWNLOAD_CONCURRENCY, Math.max(1, downloadQueue.length)) },
      async () => {
        while (downloadQueue.length > 0) {
          const relPath = downloadQueue.shift()
          const rawUrl = `https://raw.githubusercontent.com/${cfg.repo}/${remoteCommit}/${encodeURI(relPath)}`
          downloaded.set(relPath, await fetchBufferRaw(rawUrl))
        }
      }
    )
    await Promise.all(workers)

    // Create backup snapshot
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
    const backupId = `backup-v${localVersion}-to-v${remoteVersion}-${stamp}`
    const backupDir = path.resolve(rootDir, BACKUP_ROOT_REL, backupId)
    const backupFilesDir = path.join(backupDir, 'files')
    const pendingDir = path.join(backupDir, 'pending')
    fs.mkdirSync(backupFilesDir, { recursive: true })

    const meta = {
      id: backupId,
      createdAt: Date.now(),
      mode,
      fromVersion: localVersion,
      toVersion: remoteVersion,
      fromCommit: localCommit,
      toCommit: remoteCommit,
      createdFiles: [],
      modifiedFiles: [],
      removedFiles: [],
      mergedFiles: [],
      skippedRecoded: []
    }

    const updatedFiles = []
    const mergedFiles = []
    const addedFiles = []
    const removedFiles = []
    const skippedRecoded = []
    let configAddedKeys = []
    let changedDeps = []
    let depsChanged = false
    const touchedJsFiles = []

    runtimeHooks.setHotReloadSuspended?.(true)
    try {
      // 1. Safe updates (unmodified tracked files)
      for (const relPath of plan.safeUpdate) {
        const abs = path.resolve(rootDir, relPath)
        if (fs.existsSync(abs)) {
          copyFileToBackup(abs, backupFilesDir, relPath)
          meta.modifiedFiles.push(relPath)
        } else {
          meta.createdFiles.push(relPath)
        }
        fs.mkdirSync(path.dirname(abs), { recursive: true })
        fs.writeFileSync(abs, downloaded.get(relPath))
        updatedFiles.push(relPath)
        if (relPath.endsWith('.js')) touchedJsFiles.push(abs)
      }

      // 2. Brand new upstream files
      for (const relPath of plan.newFiles) {
        const abs = path.resolve(rootDir, relPath)
        meta.createdFiles.push(relPath)
        fs.mkdirSync(path.dirname(abs), { recursive: true })
        fs.writeFileSync(abs, downloaded.get(relPath))
        addedFiles.push(relPath)
        if (relPath.endsWith('.js')) touchedJsFiles.push(abs)
      }

      // 3. Recoded files: either skip cleanly (safe/core) or attempt lossless 3-way merge (merge)
      for (const relPath of plan.recodedConflicts) {
        const abs = path.resolve(rootDir, relPath)
        const remoteBuf = downloaded.get(relPath)
        let resolvedByMerge = false

        if (mode === 'merge' && remoteBuf && fs.existsSync(abs)) {
          const localBuf = fs.readFileSync(abs)
          const baseBuf = await resolveBaseFileBuffer(relPath, {
            baseCommit: baseCommitForDiff,
            repo: cfg.repo,
            gitState: { isGitRepo: check.isGitRepo },
            rootDir
          })
          const mergeRes = await attemptThreeWayMerge(localBuf, baseBuf, remoteBuf, rootDir)
          if (mergeRes.ok && mergeRes.merged) {
            copyFileToBackup(abs, backupFilesDir, relPath)
            meta.modifiedFiles.push(relPath)
            fs.writeFileSync(abs, mergeRes.merged)
            // Verify syntax immediately on merged JS files; if broken, revert this file and save to pending.
            if (relPath.endsWith('.js')) {
              const syn = await checkJsSyntax(abs)
              if (!syn.ok) {
                fs.copyFileSync(path.join(backupFilesDir, relPath), abs)
                meta.modifiedFiles.pop()
              } else {
                resolvedByMerge = true
                mergedFiles.push(relPath)
                meta.mergedFiles.push(relPath)
                touchedJsFiles.push(abs)
              }
            } else {
              resolvedByMerge = true
              mergedFiles.push(relPath)
              meta.mergedFiles.push(relPath)
            }
          }
        }

        if (!resolvedByMerge) {
          skippedRecoded.push(relPath)
          meta.skippedRecoded.push(relPath)
          if (remoteBuf) {
            const pendingPath = path.join(pendingDir, relPath)
            fs.mkdirSync(path.dirname(pendingPath), { recursive: true })
            fs.writeFileSync(pendingPath, remoteBuf)
          }
        }
      }

      // 4. Removable files (ONLY unmodified files removed upstream)
      for (const relPath of plan.removableFiles) {
        const abs = path.resolve(rootDir, relPath)
        if (!fs.existsSync(abs)) continue
        copyFileToBackup(abs, backupFilesDir, relPath)
        meta.removedFiles.push(relPath)
        fs.unlinkSync(abs)
        removedFiles.push(relPath)
      }

      // 5. Smart-merge config.json (preserves 100% of user values)
      if (plan.configMerge && downloaded.has('config.json')) {
        const absCfg = path.resolve(rootDir, 'config.json')
        const localCfg = JSON.parse(fs.readFileSync(absCfg, 'utf8'))
        const remoteCfg = JSON.parse(downloaded.get('config.json').toString('utf8'))
        const { merged, addedKeys } = smartMergeConfig(localCfg, remoteCfg, remoteVersion)
        if (addedKeys.length > 0 || localCfg.botVersion !== remoteVersion) {
          copyFileToBackup(absCfg, backupFilesDir, 'config.json')
          meta.modifiedFiles.push('config.json')
          fs.writeFileSync(absCfg, JSON.stringify(merged, null, 2) + '\n', 'utf8')
          invalidateConfigCache()
          configAddedKeys = addedKeys
        }
      }

      // 6. Smart-merge package.json (preserves extra user dependencies)
      if (plan.packageMerge && downloaded.has('package.json')) {
        const absPkg = path.resolve(rootDir, 'package.json')
        const localPkg = JSON.parse(fs.readFileSync(absPkg, 'utf8'))
        const remotePkg = JSON.parse(downloaded.get('package.json').toString('utf8'))
        const pkgMerge = smartMergePackageJson(localPkg, remotePkg)
        copyFileToBackup(absPkg, backupFilesDir, 'package.json')
        meta.modifiedFiles.push('package.json')
        fs.writeFileSync(absPkg, JSON.stringify(pkgMerge.merged, null, 2) + '\n', 'utf8')
        changedDeps = pkgMerge.changedDeps
        depsChanged = pkgMerge.depsChanged
      }

      // 7. Syntax verification gate across all updated/added JS files
      for (const absJs of touchedJsFiles) {
        const syn = await checkJsSyntax(absJs)
        if (!syn.ok) {
          await restoreFromBackupDir(backupDir, meta, rootDir)
          throw new Error(
            `Validasi sintaks gagal pada ${path.relative(rootDir, absJs)}. Seluruh perubahan otomatis dikembalikan (rollback).\n${syn.error}`
          )
        }
      }

      // Save backup metadata & prune old snapshots
      fs.writeFileSync(path.join(backupDir, 'backup-meta.json'), JSON.stringify(meta, null, 2) + '\n', 'utf8')
      pruneOldBackups(rootDir)

      // 8. Install updated dependencies if package.json dependencies changed
      if (depsChanged) {
        const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm'
        try {
          await execFileAsync(npmCmd, ['install', '--no-audit', '--no-fund'], {
            cwd: rootDir,
            timeout: 180_000,
            maxBuffer: 8 * 1024 * 1024
          })
        } catch (npmErr) {
          await restoreFromBackupDir(backupDir, meta, rootDir)
          throw new Error(
            `Instalasi dependensi gagal (${npmErr?.message || npmErr}). Pembaruan otomatis dibatalkan dan file dikembalikan.`
          )
        }
      }

      // 9. Persist updated base manifest so future updates accurately detect recodes
      const existingManifest = readManifest(rootDir) || {}
      const manifestFiles = {}
      for (const [relPath, sha] of check.remoteTreeMap.entries()) {
        if (!isHardProtected(relPath)) {
          manifestFiles[relPath] = sha
        }
      }
      writeManifest(
        {
          ...existingManifest,
          baseVersion: remoteVersion,
          baseCommit: remoteCommit,
          updatedAt: Date.now(),
          lastBackupId: backupId,
          lastNotifiedCommit: remoteCommit,
          files: manifestFiles
        },
        rootDir
      )

      // Invalidate check cache
      cachedCheck = null
      cachedCheckAt = 0

      const allApplied = [...updatedFiles, ...mergedFiles, ...addedFiles, ...removedFiles]
      const needsRestart =
        depsChanged ||
        plan.packageMerge ||
        allApplied.some((f) => isRuntimeRestartFile(f))

      return {
        applied: true,
        upToDate: false,
        check,
        mode,
        fromVersion: localVersion,
        toVersion: remoteVersion,
        fromCommit: check.localCommitShort,
        toCommit: check.remoteCommitShort,
        updatedFiles,
        mergedFiles,
        addedFiles,
        removedFiles,
        skippedRecoded,
        lockedFiles: plan.lockedFiles,
        skippedCoreMode: plan.skippedCoreMode,
        configAddedKeys,
        changedDeps,
        depsChanged,
        needsRestart,
        backupId,
        pendingDirRel: skippedRecoded.length > 0 ? path.join(BACKUP_ROOT_REL, backupId, 'pending').replace(/\\/g, '/') : null
      }
    } finally {
      runtimeHooks.setHotReloadSuspended?.(false)
    }
  } finally {
    updateInProgress = false
  }
}

export async function rollbackUpdate(backupId = null, rootDir = process.cwd()) {
  if (updateInProgress) {
    throw new Error('Tidak dapat melakukan rollback saat pembaruan sedang berjalan.')
  }

  const backups = listBackups(rootDir)
  if (backups.length === 0) {
    throw new Error('Belum ada backup pembaruan yang tersedia untuk dikembalikan.')
  }

  const target = backupId
    ? backups.find((b) => b.id === backupId || b.id.includes(backupId))
    : backups[0]

  if (!target) {
    throw new Error(`Backup dengan ID \`${backupId}\` tidak ditemukan.`)
  }

  const backupDir = path.resolve(rootDir, BACKUP_ROOT_REL, target.id)
  updateInProgress = true
  runtimeHooks.setHotReloadSuspended?.(true)
  try {
    await restoreFromBackupDir(backupDir, target, rootDir)

    const existingManifest = readManifest(rootDir) || {}
    writeManifest(
      {
        ...existingManifest,
        baseVersion: target.fromVersion || readPackageMeta(rootDir).version,
        baseCommit: target.fromCommit || existingManifest.baseCommit || null,
        rolledBackAt: Date.now(),
        rolledBackFromBackup: target.id
      },
      rootDir
    )

    cachedCheck = null
    cachedCheckAt = 0

    const restoredAll = [
      ...(target.modifiedFiles || []),
      ...(target.removedFiles || []),
      ...(target.createdFiles || [])
    ]
    const needsRestart = restoredAll.some((f) => isRuntimeRestartFile(f))

    return {
      backupId: target.id,
      restoredVersion: target.fromVersion || readPackageMeta(rootDir).version,
      modifiedCount: (target.modifiedFiles || []).length,
      removedRestoredCount: (target.removedFiles || []).length,
      createdDeletedCount: (target.createdFiles || []).length,
      needsRestart
    }
  } finally {
    runtimeHooks.setHotReloadSuspended?.(false)
    updateInProgress = false
  }
}

export function scheduleGracefulRestart(delayMs = 1800) {
  if (typeof runtimeHooks.requestCoreRestart !== 'function') return false
  const timer = setTimeout(() => {
    void runtimeHooks.requestCoreRestart()
  }, delayMs)
  timer.unref?.()
  return true
}

async function sendOwnerUpdateMessage(getSock, text) {
  const sock = typeof getSock === 'function' ? getSock() : null
  if (!sock?.user?.id) return false
  const cfg = getConfig()
  const owners = Array.isArray(cfg?.ownerNumbers) ? cfg.ownerNumbers : []
  if (owners.length === 0) return false
  let sent = false
  for (const raw of owners) {
    const digits = String(raw || '').replace(/[^0-9]/g, '')
    if (!digits) continue
    try {
      await sock.sendMessage(`${digits}@s.whatsapp.net`, { text })
      sent = true
    } catch {}
  }
  return sent
}

function buildUpdateAvailableOwnerText(info, cfg) {
  const prefix = getConfig()?.prefix?.single || '!'
  const commitLines = info.commitsAhead
    .slice(0, 5)
    .map((c) => `- \`${c.sha}\` ${c.message}`)
    .join('\n')
  return (
    `*Pembaruan Base Tersedia*\n\n` +
    `- Versi Lokal : \`v${info.localVersion}\` (\`${info.localCommitShort}\`)\n` +
    `- Versi Terbaru : \`v${info.remoteVersion}\` (\`${info.remoteCommitShort}\`)\n` +
    `- Mode Aktif : \`${cfg.mode}\`\n` +
    `- Aman Diperbarui : \`${info.plan.safeUpdate.length + info.plan.newFiles.length}\` berkas\n` +
    `- Recode Terdeteksi : \`${info.plan.recodedConflicts.length}\` berkas (akan dilindungi)\n` +
    (commitLines ? `\n*Perubahan Terbaru:*\n${commitLines}\n` : '') +
    `\n*Perintah:*\n` +
    `- Cek detail : \`${prefix}update check\`\n` +
    `- Terapkan aman : \`${prefix}update apply\``
  )
}

/**
 * Runs a blocking startup version check BEFORE showing authentication / pairing prompts.
 * Uses a fast fail-safe timeout (8s, 1 attempt) so offline boots never stall.
 * If `autoApply: true` updates core files, triggers a graceful restart immediately so
 * authentication proceeds on the updated runtime.
 */
export async function runStartupVersionCheck({ rootDir = process.cwd(), timeoutMs = 8000 } = {}) {
  const cfg = getUpdateConfig(rootDir)
  if (!cfg.enabled) {
    return { checked: false, hasUpdate: false, restarting: false, info: null }
  }

  logger.process('Checking base version against upstream repository...')
  try {
    const info = await checkForUpdates({
      force: true,
      mode: cfg.mode,
      rootDir,
      attempts: 1,
      timeoutMs
    })

    if (!info.hasUpdate) {
      logger.success(
        `Version Check ➜ Marimo v${info.localVersion} (${info.localCommitShort}) is up to date.\n`
      )
      return { checked: true, hasUpdate: false, restarting: false, info }
    }

    const recodeNote = info.plan.recodedConflicts.length > 0
      ? ` (${info.plan.recodedConflicts.length} recoded file(s) protected)`
      : ''
    logger.warn(
      `Update Available ➜ v${info.localVersion} (${info.localCommitShort}) -> v${info.remoteVersion} (${info.remoteCommitShort})${recodeNote}`
    )

    if (cfg.autoApply) {
      logger.process(`Auto-Update (${cfg.mode} mode) ➜ Applying safe update before authentication...`)
      const res = await applyUpdate({ mode: cfg.mode, rootDir })
      if (res.applied) {
        logger.success(
          `Auto-Update complete: v${res.fromVersion} -> v${res.toVersion} ` +
            `(updated=${res.updatedFiles.length}, merged=${res.mergedFiles.length}, added=${res.addedFiles.length}, protected=${res.skippedRecoded.length})`
        )
        if (res.needsRestart && typeof runtimeHooks.requestCoreRestart === 'function') {
          logger.process('Restarting cleanly onto updated runtime before authentication...')
          await runtimeHooks.requestCoreRestart()
          return { checked: true, hasUpdate: true, restarting: true, info, applied: res }
        }
        return { checked: true, hasUpdate: false, restarting: false, info, applied: res }
      }
    } else {
      const prefix = getConfig()?.prefix?.single || '!'
      logger.info(`Run "${prefix}update apply" after connecting to apply the safe update.\n`)
    }

    return { checked: true, hasUpdate: true, restarting: false, info }
  } catch (err) {
    logger.warn(`Version Check skipped (${err?.message || 'offline'}).\n`)
    return { checked: false, hasUpdate: false, restarting: false, info: null, error: err }
  }
}

/**
 * Starts the periodic background version check watcher (plus deferred owner WhatsApp notification
 * if the startup check detected an update before the socket was connected).
 */
export function startUpdateWatcher({
  getSock,
  rootDir = process.cwd(),
  skipInitialCheck = false,
  initialUpdateInfo = null
} = {}) {
  let stopped = false
  let initialTimer = null
  let periodicInterval = null
  let pendingStartupInfo = initialUpdateInfo?.hasUpdate ? initialUpdateInfo : null

  const notifyOwners = (text) => sendOwnerUpdateMessage(getSock, text)

  const notifyUpdateAvailableOnce = async (info, cfg) => {
    if (!info?.hasUpdate || !cfg.notifyOwner) return false
    const manifest = readManifest(rootDir) || {}
    if (manifest.lastNotifiedCommit === info.remoteCommit) return false
    const delivered = await notifyOwners(buildUpdateAvailableOwnerText(info, cfg))
    if (delivered) {
      writeManifest(
        {
          ...manifest,
          lastNotifiedCommit: info.remoteCommit,
          lastCheckedAt: Date.now()
        },
        rootDir
      )
    }
    return delivered
  }

  const runCheckCycle = async (trigger = 'scheduled') => {
    if (stopped || updateInProgress) return
    const cfg = getUpdateConfig(rootDir)
    if (!cfg.enabled) return

    try {
      const info = await checkForUpdates({ force: true, mode: cfg.mode, rootDir })
      if (!info.hasUpdate) {
        if (trigger === 'startup') {
          logger.info(
            `Version Check ➜ Marimo v${info.localVersion} (${info.localCommitShort}) is up to date.`
          )
        }
        return
      }

      const recodeNote = info.plan.recodedConflicts.length > 0
        ? ` (${info.plan.recodedConflicts.length} recoded file(s) protected)`
        : ''
      logger.warn(
        `Update Available ➜ v${info.localVersion} (${info.localCommitShort}) -> v${info.remoteVersion} (${info.remoteCommitShort})${recodeNote}`
      )

      if (cfg.autoApply) {
        logger.process(`Auto-Update (${cfg.mode} mode) ➜ Applying safe update...`)
        const res = await applyUpdate({ mode: cfg.mode, rootDir })
        if (res.applied) {
          logger.success(
            `Auto-Update complete: v${res.fromVersion} -> v${res.toVersion} ` +
              `(updated=${res.updatedFiles.length}, merged=${res.mergedFiles.length}, added=${res.addedFiles.length}, protected=${res.skippedRecoded.length})`
          )
          if (cfg.notifyOwner) {
            const lines = [
              `*Auto-Update Berhasil*`,
              ``,
              `- Versi : \`v${res.fromVersion}\` -> \`v${res.toVersion}\``,
              `- Commit : \`${res.fromCommit}\` -> \`${res.toCommit}\``,
              `- Mode : \`${res.mode}\``,
              `- Diperbarui : \`${res.updatedFiles.length}\` berkas`,
              `- Digabung 3-arah : \`${res.mergedFiles.length}\` berkas`,
              `- Baru : \`${res.addedFiles.length}\` berkas`,
              `- Recode Dilindungi : \`${res.skippedRecoded.length}\` berkas`,
              `- Backup : \`${res.backupId}\``
            ]
            if (res.pendingDirRel) {
              lines.push(`- Salinan Upstream : \`${res.pendingDirRel}\``)
            }
            if (res.needsRestart) {
              lines.push(``, `Bot akan restart otomatis untuk menerapkan pembaruan inti.`)
            }
            await notifyOwners(lines.join('\n'))
          }
          if (res.needsRestart) {
            scheduleGracefulRestart(2000)
          }
        }
        return
      }

      await notifyUpdateAvailableOnce(info, cfg)
    } catch (err) {
      if (trigger === 'startup') {
        logger.warn(`Version Check skipped (${err?.message || 'offline'}).`)
      }
    }
  }

  const cfg = getUpdateConfig(rootDir)
  if (cfg.enabled) {
    if (!skipInitialCheck) {
      initialTimer = setTimeout(() => {
        void runCheckCycle('startup')
      }, 8000)
      initialTimer.unref?.()
    }

    const intervalMs = cfg.checkIntervalHours * 60 * 60 * 1000
    periodicInterval = setInterval(() => {
      void runCheckCycle('scheduled')
    }, intervalMs)
    periodicInterval.unref?.()
  }

  const stop = () => {
    stopped = true
    if (initialTimer) clearTimeout(initialTimer)
    if (periodicInterval) clearInterval(periodicInterval)
  }

  stop.onSocketConnected = () => {
    if (stopped || !pendingStartupInfo) return
    const info = pendingStartupInfo
    pendingStartupInfo = null
    const liveCfg = getUpdateConfig(rootDir)
    if (!liveCfg.enabled || !liveCfg.notifyOwner) return
    void notifyUpdateAvailableOnce(info, liveCfg).catch(() => {})
  }

  return stop
}
