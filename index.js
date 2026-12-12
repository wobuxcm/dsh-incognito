/**
 * dsh-incognito — per-session incognito mode for DeepSeek Harness.
 *
 * Three independent switches, resolved per session id:
 *   injectMemory  — inject saved memory context and allow memory recall tools
 *   writeMemory   — report prompts, replies and tool calls to the memory daemon
 *   burnAfterRead — delete this session's on-disk records when it ends
 *
 * The AgentMemory integration plugin (`agentmemory-hooks`) reads the same state
 * through `globalThis.__DSH_INCOGNITO__`, so this plugin and that integration
 * stay decoupled: nothing here imports the other package.
 *
 * @module dsh-incognito
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { appendFile, copyFile, lstat, mkdir, open, readdir, readFile, realpath, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { homedir } from 'node:os'
import * as zlib from 'node:zlib'

export const name = 'incognito'

/** The command registry is the only service this plugin requires. */
export const inject = ['commands']

/** The memory tools governed by each switch (matched both bare and MCP-prefixed). */
const RECALL_TOOLS = new Set([
  'memory_recall',
  'memory_smart_search',
  'memory_lesson_recall',
  'memory_sessions',
])
const WRITE_TOOLS = new Set([
  'memory_save',
  'memory_lesson_save',
  'memory_consolidate',
  'memory_reflect',
])

/** Strip DSH's `mcp__<serverName>__` prefix (even when serverName contains `_`). */
function rawToolName(name) {
  if (typeof name !== 'string' || !name) return ''
  if (name.startsWith('mcp__')) {
    const sepIndex = name.lastIndexOf('__')
    if (sepIndex > 4) return name.slice(sepIndex + 2)
  }
  return name
}

const SHELL_OR_NET_TOOL = /(?:^|[_-])(?:bash|sh|shell|cmd|powershell|pwsh|terminal|exec|run_command|fetch|http|curl|web_fetch|request)$/iu
const DIRECT_AGENTMEMORY_RE = /(?:(?:127\.0\.0\.1|localhost|\[::1\]):3111\b|\bagentmemory\b)/iu

function serializeToolInput(rawInput) {
  if (typeof rawInput === 'string') return rawInput
  if (rawInput == null) return ''
  try {
    return JSON.stringify(rawInput)
  } catch {
    return String(rawInput)
  }
}

function isMemoryToolDenied(entry, rawName, rawInput) {
  const tool = rawToolName(rawName)
  if (!tool) return undefined
  if (entry.injectMemory !== true && RECALL_TOOLS.has(tool)) {
    return '无痕模式已关闭记忆带入：本会话不检索长期记忆。'
  }
  if (entry.writeMemory !== true && WRITE_TOOLS.has(tool)) {
    return '无痕模式已关闭记忆写入：本会话不写入共享记忆。'
  }
  // Fail closed for any unknown `memory_*` tool when either memory switch is off.
  if (tool.startsWith('memory_') && !RECALL_TOOLS.has(tool) && !WRITE_TOOLS.has(tool)) {
    if (entry.writeMemory !== true) {
      return `无痕模式已关闭记忆写入：已默认拦截未知记忆工具 ${tool}。`
    }
    if (entry.injectMemory !== true) {
      return `无痕模式已关闭记忆带入：已默认拦截未知记忆工具 ${tool}。`
    }
  }
  // Best-effort guard: block shell / HTTP tools attempting direct access to AgentMemory daemon or CLI.
  if ((entry.writeMemory !== true || entry.injectMemory !== true) && SHELL_OR_NET_TOOL.test(tool)) {
    const serialized = serializeToolInput(rawInput)
    if (serialized && DIRECT_AGENTMEMORY_RE.test(serialized)) {
      return '无痕模式已拦截可能直连 AgentMemory 服务或 CLI 的命令/请求。'
    }
  }
  return undefined
}

/** Recommended first-run default: no memory in, no memory out, burn on exit. */
const DEFAULTS = Object.freeze({
  injectMemory: false,
  writeMemory: false,
  burnAfterRead: true,
})

const SWITCHES = Object.keys(DEFAULTS)

const USAGE = [
  '用法：',
  '  /incognito                 交互选择本次三个开关',
  '  /incognito on              按已保存的默认组合开启',
  '  /incognito on inject=on write=off burn=on   临时指定',
  '  /incognito status          查看当前会话的无痕状态',
  '  /incognito off             退出无痕（阅后即焚开启时需确认）',
  '  /incognito off confirm     确认退出无痕并永久删除整场会话（含开启前历史）',
  '  /incognito off burn=off    仅退出无痕并保留本会话本地记录',
  '  /incognito burn            把本会话标记为结束时焚毁',
  '  /incognito burn now        立即焚毁本会话的本地记录',
  '  /incognito default         查看已保存的默认组合',
  '  /incognito default inject=on write=off burn=on   修改默认组合',
  '  /incognito logs            查看本机焚毁审计日志',
].join('\n')

// ---------------------------------------------------------------------------
// Locations
// ---------------------------------------------------------------------------

/** Resolve the DSH home exactly like the runtime does (`DSH_HOME`, else `~/.dsh`). */
function dshHome() {
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim()) return resolve(fromEnv.trim())
  return join(homedir(), '.dsh')
}

const configPath = () => join(dshHome(), 'incognito.config.json')
const stateDir = () => join(dshHome(), 'dsh-incognito')
const auditPath = () => join(stateDir(), 'burn.log')
const sessionsStatePath = () => join(stateDir(), 'sessions.json')
const sessionsRoot = () => resolve(join(dshHome(), 'sessions'))
const projCachePath = id => join(dshHome(), 'storages', 'session_projcache', 'sessions', `${id}.json`)
const overviewCachePath = () => join(dshHome(), 'storages', 'dsh-context', 'overview-cache.v1.json')
const attachmentsDir = () => join(dshHome(), 'cache', 'attachments')

// ---------------------------------------------------------------------------
// Shared per-session state (read by the AgentMemory integration)
// ---------------------------------------------------------------------------

const REGISTRY_KEY = '__DSH_INCOGNITO__'

/**
 * The single shared state channel. A `Map` keyed by session id keeps lookups
 * prototype-safe, and the small method surface lets the integration read it
 * without depending on this package.
 */
function registry() {
  const existing = globalThis[REGISTRY_KEY]
  if (existing instanceof Map) {
    // Tolerate the plain-Map form another writer may have installed.
    const wrapped = { version: 1, map: existing }
    globalThis[REGISTRY_KEY] = wrapped
    return withAccessors(wrapped)
  }
  if (existing && existing.map instanceof Map) return withAccessors(existing)
  const created = withAccessors({ version: 1, map: new Map() })
  globalThis[REGISTRY_KEY] = created
  return created
}

function withAccessors(state) {
  state.get ??= id => state.map.get(id)
  state.set ??= (id, value) => {
    state.map.set(id, value)
    return value
  }
  state.delete ??= id => state.map.delete(id)
  state.is ??= id => state.map.has(id)
  if (!(state.burned instanceof Set)) state.burned = new Set()
  return state
}

function entryFor(id) {
  if (!id) return undefined
  const value = registry().map.get(id)
  return value && typeof value === 'object' ? value : undefined
}

// ---------------------------------------------------------------------------
// Default mode persistence
// ---------------------------------------------------------------------------

function coerceMode(raw) {
  const mode = { ...DEFAULTS }
  if (raw && typeof raw === 'object') {
    for (const key of SWITCHES) {
      if (typeof raw[key] === 'boolean') mode[key] = raw[key]
    }
  }
  return mode
}

function coerceConfig(raw) {
  return {
    ...coerceMode(raw),
    autoEnableNewSessions: typeof raw?.autoEnableNewSessions === 'boolean' ? raw.autoEnableNewSessions : false,
  }
}

const MAX_BURNED_IDS = 1000

function markBurned(id) {
  if (!id) return
  const set = registry().burned
  if (set.has(id)) set.delete(id)
  set.add(id)
  if (set.size > MAX_BURNED_IDS) {
    for (const oldest of set) {
      if (set.size <= MAX_BURNED_IDS) break
      if (pendingSpoolPurges.has(oldest)) continue
      set.delete(oldest)
    }
  }
}

let configWarning = null

function formatConfigWarning(warn = configWarning) {
  if (!warn) return ''
  return `警告：配置文件 incognito.config.json 解析失败（${warn.error}），当前已临时回退为内置默认组合（关/关/开，自动开启=关）。请修复文件或运行 /incognito default 重新保存。`
}

function readConfigSync() {
  try {
    const raw = JSON.parse(readFileSync(configPath(), 'utf8'))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      configWarning = { code: 'config-corrupt', error: 'invalid-root-structure', path: configPath() }
      return coerceConfig(null)
    }
    configWarning = null
    return coerceConfig(raw)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      configWarning = null
    } else {
      configWarning = { code: 'config-corrupt', error: String(error?.code ?? error?.message ?? error), path: configPath() }
    }
    return coerceConfig(null)
  }
}

async function readConfig() {
  try {
    const raw = JSON.parse(await readFile(configPath(), 'utf8'))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      configWarning = { code: 'config-corrupt', error: 'invalid-root-structure', path: configPath() }
      return coerceConfig(null)
    }
    configWarning = null
    return coerceConfig(raw)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      configWarning = null
    } else {
      configWarning = { code: 'config-corrupt', error: String(error?.code ?? error?.message ?? error), path: configPath() }
    }
    return coerceConfig(null)
  }
}

async function readDefaultMode() {
  return coerceMode(await readConfig())
}

function syncRegistryConfig(cfg) {
  const reg = registry()
  reg.autoEnable = Boolean(cfg.autoEnableNewSessions)
  reg.defaultMode = coerceMode(cfg)
}

let processBootTime = Date.now()
let processBootId = randomUUID()
let hydrateWarning = null

function isOwnerAlive(ownerPid, ownerBootId) {
  if (typeof ownerPid !== 'number' || !Number.isInteger(ownerPid) || ownerPid <= 0) return false
  if (ownerPid === process.pid) {
    return typeof ownerBootId === 'string' && ownerBootId === processBootId
  }
  try {
    process.kill(ownerPid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function formatHydrateWarning(warn = hydrateWarning) {
  if (!warn) return ''
  const backupNote = warn.backupPath ? `（损坏文件已备份至 ${warn.backupPath}）` : ''
  return `警告：启动加载 sessions.json 失败（${warn.error}），此前保存的无痕会话状态可能已丢失${backupNote}。请核对并重新开启需要保护的无痕会话。`
}

function consumeCommandHydrateWarning() {
  if (!hydrateWarning || hydrateWarning.shownInCommand) return ''
  hydrateWarning.shownInCommand = true
  return formatHydrateWarning(hydrateWarning)
}

const pendingBurns = new Map()
const retryTimers = new Map()
const pendingSpoolPurges = new Map()
const spoolRetryTimers = new Map()
const dirtySessions = new Map()
const deletedSessions = new Map()
const dirtyPendingBurns = new Map()
const deletedPendingBurns = new Map()
const dirtySpoolPurges = new Map()
const deletedSpoolPurges = new Map()
const MAX_BURN_RETRIES = 6
const BASE_BURN_RETRY_MS = 30_000
const MAX_SPOOL_RETRIES = 6
const BASE_SPOOL_RETRY_MS = 1_500
const STATE_LOCK_STALE_MS = 15_000
const STATE_LOCK_TIMEOUT_MS = 2_000
let stateWriteChain = Promise.resolve()

function setOwnedSession(id, entry) {
  const now = Date.now()
  const stamped = {
    ...entry,
    ownerPid: process.pid,
    ownerBootId: processBootId,
    updatedAt: now,
  }
  registry().map.set(id, stamped)
  dirtySessions.set(id, now)
  deletedSessions.delete(id)
  return stamped
}

function removeSessionState(id) {
  const now = Date.now()
  registry().map.delete(id)
  dirtySessions.delete(id)
  deletedSessions.set(id, now)
}

function setOwnedPendingBurn(id, record) {
  const now = Date.now()
  const stamped = {
    ...record,
    id,
    ownerPid: process.pid,
    ownerBootId: processBootId,
    updatedAt: now,
  }
  pendingBurns.set(id, stamped)
  dirtyPendingBurns.set(id, now)
  deletedPendingBurns.delete(id)
  return stamped
}

function removePendingBurnState(id) {
  const now = Date.now()
  pendingBurns.delete(id)
  dirtyPendingBurns.delete(id)
  deletedPendingBurns.set(id, now)
}

function setOwnedSpoolPurge(id) {
  const now = Date.now()
  pendingSpoolPurges.set(id, now)
  dirtySpoolPurges.set(id, now)
  deletedSpoolPurges.delete(id)
}

function removeSpoolPurgeState(id) {
  const now = Date.now()
  pendingSpoolPurges.delete(id)
  dirtySpoolPurges.delete(id)
  deletedSpoolPurges.set(id, now)
}

function clearRetryTimer(id) {
  const timer = retryTimers.get(id)
  if (timer) {
    clearTimeout(timer)
    retryTimers.delete(id)
  }
}

function clearSpoolRetryTimer(id) {
  const timer = spoolRetryTimers.get(id)
  if (timer) {
    clearTimeout(timer)
    spoolRetryTimers.delete(id)
  }
}

function clearAllRetryTimers() {
  for (const timer of retryTimers.values()) clearTimeout(timer)
  retryTimers.clear()
  for (const timer of spoolRetryTimers.values()) clearTimeout(timer)
  spoolRetryTimers.clear()
}

function schedulePendingBurnRetry(ctx, id, attempt = 0) {
  if (attempt >= MAX_BURN_RETRIES || !pendingBurns.has(id)) return
  clearRetryTimer(id)
  const delay = BASE_BURN_RETRY_MS * (2 ** attempt)
  const timer = setTimeout(() => {
    retryTimers.delete(id)
    const record = pendingBurns.get(id)
    if (!record) return
    retryPendingBurn(ctx, id, record, attempt + 1).catch(() => {})
  }, delay)
  if (typeof timer.unref === 'function') timer.unref()
  retryTimers.set(id, timer)
}

function scheduleSpoolPurgeRetry(id, attempt = 0) {
  if (!id || attempt >= MAX_SPOOL_RETRIES || !pendingSpoolPurges.has(id)) return
  clearSpoolRetryTimer(id)
  const delay = BASE_SPOOL_RETRY_MS * (2 ** attempt)
  const timer = setTimeout(() => {
    spoolRetryTimers.delete(id)
    if (!pendingSpoolPurges.has(id)) return
    retryPendingSpoolPurge(id, attempt + 1).catch(() => {})
  }, delay)
  if (typeof timer.unref === 'function') timer.unref()
  spoolRetryTimers.set(id, timer)
}

async function retryPendingSpoolPurge(id, attempt = 0) {
  if (!id || !pendingSpoolPurges.has(id)) return
  const result = await purgeSessionSpool(id, { scheduleOnLock: false }).catch(() => ({ purged: 0, skippedLocked: 1 }))
  if (result.skippedLocked === 0) {
    removeSpoolPurgeState(id)
    clearSpoolRetryTimer(id)
    await persistRuntimeState()
    await audit(`spool-purge-retry session=${id} attempt=${attempt} ok=true purged=${result.purged}`)
  } else if (attempt < MAX_SPOOL_RETRIES) {
    scheduleSpoolPurgeRetry(id, attempt)
    await audit(`spool-purge-retry session=${id} attempt=${attempt} ok=false skippedLocked=${result.skippedLocked}`)
  } else {
    await audit(`spool-purge-retry session=${id} attempt=${attempt} ok=false exhausted=true skippedLocked=${result.skippedLocked}`)
  }
}

async function atomicWriteJson(target, payload) {
  let temporary
  try {
    await mkdir(dirname(target), { recursive: true })
    temporary = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
    await writeFile(temporary, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    await rename(temporary, target)
    return true
  } catch {
    if (temporary) await unlink(temporary).catch(() => {})
    return false
  }
}

const waitMs = ms => new Promise(resolve => setTimeout(resolve, ms))

async function withStateLock(target, fn) {
  const lockPath = `${target}.lock`
  await mkdir(dirname(target), { recursive: true }).catch(() => {})
  const deadline = Date.now() + STATE_LOCK_TIMEOUT_MS
  let acquired = false
  while (Date.now() <= deadline) {
    try {
      const handle = await open(lockPath, 'wx')
      try {
        await handle.writeFile(`${process.pid}:${processBootId}:${Date.now()}\n`, 'utf8')
      } finally {
        await handle.close()
      }
      acquired = true
      break
    } catch (error) {
      if (error?.code !== 'EEXIST') break
      let stale = false
      try {
        const st = await stat(lockPath)
        if (Date.now() - st.mtimeMs > STATE_LOCK_STALE_MS) {
          stale = true
        } else {
          const content = await readFile(lockPath, 'utf8')
          const [pidStr, bootStr] = content.trim().split(':')
          const lockPid = Number.parseInt(pidStr, 10)
          if (Number.isFinite(lockPid) && !isOwnerAlive(lockPid, bootStr)) stale = true
        }
      } catch {
        /* lock may have been released concurrently */
      }
      if (stale) {
        await unlink(lockPath).catch(() => {})
        continue
      }
      await waitMs(25)
    }
  }
  if (!acquired) {
    return false
  }
  try {
    return await fn(true)
  } finally {
    await unlink(lockPath).catch(() => {})
  }
}

function serializeSessionEntry(entry) {
  const serialized = {
    injectMemory: Boolean(entry.injectMemory),
    writeMemory: Boolean(entry.writeMemory),
    burnAfterRead: Boolean(entry.burnAfterRead),
    since: typeof entry.since === 'number' ? entry.since : Date.now(),
    ownerPid: typeof entry.ownerPid === 'number' ? entry.ownerPid : process.pid,
    ownerBootId: typeof entry.ownerBootId === 'string' ? entry.ownerBootId : processBootId,
    updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : Date.now(),
  }
  if (typeof entry.archivedAt === 'number') serialized.archivedAt = entry.archivedAt
  if (typeof entry.inheritedFrom === 'string' && entry.inheritedFrom) serialized.inheritedFrom = entry.inheritedFrom
  return serialized
}

function serializePendingBurnRecord(id, record) {
  return {
    id,
    directory: record.directory,
    reason: record.reason,
    since: record.since,
    ownerPid: typeof record.ownerPid === 'number' ? record.ownerPid : process.pid,
    ownerBootId: typeof record.ownerBootId === 'string' ? record.ownerBootId : processBootId,
    updatedAt: typeof record.updatedAt === 'number' ? record.updatedAt : Date.now(),
  }
}

let lastSessionsDiskPath = ''
let lastSessionsDiskMtimeMs = -1

async function syncSessionsFromDiskIfChanged() {
  const target = sessionsStatePath()
  let st
  try {
    st = await stat(target)
  } catch {
    return
  }
  if (target === lastSessionsDiskPath && st.mtimeMs === lastSessionsDiskMtimeMs) return
  lastSessionsDiskPath = target
  lastSessionsDiskMtimeMs = st.mtimeMs
  let parsed
  try {
    parsed = JSON.parse(await readFile(target, 'utf8'))
  } catch {
    return
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
  if (!parsed.sessions || typeof parsed.sessions !== 'object' || Array.isArray(parsed.sessions)) return
  const map = registry().map
  for (const [id, raw] of Object.entries(parsed.sessions)) {
    if (!raw || typeof raw !== 'object') continue
    if (dirtySessions.has(id) || deletedSessions.has(id) || map.has(id)) continue
    // Sync non-burn (persistent) sessions written by another live process into memory on demand.
    if (raw.burnAfterRead === false) {
      const restored = {
        ...coerceMode(raw),
        since: typeof raw.since === 'number' ? raw.since : Date.now(),
        ownerPid: typeof raw.ownerPid === 'number' ? raw.ownerPid : undefined,
        ownerBootId: typeof raw.ownerBootId === 'string' ? raw.ownerBootId : undefined,
        updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : undefined,
      }
      if (typeof raw.archivedAt === 'number') restored.archivedAt = raw.archivedAt
      if (typeof raw.inheritedFrom === 'string') restored.inheritedFrom = raw.inheritedFrom
      map.set(id, restored)
    }
  }
}

async function mergeAndPersistRuntimeState(target) {
  const dirtySessSnap = new Map(dirtySessions)
  const delSessSnap = new Map(deletedSessions)
  const dirtyBurnSnap = new Map(dirtyPendingBurns)
  const delBurnSnap = new Map(deletedPendingBurns)
  const dirtySpoolSnap = new Map(dirtySpoolPurges)
  const delSpoolSnap = new Map(deletedSpoolPurges)

  const ok = await withStateLock(target, async () => {
    let disk = null
    try {
      const raw = JSON.parse(await readFile(target, 'utf8'))
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) disk = raw
    } catch {
      /* ENOENT or corrupt (already backed up on hydrate) */
    }

    const sessions = disk?.sessions && typeof disk.sessions === 'object' && !Array.isArray(disk.sessions)
      ? { ...disk.sessions }
      : {}
    for (const [id, delAt] of delSessSnap.entries()) {
      const existing = sessions[id]
      if (!existing || (existing.updatedAt ?? 0) <= delAt || existing.ownerBootId === processBootId) {
        delete sessions[id]
      }
    }
    for (const id of dirtySessSnap.keys()) {
      const entry = registry().map.get(id)
      if (entry && typeof entry === 'object') {
        sessions[id] = serializeSessionEntry(entry)
      }
    }

    const pending = disk?.pendingBurns && typeof disk.pendingBurns === 'object' && !Array.isArray(disk.pendingBurns)
      ? { ...disk.pendingBurns }
      : {}
    for (const [id, delAt] of delBurnSnap.entries()) {
      const existing = pending[id]
      if (!existing || (existing.updatedAt ?? 0) <= delAt || existing.ownerBootId === processBootId) {
        delete pending[id]
      }
    }
    for (const id of dirtyBurnSnap.keys()) {
      const record = pendingBurns.get(id)
      if (record && typeof record === 'object') {
        pending[id] = serializePendingBurnRecord(id, record)
      }
    }

    const spoolPending = disk?.pendingSpoolPurges && typeof disk.pendingSpoolPurges === 'object' && !Array.isArray(disk.pendingSpoolPurges)
      ? { ...disk.pendingSpoolPurges }
      : {}
    for (const [id, delAt] of delSpoolSnap.entries()) {
      const existing = spoolPending[id]
      if (existing === undefined || (typeof existing === 'number' ? existing : 0) <= delAt) {
        delete spoolPending[id]
      }
    }
    for (const id of dirtySpoolSnap.keys()) {
      const since = pendingSpoolPurges.get(id)
      if (since !== undefined) spoolPending[id] = typeof since === 'number' ? since : Date.now()
    }

    return atomicWriteJson(target, {
      version: 1,
      sessions,
      pendingBurns: pending,
      pendingSpoolPurges: spoolPending,
    })
  })

  if (ok) {
    try {
      const st = await stat(target)
      lastSessionsDiskPath = target
      lastSessionsDiskMtimeMs = st.mtimeMs
    } catch {
      /* ignore */
    }
    for (const [id, ts] of dirtySessSnap.entries()) {
      if (dirtySessions.get(id) === ts) dirtySessions.delete(id)
    }
    for (const [id, ts] of delSessSnap.entries()) {
      if (deletedSessions.get(id) === ts) deletedSessions.delete(id)
    }
    for (const [id, ts] of dirtyBurnSnap.entries()) {
      if (dirtyPendingBurns.get(id) === ts) dirtyPendingBurns.delete(id)
    }
    for (const [id, ts] of delBurnSnap.entries()) {
      if (deletedPendingBurns.get(id) === ts) deletedPendingBurns.delete(id)
    }
    for (const [id, ts] of dirtySpoolSnap.entries()) {
      if (dirtySpoolPurges.get(id) === ts) dirtySpoolPurges.delete(id)
    }
    for (const [id, ts] of delSpoolSnap.entries()) {
      if (deletedSpoolPurges.get(id) === ts) deletedSpoolPurges.delete(id)
    }
  }
  return ok
}

function persistRuntimeState() {
  const target = sessionsStatePath()
  stateWriteChain = stateWriteChain
    .then(() => mergeAndPersistRuntimeState(target))
    .catch(() => false)
  return stateWriteChain
}

async function recordCorruptSessionsState(ctx, errorText) {
  const src = sessionsStatePath()
  const backup = `${src}.corrupt.${Date.now()}`
  let backupPath = null
  try {
    await copyFile(src, backup)
    backupPath = backup
  } catch {
    /* best-effort backup */
  }
  hydrateWarning = {
    code: 'sessions-corrupt',
    error: errorText,
    backupPath,
    at: Date.now(),
    shownInCommand: false,
  }
  try {
    ctx?.logger?.warn?.(formatHydrateWarning(hydrateWarning))
  } catch {
    /* ignore */
  }
  await audit(`hydrate sessions.json ok=false error=${errorText} backup=${Boolean(backupPath)}`)
}

async function hydrateRuntimeState(ctx) {
  hydrateWarning = null
  const cfg = await readConfig()
  syncRegistryConfig(cfg)

  let parsed
  const target = sessionsStatePath()
  try {
    const st = await stat(target)
    lastSessionsDiskPath = target
    lastSessionsDiskMtimeMs = st.mtimeMs
    parsed = JSON.parse(await readFile(target, 'utf8'))
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      await recordCorruptSessionsState(ctx, String(error?.code ?? error?.message ?? error))
    }
    return
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    await recordCorruptSessionsState(ctx, 'invalid-root-structure')
    return
  }
  const map = registry().map
  const startupBurnIds = []
  if (parsed.sessions && typeof parsed.sessions === 'object' && !Array.isArray(parsed.sessions)) {
    for (const [id, raw] of Object.entries(parsed.sessions)) {
      if (!raw || typeof raw !== 'object' || map.has(id)) continue
      const ownerAlive = isOwnerAlive(raw.ownerPid, raw.ownerBootId)
      const restored = {
        ...coerceMode(raw),
        since: typeof raw.since === 'number' ? raw.since : Date.now(),
        ownerPid: typeof raw.ownerPid === 'number' ? raw.ownerPid : undefined,
        ownerBootId: typeof raw.ownerBootId === 'string' ? raw.ownerBootId : undefined,
        updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : undefined,
      }
      if (typeof raw.archivedAt === 'number') restored.archivedAt = raw.archivedAt
      if (typeof raw.inheritedFrom === 'string') restored.inheritedFrom = raw.inheritedFrom
      // If another live process owns an active burn=on session, do NOT touch or reap it!
      if (restored.burnAfterRead === true && ownerAlive) {
        continue
      }
      map.set(id, restored)
      if (restored.burnAfterRead === true) startupBurnIds.push(id)
    }
  }
  if (parsed.pendingSpoolPurges && typeof parsed.pendingSpoolPurges === 'object' && !Array.isArray(parsed.pendingSpoolPurges)) {
    for (const [id, since] of Object.entries(parsed.pendingSpoolPurges)) {
      if (!id) continue
      pendingSpoolPurges.set(id, typeof since === 'number' ? since : Date.now())
      markBurned(id)
      await retryPendingSpoolPurge(id, 0).catch(() => {})
    }
  }
  if (parsed.pendingBurns && typeof parsed.pendingBurns === 'object' && !Array.isArray(parsed.pendingBurns)) {
    for (const [id, record] of Object.entries(parsed.pendingBurns)) {
      if (!record || typeof record !== 'object') continue
      if (isOwnerAlive(record.ownerPid, record.ownerBootId)) continue
      pendingBurns.set(id, record)
      await retryPendingBurn(ctx, id, record, 0).catch(() => {})
    }
  }
  for (const id of startupBurnIds) {
    if (pendingBurns.has(id)) continue
    const live = entryFor(id)
    if (!live || live.burnAfterRead !== true) continue
    await reapStartupBurn(ctx, id, live).catch(error =>
      audit(`burn-startup-reap session=${id} ok=false error=${String(error?.message ?? error)}`),
    )
  }
}

async function writeDefaultMode(patch) {
  const current = await readConfig()
  const nextCfg = coerceConfig({ ...current, ...patch })
  const persisted = await atomicWriteJson(configPath(), nextCfg)
  if (persisted) {
    configWarning = null
    syncRegistryConfig(nextCfg)
  }
  return { mode: coerceMode(nextCfg), config: nextCfg, persisted }
}

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

const TRUE_WORDS = new Set(['on', 'true', '1', 'yes', 'y', '开', '开启', '启用', '是'])
const FALSE_WORDS = new Set(['off', 'false', '0', 'no', 'n', '关', '关闭', '禁用', '否'])

const KEY_ALIASES = new Map([
  ['inject', 'injectMemory'],
  ['injectmemory', 'injectMemory'],
  ['inject-memory', 'injectMemory'],
  ['记忆', 'injectMemory'],
  ['带入', 'injectMemory'],
  ['write', 'writeMemory'],
  ['writememory', 'writeMemory'],
  ['write-memory', 'writeMemory'],
  ['写入', 'writeMemory'],
  ['burn', 'burnAfterRead'],
  ['burnafterread', 'burnAfterRead'],
  ['burn-after-read', 'burnAfterRead'],
  ['焚', 'burnAfterRead'],
  ['焚毁', 'burnAfterRead'],
  ['auto', 'autoEnableNewSessions'],
  ['autoenable', 'autoEnableNewSessions'],
  ['auto-enable', 'autoEnableNewSessions'],
  ['autoenablenewsessions', 'autoEnableNewSessions'],
  ['自动', 'autoEnableNewSessions'],
])

function parseBoolean(word) {
  const token = String(word ?? '').toLowerCase()
  if (TRUE_WORDS.has(token)) return true
  if (FALSE_WORDS.has(token)) return false
  return undefined
}

/**
 * Parse `inject=on write=off burn=on` style overrides over a base mode.
 * @returns resolved mode plus any rejected tokens.
 */
function parseModeTokens(tokens, base) {
  const mode = { ...base }
  const errors = []
  for (const token of tokens) {
    const separator = token.indexOf('=')
    if (separator < 0) {
      errors.push(`无法识别的参数：${token}`)
      continue
    }
    const key = KEY_ALIASES.get(token.slice(0, separator).toLowerCase().trim())
    const value = parseBoolean(token.slice(separator + 1).trim())
    if (!key) {
      errors.push(`未知开关：${token.slice(0, separator)}`)
      continue
    }
    if (value === undefined) {
      errors.push(`开关 ${token.slice(0, separator)} 的取值只能是 on 或 off`)
      continue
    }
    mode[key] = value
  }
  return { mode, errors }
}

function describeMode(mode) {
  return [
    `记忆带入=${mode.injectMemory ? '开' : '关'}`,
    `记忆写入=${mode.writeMemory ? '开' : '关'}`,
    `阅后即焚=${mode.burnAfterRead ? '开' : '关'}`,
  ].join(' · ')
}

// ---------------------------------------------------------------------------
// Services
// ---------------------------------------------------------------------------

/** Unwrap Cordis traceable service proxies before patching or reading internal fields. */
const CORDIS_ORIGINAL = Symbol.for('cordis.original')
const unwrap = svc => (svc && typeof svc === 'object' ? svc[CORDIS_ORIGINAL] ?? svc : svc)

/** Allowlist ALS for DSH's core sidebar session list only (never sidebar search or external plugins). */
const coreSidebarListAls = new AsyncLocalStorage()
/** Allowlist ALS for same-session `readEvent` (e.g. deliverable card clicks inside user's active chat). */
const allowActiveIncognitoLoadAls = new AsyncLocalStorage()

function isBurned(id) {
  return Boolean(typeof id === 'string' && id && registry().burned.has(id))
}

function isIncognitoOrBurned(id) {
  return Boolean(typeof id === 'string' && id && (registry().burned.has(id) || entryFor(id) !== undefined))
}

function sessionNotFoundError(id) {
  const err = new Error(`session "${id}" not found`)
  err.name = 'SessionQueryError'
  err.code = 'SESSION_QUERY_SESSION_NOT_FOUND'
  return err
}

function patchMethod(target, key, createWrapper, disposers) {
  if (!target || typeof target !== 'object') return false
  const orig = target[key]
  if (typeof orig !== 'function') return false
  const hadOwn = Object.prototype.hasOwnProperty.call(target, key)
  const descriptor = hadOwn ? Object.getOwnPropertyDescriptor(target, key) : undefined
  const wrapped = createWrapper(orig)
  try {
    target[key] = wrapped
  } catch {
    return false
  }
  disposers.push(() => {
    try {
      if (target[key] !== wrapped) return
      if (hadOwn && descriptor) {
        Object.defineProperty(target, key, descriptor)
      } else {
        delete target[key]
      }
    } catch {
      /* best-effort restore on plugin dispose */
    }
  })
  return true
}

/** Read an optional service without turning a missing provider into a throw. */
function service(ctx, key) {
  try {
    const reflect = ctx?.reflect
    if (reflect && typeof reflect.get === 'function') return reflect.get(key, false) ?? undefined
  } catch {
    /* fall through */
  }
  try {
    return ctx?.[key] ?? undefined
  } catch {
    return undefined
  }
}

/** Absolute log path of one stored session, or undefined when unresolvable. */
async function logPathOf(ctx, id) {  const persistence = service(ctx, 'sessionPersistence')
  if (!persistence || typeof persistence.stat !== 'function') return undefined
  try {
    const snapshot = await persistence.stat(id)
    const location = snapshot?.location
    return location && location.kind === 'jsonl' && typeof location.path === 'string' && location.path
      ? location.path
      : undefined
  } catch {
    return undefined
  }
}

/** All 10 marker lines inserted by `scripts/patch-agentmemory.mjs`. */
const HOOK_MARKERS = [
  '// [dsh-incognito] Shared per-session switch state (burned-aware)',
  '// [dsh-incognito] Runtime handshake',
  '// [dsh-incognito] Memory-write-off sessions report nothing, before any spool write (lazy start).',
  '// [dsh-incognito] Defer /session/start until the first non-incognito observation or step.',
  '// [dsh-incognito] Auto-enable only on genuinely new session creation',
  '// [dsh-incognito] A memory-write-off or never-started session never reports its end.',
  '// [dsh-incognito] Memory-in-off sessions receive no saved-memory context',
  '// [dsh-incognito] Trigger lazy /session/start on first non-incognito agent step.',
  '// [dsh-incognito] Never drain spooled records belonging to write-off or burned sessions',
  '// [dsh-incognito] End non-incognito sessions when archived in DSH workspace.',
]
/** Legacy buggy inline autoEnable snippet inside sessionState() that must be upgraded out. */
const LEGACY_INLINE_AUTO_ENABLE = 'globalThis.__DSH_INCOGNITO__?.autoEnable === true'

const REQUIRED_GUARDS = ['observe', 'session-start', 'session-end', 'pre-step']
const HOOK_HANDSHAKE_KEY = '__DSH_INCOGNITO_HOOK__'

function toGuardSet(value) {
  if (value instanceof Set) return value
  if (Array.isArray(value)) return new Set(value)
  return new Set()
}

function runtimeHookHandshake() {
  try {
    const hs = globalThis[HOOK_HANDSHAKE_KEY]
    if (hs && typeof hs === 'object') {
      const merged = new Set([...toGuardSet(hs.guards), ...toGuardSet(hs.active)])
      const active = [...merged]
      const complete = REQUIRED_GUARDS.every(g => merged.has(g))
      return { live: true, complete, active }
    }
  } catch {
    /* ignore */
  }
  return { live: false, complete: false, active: [] }
}

const HOOK_CANDIDATES = [
  () => process.env.AGENTMEMORY_HOOK?.trim() || '',
  () => {
    const appData = process.env.APPDATA?.trim()
    return appData
      ? join(appData, 'npm', 'node_modules', '@agentmemory', 'agentmemory', 'dist', 'integrations', 'dsh.mjs')
      : ''
  },
  () => {
    const pnpmHome = process.env.PNPM_HOME?.trim()
    return pnpmHome
      ? join(pnpmHome, 'global', '5', 'node_modules', '@agentmemory', 'agentmemory', 'dist', 'integrations', 'dsh.mjs')
      : ''
  },
  () => {
    const nvmSym = process.env.NVM_SYMLINK?.trim()
    return nvmSym
      ? join(nvmSym, 'node_modules', '@agentmemory', 'agentmemory', 'dist', 'integrations', 'dsh.mjs')
      : ''
  },
  () => {
    const nvmBin = process.env.NVM_BIN?.trim()
    return nvmBin
      ? join(nvmBin, '..', 'lib', 'node_modules', '@agentmemory', 'agentmemory', 'dist', 'integrations', 'dsh.mjs')
      : ''
  },
  () => {
    const prefix = process.env.npm_config_prefix?.trim()
    return prefix
      ? join(prefix, 'node_modules', '@agentmemory', 'agentmemory', 'dist', 'integrations', 'dsh.mjs')
      : ''
  },
  () => {
    const prefix = process.env.npm_config_prefix?.trim()
    return prefix
      ? join(prefix, 'lib', 'node_modules', '@agentmemory', 'agentmemory', 'dist', 'integrations', 'dsh.mjs')
      : ''
  },
  () => join(homedir(), '.npm-global', 'lib', 'node_modules', '@agentmemory', 'agentmemory', 'dist', 'integrations', 'dsh.mjs'),
  () => join(homedir(), 'AppData', 'Roaming', 'npm', 'node_modules', '@agentmemory', 'agentmemory', 'dist', 'integrations', 'dsh.mjs'),
  () => '/usr/local/lib/node_modules/@agentmemory/agentmemory/dist/integrations/dsh.mjs',
  () => '/opt/homebrew/lib/node_modules/@agentmemory/agentmemory/dist/integrations/dsh.mjs',
]

/**
 * Whether the AgentMemory integration carries all guard markers on disk.
 * @returns {'patched'|'partial'|'unpatched'|'absent'}
 */
async function hookGuardState() {
  for (const candidate of HOOK_CANDIDATES) {
    let path
    try {
      path = candidate()
    } catch {
      continue
    }
    if (!path) continue
    try {
      const text = await readFile(path, 'utf8')
      const hits = HOOK_MARKERS.filter(marker => text.includes(marker)).length
      const hasLegacyAuto = text.includes(LEGACY_INLINE_AUTO_ENABLE)
      if (hits === HOOK_MARKERS.length && !hasLegacyAuto) return 'patched'
      if (hits > 0 || hasLegacyAuto) return 'partial'
      return 'unpatched'
    } catch {
      /* try the next location */
    }
  }
  return 'absent'
}

function sessionOf(invocation) {
  return invocation?.agent?.session
}

function sessionIdOf(invocation) {
  return sessionOf(invocation)?.id
}

// ---------------------------------------------------------------------------
// Burn
// ---------------------------------------------------------------------------

const SAFE_SESSION_ID = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9_-])?$/u
const WIN_RESERVED_NAME = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\..*)?$/iu

function normalizeForPrefix(path) {
  return process.platform === 'win32' ? path.toLowerCase() : path
}

async function pathStillExists(target) {
  try {
    await lstat(target)
    return true
  } catch (error) {
    return error?.code !== 'ENOENT'
  }
}

/**
 * Refuse anything that is not exactly `<DSH_HOME>/sessions/<project>/<session id>`.
 * Resolves realpaths on existing parents and rejects symlinks / junctions / trailing dots.
 */
async function sessionDirProblem(dir, id) {
  if (typeof id !== 'string' || !SAFE_SESSION_ID.test(id) || WIN_RESERVED_NAME.test(id)) {
    return '会话 id 包含非法路径字符或保留名'
  }
  const absolute = resolve(dir)
  if (basename(absolute) !== id) return '目录名与会话 id 不一致'

  const root = sessionsRoot()
  let realRoot = root
  try {
    realRoot = await realpath(root)
  } catch (error) {
    if (error?.code !== 'ENOENT') return `无法校验 sessions 根目录（${error?.code ?? 'ERR'}）`
  }

  const normAbs = normalizeForPrefix(absolute)
  const normRoot = normalizeForPrefix(root)
  const normRealRoot = normalizeForPrefix(realRoot)
  let matchedRoot = null
  if (normAbs.startsWith(normRoot + sep)) matchedRoot = root
  else if (normAbs.startsWith(normRealRoot + sep)) matchedRoot = realRoot
  if (!matchedRoot) return '目录不在 DSH_HOME/sessions 之下'

  const segments = absolute.slice(matchedRoot.length + 1).split(sep).filter(Boolean)
  if (segments.length !== 2) return '目录不是 sessions/<项目>/<会话> 的形态'

  try {
    const realProject = await realpath(dirname(absolute))
    const normRealProject = normalizeForPrefix(realProject)
    if (!normRealProject.startsWith(normRealRoot + sep)) {
      return '项目目录通过符号链接指向 sessions 根之外'
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') return `无法校验项目目录真实路径（${error?.code ?? 'ERR'}）`
  }

  try {
    const st = await lstat(absolute)
    if (st.isSymbolicLink()) return '会话目录本身是符号链接，拒绝删除'
  } catch (error) {
    if (error?.code !== 'ENOENT') return `无法读取会话目录属性（${error?.code ?? 'ERR'}）`
  }

  return undefined
}

async function audit(line) {
  try {
    await mkdir(stateDir(), { recursive: true })
    await appendFile(auditPath(), `${new Date().toISOString()} ${line}\n`, 'utf8')
  } catch {
    /* auditing is best effort */
  }
}

async function archiveQuietly(ctx, id) {
  const workspace = service(ctx, 'workspaceRegistry')
  if (!workspace || typeof workspace.archiveSession !== 'function') return
  try {
    await workspace.archiveSession(id, { stopActivity: true })
  } catch {
    /* the session may already be gone from the workspace */
  }
}

/** In-flight burn deduplication so archiveSession -> session-archived never runs twice. */
const burning = new Map()

/**
 * Delete the on-disk footprint of exactly one incognito session: its session
 * directory and its projection-cache document. Nothing else is touched.
 */
async function burn(ctx, id, reason) {
  if (burning.has(id)) return burning.get(id)
  const task = burnOnce(ctx, id, reason).finally(() => burning.delete(id))
  burning.set(id, task)
  return task
}

async function executeBurnDeletion(ctx, id, directory, cache) {
  markBurned(id)
  const removed = []
  const problems = []
  const residuals = []

  // Step 3: Cleanly dispose live AgentLoop / Agent / Session and close JSONL writer BEFORE deleting files.
  await teardownLiveSession(ctx, id).catch(() => {})

  // Step 4: Evict session_projcache row via official storageDomain table API.
  await evictProjCacheDomain(ctx, id).catch(() => false)

  // Step 5: Evict id from workspaceRegistry (detach/unpin/unarchive + internal header/path maps).
  await evictWorkspaceRegistry(ctx, id).catch(() => {})

  // Step 6: Evict sessionQuery observation cache & SQLite FTS5 rows.
  await cleanupQueryIndex(ctx, id).catch(() => false)

  // Step 7: Scan & remove orphan attachments, purge spool, and remove session dir + projcache fallback.
  const dirPresent = await pathStillExists(directory)
  const attResult = dirPresent
    ? await cleanupOrphanAttachments(directory).catch(() => ({ removed: 0, failed: 0, skipped: true, reason: 'error' }))
    : { removed: 0, failed: 0, skipped: false }
  const spoolResult = await purgeSessionSpool(id).catch(() => ({ purged: 0, skippedLocked: 0 }))

  try {
    await rm(directory, { recursive: true, force: true, maxRetries: 6, retryDelay: 180 })
    if (await pathStillExists(directory)) {
      problems.push('会话目录仍被占用，已安排后台重试')
    } else {
      removed.push('session-dir')
    }
  } catch (error) {
    problems.push(`会话目录删除失败：${String(error?.code ?? error?.message ?? error)}`)
  }

  try {
    await rm(cache, { force: true, maxRetries: 6, retryDelay: 180 })
    if (await pathStillExists(cache)) {
      problems.push('投影缓存仍被占用，已安排后台重试')
    } else {
      removed.push('projcache')
    }
  } catch (error) {
    problems.push(`投影缓存删除失败：${String(error?.code ?? error?.message ?? error)}`)
  }

  // Step 8: Evict id from dsh-context overview disk cache (atomic rewrite only if present).
  const overviewEvicted = await evictOverviewCache(id).catch(() => false)
  if (overviewEvicted) removed.push('overview-cache')

  if (attResult.removed > 0) removed.push(`attachments:${attResult.removed}`)
  if (spoolResult.purged > 0) removed.push(`spool:${spoolResult.purged}`)
  if (attResult.skipped) {
    residuals.push(`附件缓存未清理（原因：${attResult.reason ?? 'unknown'}）`)
  }
  if (attResult.failed > 0) {
    residuals.push(`有 ${attResult.failed} 个孤立附件删除失败`)
  }
  if (spoolResult.skippedLocked > 0) {
    residuals.push(`有 ${spoolResult.skippedLocked} 个 spool 待发文件因被锁定暂未清理（已安排稍后重试并拦截上报）`)
  }

  const ok = problems.length === 0
  const partial = ok && residuals.length > 0
  return { ok, partial, removed, residuals, problems }
}

async function retryPendingBurn(ctx, id, record, attempt = 0) {
  if (!record || record.id !== id || typeof record.directory !== 'string' || !record.directory) {
    removePendingBurnState(id)
    clearRetryTimer(id)
    await persistRuntimeState()
    await audit(`burn-retry session=${id} ok=false problem=invalid-or-mismatched-record`)
    return
  }
  // If user subsequently switched this session to burnAfterRead=false, cancel pending burn immediately.
  if (entryFor(id)?.burnAfterRead === false) {
    removePendingBurnState(id)
    clearRetryTimer(id)
    await persistRuntimeState()
    await audit(`burn-retry session=${id} ok=false cancelled=burn-disabled`)
    return
  }
  const problem = await sessionDirProblem(record.directory, id)
  if (problem) {
    removePendingBurnState(id)
    clearRetryTimer(id)
    await persistRuntimeState()
    await audit(`burn-retry session=${id} ok=false problem=${problem}`)
    return
  }
  // Always compute projcache path from validated session id; never trust persisted record.cache.
  const cache = projCachePath(id)
  const outcome = await executeBurnDeletion(ctx, id, record.directory, cache)
  if (outcome.ok) {
    removePendingBurnState(id)
    clearRetryTimer(id)
    if (entryFor(id)?.burnAfterRead === true) removeSessionState(id)
    await persistRuntimeState()
  } else {
    setOwnedPendingBurn(id, { ...record, directory: record.directory, reason: record.reason ?? 'startup', since: record.since ?? Date.now() })
    await persistRuntimeState()
    schedulePendingBurnRetry(ctx, id, attempt)
  }
  await audit(
    `burn-retry session=${id} reason=${record.reason ?? 'startup'} attempt=${attempt} ok=${outcome.ok} partial=${outcome.partial} removed=${JSON.stringify(outcome.removed)} residuals=${JSON.stringify(outcome.residuals)} problems=${JSON.stringify(outcome.problems)}`,
  )
}

async function findSessionDirOnDisk(id) {
  if (typeof id !== 'string' || !SAFE_SESSION_ID.test(id) || WIN_RESERVED_NAME.test(id)) return undefined
  const root = sessionsRoot()
  let projects
  try {
    projects = await readdir(root, { withFileTypes: true })
  } catch {
    return undefined
  }
  for (const proj of projects) {
    if (!proj.isDirectory()) continue
    const candidate = join(root, proj.name, id)
    try {
      const st = await lstat(candidate)
      if (st.isDirectory() && !st.isSymbolicLink()) {
        const problem = await sessionDirProblem(candidate, id)
        if (!problem) return candidate
      }
    } catch {
      /* not in this project */
    }
  }
  return undefined
}

function findSessionDirOnDiskSync(id) {
  if (typeof id !== 'string' || !SAFE_SESSION_ID.test(id) || WIN_RESERVED_NAME.test(id)) return undefined
  const root = sessionsRoot()
  let projects
  try {
    projects = readdirSync(root, { withFileTypes: true })
  } catch {
    return undefined
  }
  for (const proj of projects) {
    if (!proj.isDirectory()) continue
    const candidate = join(root, proj.name, id)
    try {
      if (statSync(candidate).isDirectory()) return candidate
    } catch {
      /* not in this project */
    }
  }
  return undefined
}

async function purgeSessionSpool(id, options = {}) {
  const scheduleOnLock = options.scheduleOnLock !== false
  if (!id) return { purged: 0, skippedLocked: 0 }
  let dir
  try {
    dir = globalThis[HOOK_HANDSHAKE_KEY]?.spoolDir?.()
  } catch {
    /* ignore */
  }
  if (!dir) dir = process.env.AGENTMEMORY_CAPTURE_SPOOL_DIR?.trim()
  if (!dir) return { purged: 0, skippedLocked: 0 }
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return { purged: 0, skippedLocked: 0 }
  }
  let purged = 0
  let skippedLocked = 0
  for (const item of entries) {
    if (!item.isFile() || !item.name.endsWith('.jsonl')) continue
    const filePath = join(dir, item.name)
    const stem = item.name.slice(0, -'.jsonl'.length)
    // Avoid racing with dsh.mjs concurrent append/drain if spool lock files are active.
    const locked = (await pathStillExists(join(dir, `${stem}.lock`))) || (await pathStillExists(join(dir, `${stem}.drain.lock`)))
    if (locked) {
      let maybeContains = true
      try {
        const snapshot = await readFile(filePath, 'utf8')
        maybeContains = snapshot.includes(id)
      } catch {
        maybeContains = true
      }
      if (maybeContains) skippedLocked += 1
      continue
    }
    try {
      const content = await readFile(filePath, 'utf8')
      if (!content.includes(id)) continue
      const lines = content.split('\n')
      const kept = []
      let droppedHere = 0
      for (const line of lines) {
        if (!line.trim()) continue
        try {
          const rec = JSON.parse(line)
          if (rec?.body?.sessionId === id || rec?.sessionId === id) {
            droppedHere += 1
            continue
          }
        } catch {
          /* preserve malformed lines untouched */
        }
        kept.push(line)
      }
      if (droppedHere > 0) {
        const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
        await writeFile(tmp, kept.length ? `${kept.join('\n')}\n` : '', 'utf8')
        try {
          await rename(tmp, filePath)
          purged += droppedHere
        } catch {
          await unlink(tmp).catch(() => {})
          skippedLocked += 1
        }
      }
    } catch {
      /* spool file may have been drained/removed concurrently */
    }
  }
  if (skippedLocked > 0 && scheduleOnLock) {
    markBurned(id)
    setOwnedSpoolPurge(id)
    await persistRuntimeState()
    scheduleSpoolPurgeRetry(id, 0)
  }
  return { purged, skippedLocked }
}

const ATTACHMENT_HASH_RE = /\b[a-f0-9]{64}\b/giu
const ZSTD_EXT_RE = /\.(?:zst|zstd)$/iu
const GZIP_EXT_RE = /\.(?:gz|gzip)$/iu
const OTHER_COMPRESSED_EXT_RE = /\.(?:br|xz|bz2|zip|7z|lz4)$/iu
const ATTACHMENT_SCAN_BUDGET_MS = 5000
const ATTACHMENT_SCAN_MAX_DEPTH = 4
const MAX_PLAIN_FILE_BYTES = 20 * 1024 * 1024
const MAX_ZSTD_FRAME_OUT_BYTES = 16 * 1024 * 1024
const MAX_ZSTD_TOTAL_OUT_BYTES = 64 * 1024 * 1024
const ZSTD_MAGIC = 0xfd2fb528
const ZSTD_SKIP_MIN = 0x184d2a50
const ZSTD_SKIP_MAX = 0x184d2a5f

/**
 * Compute the exact byte end of one RFC 8878 Zstandard (or skippable) frame.
 * Returns -1 if truncated, malformed, or not a valid zstd frame.
 */
function nextZstdFrameEnd(buf, offset) {
  if (offset + 4 > buf.length) return -1
  const magic = buf.readUInt32LE(offset)
  if (magic >= ZSTD_SKIP_MIN && magic <= ZSTD_SKIP_MAX) {
    if (offset + 8 > buf.length) return -1
    const size = buf.readUInt32LE(offset + 4)
    const end = offset + 8 + size
    return end <= buf.length ? end : -1
  }
  if (magic !== ZSTD_MAGIC) return -1
  let pos = offset + 4
  if (pos >= buf.length) return -1
  const fhd = buf[pos++]
  const fcsFlag = (fhd >> 6) & 3
  const singleSeg = (fhd >> 5) & 1
  const checksum = (fhd >> 2) & 1
  const dictFlag = fhd & 3
  if (!singleSeg) pos += 1
  pos += [0, 1, 2, 4][dictFlag]
  pos += fcsFlag === 0 ? (singleSeg ? 1 : 0) : [0, 2, 4, 8][fcsFlag]
  if (pos > buf.length) return -1
  while (true) {
    if (pos + 3 > buf.length) return -1
    const bh = buf[pos] | (buf[pos + 1] << 8) | (buf[pos + 2] << 16)
    pos += 3
    const last = bh & 1
    const blockType = (bh >> 1) & 3
    const blockSize = bh >> 3
    if (blockType === 3) return -1
    pos += blockType === 1 ? 1 : blockSize
    if (pos > buf.length) return -1
    if (last) break
  }
  if (checksum) pos += 4
  return pos <= buf.length ? pos : -1
}

function scanTextForHashes(text, knownNames, found) {
  for (const match of text.matchAll(ATTACHMENT_HASH_RE)) {
    const hash = match[0].toLowerCase()
    if (knownNames.has(hash)) found.add(hash)
  }
}

function extractZstdHashes(buf, knownNames, deadline) {
  const found = new Set()
  if (buf.length === 0) return { found, ok: true }
  if (typeof zlib.zstdDecompressSync !== 'function') {
    return { found, ok: false, reason: 'zstd-unsupported' }
  }
  let offset = 0
  let totalDecompressed = 0
  while (offset < buf.length) {
    if (Date.now() > deadline) return { found, ok: false, reason: 'timeout' }
    const end = nextZstdFrameEnd(buf, offset)
    if (end <= offset) return { found, ok: false, reason: 'zstd-corrupt' }
    const magic = buf.readUInt32LE(offset)
    if (magic === ZSTD_MAGIC) {
      let out
      try {
        out = zlib.zstdDecompressSync(buf.subarray(offset, end), { maxOutputLength: MAX_ZSTD_FRAME_OUT_BYTES })
      } catch {
        return { found, ok: false, reason: 'zstd-decompress-failed' }
      }
      totalDecompressed += out.length
      if (totalDecompressed > MAX_ZSTD_TOTAL_OUT_BYTES) {
        return { found, ok: false, reason: 'decompressed-too-large' }
      }
      scanTextForHashes(out.toString('latin1'), knownNames, found)
    }
    offset = end
  }
  return { found, ok: true }
}

async function extractAttachmentHashes(dirPath, knownNames, deadline, depth = 0) {
  const found = new Set()
  if (depth > ATTACHMENT_SCAN_MAX_DEPTH) return { found, ok: false, reason: 'nested-dir-too-deep' }
  let items
  try {
    items = await readdir(dirPath, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return { found, ok: true }
    return { found, ok: false, reason: error?.code ?? 'readdir-err' }
  }
  for (const item of items) {
    if (Date.now() > deadline) return { found, ok: false, reason: 'timeout' }
    const full = join(dirPath, item.name)
    if (item.isDirectory()) {
      const sub = await extractAttachmentHashes(full, knownNames, deadline, depth + 1)
      if (!sub.ok) return { found, ok: false, reason: sub.reason }
      for (const h of sub.found) found.add(h)
      continue
    }
    if (!item.isFile()) continue
    if (OTHER_COMPRESSED_EXT_RE.test(item.name)) {
      return { found, ok: false, reason: 'compressed-log' }
    }
    try {
      const st = await lstat(full)
      if (st.size > MAX_PLAIN_FILE_BYTES) return { found, ok: false, reason: 'file-too-large' }
      const buf = await readFile(full)
      if (ZSTD_EXT_RE.test(item.name)) {
        const z = extractZstdHashes(buf, knownNames, deadline)
        if (!z.ok) return { found, ok: false, reason: z.reason }
        for (const h of z.found) found.add(h)
      } else if (GZIP_EXT_RE.test(item.name)) {
        let out
        try {
          out = zlib.gunzipSync(buf, { maxOutputLength: MAX_ZSTD_TOTAL_OUT_BYTES })
        } catch {
          return { found, ok: false, reason: 'gzip-decompress-failed' }
        }
        scanTextForHashes(out.toString('latin1'), knownNames, found)
      } else {
        scanTextForHashes(buf.toString('latin1'), knownNames, found)
      }
    } catch (error) {
      return { found, ok: false, reason: error?.code ?? 'read-err' }
    }
  }
  return { found, ok: true }
}

async function collectAttachmentFiles(dirPath, byHash, depth = 0) {
  if (depth > ATTACHMENT_SCAN_MAX_DEPTH) return
  let items
  try {
    items = await readdir(dirPath, { withFileTypes: true })
  } catch {
    return
  }
  for (const item of items) {
    if (item.isSymbolicLink()) continue
    const full = join(dirPath, item.name)
    if (item.isDirectory()) {
      await collectAttachmentFiles(full, byHash, depth + 1)
      continue
    }
    if (!item.isFile()) continue
    const base = item.name.toLowerCase()
    const match = /^([a-f0-9]{64})(?:\.[^.]+)?$/iu.exec(base)
    if (!match) continue
    const hash = match[1]
    const list = byHash.get(hash) ?? []
    list.push(full)
    byHash.set(hash, list)
  }
}

async function cleanupOrphanAttachments(targetSessionDir) {
  const attDir = attachmentsDir()
  const byHash = new Map()
  await collectAttachmentFiles(attDir, byHash, 0)
  if (byHash.size === 0) return { removed: 0, failed: 0, skipped: false }

  const deadline = Date.now() + ATTACHMENT_SCAN_BUDGET_MS
  const own = await extractAttachmentHashes(targetSessionDir, byHash, deadline)
  if (!own.ok || own.found.size === 0) {
    return { removed: 0, failed: 0, skipped: !own.ok, reason: own.reason }
  }

  const candidates = new Set(own.found)
  const normTarget = normalizeForPrefix(resolve(targetSessionDir))
  const root = sessionsRoot()
  let projects
  try {
    projects = await readdir(root, { withFileTypes: true })
  } catch (error) {
    return { removed: 0, failed: 0, skipped: true, reason: error?.code ?? 'sessions-readdir-err' }
  }

  for (const proj of projects) {
    if (Date.now() > deadline) return { removed: 0, failed: 0, skipped: true, reason: 'timeout' }
    if (!proj.isDirectory()) continue
    const projDir = join(root, proj.name)
    let sessions
    try {
      sessions = await readdir(projDir, { withFileTypes: true })
    } catch (error) {
      return { removed: 0, failed: 0, skipped: true, reason: error?.code ?? 'proj-readdir-err' }
    }
    for (const sess of sessions) {
      if (Date.now() > deadline) return { removed: 0, failed: 0, skipped: true, reason: 'timeout' }
      if (!sess.isDirectory()) continue
      const sessDir = join(projDir, sess.name)
      if (normalizeForPrefix(resolve(sessDir)) === normTarget) continue
      const other = await extractAttachmentHashes(sessDir, candidates, deadline)
      if (!other.ok) return { removed: 0, failed: 0, skipped: true, reason: other.reason }
      for (const h of other.found) candidates.delete(h)
      if (candidates.size === 0) return { removed: 0, failed: 0, skipped: false }
    }
  }

  let removed = 0
  let failed = 0
  for (const hash of candidates) {
    for (const filePath of byHash.get(hash) ?? []) {
      try {
        await rm(filePath, { force: true })
        if (await pathStillExists(filePath)) failed += 1
        else removed += 1
      } catch {
        failed += 1
      }
    }
  }
  return { removed, failed, skipped: false }
}

const AUTO_ENABLE_FRESH_WINDOW_MS = 15_000

function parentSessionIdOf(session) {
  if (!session || typeof session !== 'object') return undefined
  const candidates = [
    session.parentSessionId,
    session.parentId,
    session.rootSessionId,
    session.delegation?.parentSessionId,
    session.header?.parentSessionId,
    session.header?.parentId,
    session.header?.rootSessionId,
    session.header?.delegation?.parentSessionId,
  ]
  for (const cand of candidates) {
    if (typeof cand === 'string' && cand && cand !== session.id) return cand
  }
  return undefined
}

/**
 * Inspect whether `id` already corresponds to a persisted/historical session on disk.
 * Fail-safe: returns true whenever an existing directory cannot be proven brand-new.
 */
function isLikelyExistingSessionOnDiskSync(id) {
  const now = Date.now()
  const cacheFile = projCachePath(id)
  if (existsSync(cacheFile)) {
    try {
      const cst = statSync(cacheFile)
      if (cst.mtimeMs < processBootTime - 5000 || now - cst.mtimeMs > AUTO_ENABLE_FRESH_WINDOW_MS) {
        return true
      }
      if (cst.size > 512) return true
      const rawCache = readFileSync(cacheFile, 'utf8').trim()
      if (rawCache && rawCache !== '{}') {
        const parsed = JSON.parse(rawCache)
        const hasHistory =
          (Array.isArray(parsed?.messages) && parsed.messages.length > 0) ||
          (Array.isArray(parsed?.events) && parsed.events.length > 0) ||
          (typeof parsed?.eventCount === 'number' && parsed.eventCount > 0) ||
          (typeof parsed?.seq === 'number' && parsed.seq > 0) ||
          (typeof parsed?.createdAt === 'number' && (parsed.createdAt < processBootTime - 5000 || now - parsed.createdAt > AUTO_ENABLE_FRESH_WINDOW_MS))
        if (hasHistory) return true
      }
    } catch {
      return true
    }
  }
  const dir = findSessionDirOnDiskSync(id)
  if (!dir) return false
  try {
    const dirStat = statSync(dir)
    if (dirStat.mtimeMs < processBootTime - 5000 || now - dirStat.mtimeMs > AUTO_ENABLE_FRESH_WINDOW_MS) {
      return true
    }
    const items = readdirSync(dir, { withFileTypes: true })
    for (const item of items) {
      if (!item.isFile()) continue
      const full = join(dir, item.name)
      const st = statSync(full)
      if (st.mtimeMs < processBootTime - 5000 || now - st.mtimeMs > AUTO_ENABLE_FRESH_WINDOW_MS) {
        return true
      }
      if (ZSTD_EXT_RE.test(item.name)) {
        if (st.size > 64 * 1024) return true
        const buf = readFileSync(full)
        if (buf.length === 0) continue
        const firstEnd = nextZstdFrameEnd(buf, 0)
        // Multiple frames means events were already appended -> existing/resumed session.
        if (firstEnd <= 0 || firstEnd < buf.length) return true
        if (typeof zlib.zstdDecompressSync !== 'function') return true
        const firstText = zlib.zstdDecompressSync(buf.subarray(0, firstEnd), { maxOutputLength: 64 * 1024 }).toString('utf8')
        const lines = firstText.split('\n').map(l => l.trim()).filter(Boolean)
        if (lines.length > 1) return true
        if (lines.length === 1) {
          const header = JSON.parse(lines[0])
          if (typeof header?.createdAt !== 'number') return true
          if (header.createdAt < processBootTime - 5000 || now - header.createdAt > AUTO_ENABLE_FRESH_WINDOW_MS) {
            return true
          }
        }
      } else if (item.name.endsWith('.jsonl')) {
        if (st.size > 64 * 1024) return true
        const lines = readFileSync(full, 'utf8').split('\n').map(l => l.trim()).filter(Boolean)
        if (lines.length > 1) return true
        if (lines.length === 1) {
          const header = JSON.parse(lines[0])
          if (typeof header?.createdAt !== 'number') return true
          if (header.createdAt < processBootTime - 5000 || now - header.createdAt > AUTO_ENABLE_FRESH_WINDOW_MS) {
            return true
          }
        }
      }
    }
    return false
  } catch {
    return true
  }
}

/**
 * Synchronously handle session creation:
 * 1. Child/subagent sessions inherit incognito switches from an incognito (or burned) parent session.
 * 2. When `autoEnableNewSessions` is on, auto-enable ONLY genuinely brand-new sessions (never resumed old ones).
 */
function maybeAutoEnable(session) {
  const reg = registry()
  const id = session?.id
  if (typeof id !== 'string' || !SAFE_SESSION_ID.test(id) || WIN_RESERVED_NAME.test(id)) return false
  if (reg.map.has(id)) return false

  const parentId = parentSessionIdOf(session)
  if (parentId) {
    const parentEntry = entryFor(parentId)
    if (parentEntry) {
      setOwnedSession(id, {
        injectMemory: Boolean(parentEntry.injectMemory),
        writeMemory: Boolean(parentEntry.writeMemory),
        burnAfterRead: Boolean(parentEntry.burnAfterRead),
        since: Date.now(),
        inheritedFrom: parentId,
      })
      persistRuntimeState().catch(() => {})
      return true
    }
    if (reg.burned.has(parentId)) {
      setOwnedSession(id, {
        injectMemory: false,
        writeMemory: false,
        burnAfterRead: true,
        since: Date.now(),
        inheritedFrom: parentId,
      })
      persistRuntimeState().catch(() => {})
      return true
    }
  }

  if (reg.autoEnable !== true) return false
  if (session?.isResumed === true || session?.restored === true) return false
  if (Array.isArray(session?.events) && session.events.length > 0) return false
  if (typeof session?.sequence === 'number' && session.sequence > 0) return false
  if (typeof session?.lastSeq === 'number' && session.lastSeq > 0) return false
  const createdAt = session?.header?.createdAt ?? session?.createdAt
  if (typeof createdAt === 'number') {
    const now = Date.now()
    if (createdAt < processBootTime - 5000 || now - createdAt > AUTO_ENABLE_FRESH_WINDOW_MS) {
      return false
    }
  }
  if (isLikelyExistingSessionOnDiskSync(id)) return false
  const mode = coerceMode(reg.defaultMode)
  setOwnedSession(id, {
    ...mode,
    since: Date.now(),
  })
  persistRuntimeState().catch(() => {})
  return true
}

const CORDIS_EFFECT = Symbol.for('cordis.effect')

async function runMatchingDisposables(disposables, expectedLabel) {
  if (!disposables || typeof disposables[Symbol.iterator] !== 'function') return false
  let ran = false
  for (const dispose of [...disposables]) {
    try {
      if (typeof dispose === 'function' && dispose?.[CORDIS_EFFECT]?.label === expectedLabel) {
        await dispose()
        ran = true
      }
    } catch {
      /* continue teardown even if one disposer throws */
    }
  }
  return ran
}

async function teardownLiveSession(ctx, id) {
  let tornDown = false
  try {
    const sc = unwrap(service(ctx, 'sessionController'))
    if (await runMatchingDisposables(sc?.ctx?.fiber?._disposables, `agentLoop.lifecycle(${id})`)) {
      tornDown = true
    }
  } catch {
    /* optional service */
  }
  if (!tornDown) {
    try {
      const al = unwrap(service(ctx, 'agentLoop'))
      if (await runMatchingDisposables(al?.runtime?.ctx?.fiber?._disposables, `agentLoop.scope(${id})`)) {
        tornDown = true
      } else if (await runMatchingDisposables(al?.ctx?.fiber?._disposables, `agentLoop.scope(${id})`)) {
        tornDown = true
      }
    } catch {
      /* optional service */
    }
  }
  // Fallback cleanup if the live agent/session/writer is still attached outside AgentLoop lifecycle.
  try {
    const agentsRaw = unwrap(service(ctx, 'agents'))
    if (agentsRaw?.store instanceof Map && agentsRaw.store.has(id) && typeof agentsRaw.detachEntered === 'function') {
      await agentsRaw.detachEntered(agentsRaw.store.get(id))
    }
  } catch {
    /* optional service */
  }
  try {
    const sessionsRaw = unwrap(service(ctx, 'sessions'))
    if (sessionsRaw?.store instanceof Map && sessionsRaw.store.has(id)) {
      const liveSession = sessionsRaw.store.get(id)
      if (typeof liveSession?.detach === 'function') liveSession.detach()
    }
  } catch {
    /* optional service */
  }
  try {
    const persistRaw = unwrap(service(ctx, 'sessionPersistence'))
    const writer = persistRaw?.tracker?.writers instanceof Map ? persistRaw.tracker.writers.get(id) : undefined
    if (writer && typeof writer.close === 'function') {
      await writer.close().catch(() => {})
    }
  } catch {
    /* optional service */
  }
}

async function evictProjCacheDomain(ctx, id) {
  try {
    const sd = unwrap(service(ctx, 'storageDomain'))
    const projDomain = typeof sd?.get === 'function' ? sd.get('session_projcache') : undefined
    const projTable = typeof projDomain?.table === 'function' ? projDomain.table('sessions') : undefined
    if (projTable && typeof projTable.delete === 'function') {
      await projTable.delete(id)
      return true
    }
  } catch {
    /* optional storageDomain service */
  }
  return false
}

async function evictWorkspaceRegistry(ctx, id) {
  const wsReg = service(ctx, 'workspaceRegistry')
  if (!wsReg) return
  try {
    if (typeof wsReg.list === 'function') {
      const list = wsReg.list()
      if (list && typeof list[Symbol.iterator] === 'function') {
        for (const ws of list) {
          if (typeof ws?.detachSession === 'function') {
            await ws.detachSession(id).catch(() => {})
          }
        }
      }
    }
  } catch {
    /* best effort */
  }
  try {
    if (typeof wsReg.unpinSession === 'function') {
      await wsReg.unpinSession(id).catch(() => {})
    }
  } catch {
    /* best effort */
  }
  try {
    if (typeof wsReg.unarchiveSession === 'function') {
      await wsReg.unarchiveSession(id).catch(() => {})
    }
  } catch {
    /* best effort */
  }
  try {
    const wsRaw = unwrap(wsReg)
    wsRaw?.headers?.delete?.(id)
    wsRaw?.sessionPaths?.delete?.(id)
    wsRaw?.missingSessionPaths?.delete?.(id)
    wsRaw?.invalidSessionPaths?.delete?.(id)
  } catch {
    /* best effort */
  }
}

async function cleanupQueryIndex(ctx, id) {
  let cleaned = false
  try {
    const sq = unwrap(service(ctx, 'sessionQuery'))
    if (sq) {
      if (sq._observations?.cache instanceof Map && sq._observations.cache.delete(id)) {
        cleaned = true
      }
      if (sq._db && typeof sq._deleteSession === 'function') {
        if (typeof sq._serialized === 'function') {
          await sq._serialized(undefined, async () => {
            if (sq._db) {
              sq._deleteSession('live', id)
              sq._deleteSession('persisted', id)
            }
          }).catch(() => {})
          cleaned = true
        } else {
          sq._deleteSession('live', id)
          sq._deleteSession('persisted', id)
          cleaned = true
        }
      }
    }
  } catch {
    /* never fail burn due to optional query index service */
  }
  for (const key of ['sessionQuery', 'sessionSearch', 'sessionIndex']) {
    const svc = service(ctx, key)
    if (!svc) continue
    try {
      if (typeof svc.deleteSession === 'function') {
        await svc.deleteSession(id)
        cleaned = true
      } else if (typeof svc.removeSession === 'function') {
        await svc.removeSession(id)
        cleaned = true
      }
    } catch {
      /* never fail burn due to optional query index service */
    }
  }
  return cleaned
}

async function evictOverviewCache(id) {
  if (!id) return false
  const target = overviewCachePath()
  let parsed
  try {
    parsed = JSON.parse(await readFile(target, 'utf8'))
  } catch {
    return false
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.sessions)) return false
  const filtered = parsed.sessions.filter(item => item?.session?.id !== id)
  if (filtered.length === parsed.sessions.length) return false
  return atomicWriteJson(target, { ...parsed, sessions: filtered })
}

async function sweepBurnedOrphans(ctx) {
  let text
  try {
    text = await readFile(auditPath(), 'utf8')
  } catch {
    return 0
  }
  const burnedIds = new Set()
  for (const line of text.split('\n')) {
    const match = /\bburn(?:-retry)? session=([^\s]+) .*?\bok=true\b/u.exec(line)
    if (!match) continue
    const id = match[1]
    if (SAFE_SESSION_ID.test(id) && !WIN_RESERVED_NAME.test(id)) burnedIds.add(id)
  }
  if (burnedIds.size === 0) return 0
  const sessionsSvc = unwrap(service(ctx, 'sessions'))
  let swept = 0
  for (const id of burnedIds) {
    if (entryFor(id)) continue
    if (sessionsSvc?.store instanceof Map && sessionsSvc.store.has(id)) continue
    const cache = projCachePath(id)
    const cacheExists = await pathStillExists(cache)
    const dirExists = Boolean(await findSessionDirOnDisk(id))
    if (dirExists) continue
    if (!cacheExists) continue
    markBurned(id)
    await evictProjCacheDomain(ctx, id).catch(() => false)
    await rm(cache, { force: true, maxRetries: 4, retryDelay: 150 }).catch(() => {})
    await evictWorkspaceRegistry(ctx, id).catch(() => {})
    await cleanupQueryIndex(ctx, id).catch(() => false)
    await evictOverviewCache(id).catch(() => false)
    swept += 1
    await audit(`orphan-projcache-sweep session=${id} ok=true`)
  }
  return swept
}

async function burnOnce(ctx, id, reason) {
  const entry = entryFor(id)
  if (!entry) {
    return { ok: false, message: '该会话不在无痕登记表内，未做任何删除。' }
  }
  if (entry.burnAfterRead !== true) {
    return { ok: false, message: '该会话的阅后即焚是关闭的，未做任何删除。' }
  }

  const logPath = (await logPathOf(ctx, id)) ?? entry.logPath
  let directory
  if (typeof logPath === 'string' && logPath) {
    directory = dirname(logPath)
  } else {
    directory = await findSessionDirOnDisk(id)
  }
  if (!directory) {
    await audit(`burn session=${id} reason=${reason} ok=false problems=["log-path-unresolved"]`)
    return { ok: false, notFound: true, message: '无法解析该会话的日志路径，未删除任何文件。' }
  }

  // Validate before deleting: one refused target means nothing is touched.
  const problem = await sessionDirProblem(directory, id)
  if (problem) {
    await audit(`burn session=${id} reason=${reason} ok=false refused=true problem=${problem}`)
    return { ok: false, refused: true, message: `已拒绝删除：${problem}。未删除任何文件。` }
  }

  // Step 1: Mark burned FIRST so projection cache writes & sessionQuery immediately suppress this id.
  markBurned(id)
  const cache = projCachePath(id)
  setOwnedPendingBurn(id, { directory, reason, since: Date.now() })
  await persistRuntimeState()

  // Step 2: Stop running work (skip archiveSession when already triggered by workspace/session-archived).
  if (typeof ctx?.parallel === 'function') {
    await ctx.parallel('workspace/session-stop', { sessionId: id }).catch(() => {})
  }
  if (reason !== 'archived') {
    await archiveQuietly(ctx, id)
  }

  // Re-verify the exact entry reference after async waits (guards against concurrent re-enable / burn=off).
  if (entryFor(id) !== entry || entry.burnAfterRead !== true) {
    registry().burned.delete(id)
    removePendingBurnState(id)
    clearRetryTimer(id)
    await persistRuntimeState()
    await audit(`burn session=${id} reason=${reason} ok=false cancelled=state-changed`)
    return { ok: false, cancelled: true, message: '会话状态已变更，已取消焚毁。' }
  }

  const { ok, partial, removed, residuals, problems } = await executeBurnDeletion(ctx, id, directory, cache)
  if (ok) {
    removePendingBurnState(id)
    clearRetryTimer(id)
    if (registry().map.get(id) === entry) {
      removeSessionState(id)
    }
    await persistRuntimeState()
  } else {
    schedulePendingBurnRetry(ctx, id, 0)
  }
  await audit(
    `burn session=${id} reason=${reason} ok=${ok} partial=${partial} removed=${JSON.stringify(removed)} residuals=${JSON.stringify(residuals)} problems=${JSON.stringify(problems)}`,
  )
  let message
  if (ok && !partial) {
    message = `已焚毁本会话的本地记录（${removed.length} 项）。`
  } else if (ok && partial) {
    message = `已删除本会话目录与缓存（${removed.length} 项），但存在以下残留：${residuals.join('；')}。`
  } else {
    const tail = residuals.length > 0 ? `；另有残留：${residuals.join('；')}` : ''
    message = `焚毁未完成：${problems.join('；')}${tail}`
  }
  return {
    ok,
    partial,
    removed,
    residuals,
    problems,
    message,
  }
}

/**
 * Reap a `burn=on` session left behind by an abrupt process exit on the previous run.
 */
async function reapStartupBurn(ctx, id, entry) {
  const result = await burn(ctx, id, 'startup-reap')
  if (result.notFound) {
    markBurned(id)
    const cache = projCachePath(id)
    await evictProjCacheDomain(ctx, id).catch(() => false)
    await evictWorkspaceRegistry(ctx, id).catch(() => {})
    await cleanupQueryIndex(ctx, id).catch(() => false)
    await rm(cache, { force: true, maxRetries: 4, retryDelay: 150 }).catch(() => {})
    await purgeSessionSpool(id).catch(() => ({ purged: 0, skippedLocked: 0 }))
    await evictOverviewCache(id).catch(() => false)
    if (registry().map.get(id) === entry) {
      removeSessionState(id)
      await persistRuntimeState()
    }
    await audit(`burn-startup-reap session=${id} ok=true dirMissing=true`)
  }
  return result
}

// ---------------------------------------------------------------------------
// Prompt hint (soft layer; the tool guard below is the hard layer)
// ---------------------------------------------------------------------------

const HINT_NAME = 'incognito'
const hints = new WeakMap()
const activeAgents = new Map()

function promptService(ctx, agent) {
  const presets = service(ctx, 'agentPresets')
  if (presets && typeof presets.serviceFor === 'function') {
    try {
      const scoped = presets.serviceFor(agent, 'systemPrompt')
      if (scoped) return scoped
    } catch {
      /* fall through */
    }
  }
  const scopedCtx = agent?.ctx
  if (scopedCtx) {
    const direct = service(scopedCtx, 'systemPrompt')
    if (direct) return direct
  }
  return undefined
}

function hintText(mode) {
  const lines = ['## 无痕模式', '本会话处于无痕模式（incognito）。']
  if (!mode.injectMemory) {
    lines.push('- 本会话未带入历史记忆。不要调用 memory_recall、memory_smart_search、memory_lesson_recall 或 memory_sessions 检索长期记忆。')
  }
  if (!mode.writeMemory) {
    lines.push('- 本会话不写入共享记忆。不要调用 memory_save、memory_lesson_save、memory_consolidate 或 memory_reflect；对话内容不会被上报。')
  }
  if (mode.burnAfterRead) {
    lines.push('- 本会话结束后，本地会话记录会被彻底删除，无法再恢复或续接。')
  }
  return lines.join('\n')
}

function dropHint(agent) {
  const disposer = hints.get(agent)
  if (typeof disposer !== 'function') return
  hints.delete(agent)
  try {
    disposer()
  } catch {
    /* already disposed */
  }
}

function installHint(ctx, agent, mode) {
  if (!agent) return
  dropHint(agent)
  const prompt = promptService(ctx, agent)
  if (!prompt || typeof prompt.context !== 'function') return
  try {
    const disposer = prompt.context({
      name: HINT_NAME,
      order: 92,
      required: true,
      text: () => {
        const live = entryFor(agent?.session?.id) ?? mode
        return hintText(live)
      },
    })
    if (typeof disposer === 'function') hints.set(agent, disposer)
  } catch {
    /* a scoped registration that does not apply only drops the soft layer */
  }
}

// ---------------------------------------------------------------------------
// Enable / disable / status
// ---------------------------------------------------------------------------

async function enableSession(ctx, target, mode, note) {
  const id = target?.id
  if (typeof id !== 'string' || !id) return { kind: 'error', text: '当前没有活动会话，无法开启无痕模式。' }
  if (!SAFE_SESSION_ID.test(id) || WIN_RESERVED_NAME.test(id)) {
    return { kind: 'error', text: '无效的会话 ID，无法开启无痕模式。' }
  }
  const logPath = await logPathOf(ctx, id)
  registry().burned.delete(id)
  setOwnedSession(id, {
    injectMemory: mode.injectMemory,
    writeMemory: mode.writeMemory,
    burnAfterRead: mode.burnAfterRead,
    since: Date.now(),
    cwd: target?.cwd,
    logPath,
  })
  if (!mode.burnAfterRead) {
    removePendingBurnState(id)
    clearRetryTimer(id)
  }
  const statePersisted = await persistRuntimeState()
  let spoolResult = { purged: 0, skippedLocked: 0 }
  if (!mode.writeMemory) {
    spoolResult = await purgeSessionSpool(id).catch(() => ({ purged: 0, skippedLocked: 0 }))
  }
  const agent = target?.agent ?? activeAgents.get(id)
  installHint(ctx, agent, mode)
  const hasPriorHistory = mode.burnAfterRead ? (Boolean(logPath) || isLikelyExistingSessionOnDiskSync(id)) : false
  // Drop any pre-existing session_projcache row via official storageDomain API so cold stats do not linger while incognito.
  await evictProjCacheDomain(ctx, id).catch(() => false)
  await audit(`on session=${id} ${JSON.stringify(mode)} logResolved=${Boolean(logPath)} persisted=${statePersisted}`)
  const lines = [`无痕模式已开启（本会话）：${describeMode(mode)}`]
  if (note) lines.push(note)
  const hydrateNote = consumeCommandHydrateWarning()
  if (hydrateNote) lines.push(hydrateNote)
  const cfgNote = formatConfigWarning()
  if (cfgNote) lines.push(cfgNote)
  if (mode.burnAfterRead) {
    if (hasPriorHistory) {
      lines.push('注意：本会话已开启阅后即焚——直接关闭/释放会话、归档或执行 /incognito off confirm 时，将永久删除整场会话目录（包含开启无痕前的全部历史记录）。如需保留历史请立即改为 /incognito on burn=off。')
    } else {
      lines.push('提示：阅后即焚已开启，关闭/释放会话或归档时将自动永久删除本会话全部本地记录（如需保留请用 /incognito on burn=off）。')
    }
  }
  if (!statePersisted) {
    lines.push('警告：无痕状态写入 sessions.json 失败，重启 DSH 后状态将丢失。')
  }
  if (spoolResult.skippedLocked > 0) {
    lines.push(`注意：有 ${spoolResult.skippedLocked} 个 spool 待发文件当前被锁定，已安排后台重试清理。`)
  }
  if (!logPath && mode.burnAfterRead) {
    lines.push('注意：当前还解析不到本会话的日志路径，焚毁时会重新解析。')
  }
  if (!mode.writeMemory) {
    const hs = runtimeHookHandshake()
    const disk = await hookGuardState()
    if (!hs.live) {
      if (disk === 'patched') {
        lines.push('警告：磁盘上的 agentmemory 补丁已就位，但当前运行进程尚未加载，请重启 DSH 使上报拦截生效。')
      } else if (disk === 'unpatched' || disk === 'partial') {
        lines.push('警告：agentmemory-hooks 补丁未完整就位，上报拦截尚未生效，请运行 scripts/patch-agentmemory.mjs 并重启 DSH。')
      } else {
        lines.push('警告：未检测到运行中的 agentmemory 守卫握手（且未在常见路径找到 dsh.mjs）。如已安装 agentmemory，请运行 scripts/patch-agentmemory.mjs --file <路径> 并重启 DSH。')
      }
    } else if (!hs.complete && disk !== 'patched') {
      lines.push(`警告：运行中钩子守卫不完整（当前：${hs.active.join(', ') || '无'}），请运行 scripts/patch-agentmemory.mjs 并重启 DSH。`)
    }
  }
  return { kind: 'success', text: lines.join('\n') }
}

async function enable(ctx, invocation, mode, note) {
  const session = sessionOf(invocation)
  return enableSession(ctx, { id: session?.id, cwd: session?.header?.cwd, agent: invocation?.agent }, mode, note)
}

const CONFIRM_WORDS = new Set(['confirm', '确认', '--confirm'])

async function disableSession(ctx, target, options = {}) {
  const id = target?.id
  if (typeof id !== 'string' || !id) return { kind: 'error', text: '当前没有活动会话。' }
  if (!SAFE_SESSION_ID.test(id) || WIN_RESERVED_NAME.test(id)) {
    return { kind: 'error', text: '已拒绝删除：会话 id 包含非法路径字符或保留名。' }
  }
  if (!entryFor(id)) await syncSessionsFromDiskIfChanged()
  const entry = entryFor(id)
  if (!entry) return { kind: 'success', text: '当前会话不在无痕模式，未做改动。' }

  let confirmed = Boolean(options.confirmed)
  const modeTokens = []
  for (const token of options.tokens ?? []) {
    if (CONFIRM_WORDS.has(String(token).toLowerCase())) {
      confirmed = true
    } else {
      modeTokens.push(token)
    }
  }

  let effectiveBurn = entry.burnAfterRead === true
  if (typeof options.burnAfterRead === 'boolean') {
    effectiveBurn = options.burnAfterRead
  }
  if (modeTokens.length > 0) {
    const { mode, errors } = parseModeTokens(modeTokens, entry)
    if (errors.length) return { kind: 'error', text: errors.join('\n') }
    effectiveBurn = mode.burnAfterRead === true
  }

  if (effectiveBurn && !confirmed) {
    return {
      kind: 'error',
      text: [
        '警告：当前会话已开启阅后即焚，退出无痕将永久删除整个会话目录（包含开启无痕之前的全部历史记录）。',
        '  - 确认退出并永久删除：/incognito off confirm',
        '  - 仅退出无痕但保留本地记录：/incognito off burn=off',
      ].join('\n'),
    }
  }

  if (entry.burnAfterRead !== effectiveBurn) {
    setOwnedSession(id, { ...entry, burnAfterRead: effectiveBurn })
    await persistRuntimeState()
  }

  dropHint(target?.agent ?? activeAgents.get(id))
  if (effectiveBurn) {
    const result = await burn(ctx, id, 'exit')
    if (result.ok) {
      return {
        kind: 'success',
        text: result.partial ? `已退出无痕，${result.message}` : `已退出无痕。${result.message}`,
      }
    }
    if (result.cancelled) return { kind: 'success', text: result.message }
    return {
      kind: 'error',
      text: `已退出无痕，但${result.message}\n本会话仍登记为待焚毁，可用 /incognito burn now 重试。`,
    }
  }
  removeSessionState(id)
  removePendingBurnState(id)
  clearRetryTimer(id)
  await persistRuntimeState()
  await audit(`off session=${id} burn=off`)
  return { kind: 'success', text: '已退出无痕，本地记录保持原样。' }
}

async function disable(ctx, invocation, tokens = []) {
  return disableSession(ctx, { id: sessionIdOf(invocation), agent: invocation?.agent }, { tokens })
}

async function buildStatusPayload(ctx, id) {
  const cfg = await readConfig()
  const defaults = coerceMode(cfg)
  if (id && !entryFor(id)) await syncSessionsFromDiskIfChanged()
  const entry = id ? entryFor(id) : undefined
  const hs = runtimeHookHandshake()
  const guard = await hookGuardState()
  const warnings = []
  if (hydrateWarning) {
    warnings.push({
      code: hydrateWarning.code,
      error: hydrateWarning.error,
      backupPath: hydrateWarning.backupPath,
      message: formatHydrateWarning(hydrateWarning),
    })
  }
  if (configWarning) {
    warnings.push({
      code: configWarning.code,
      error: configWarning.error,
      path: configWarning.path,
      message: formatConfigWarning(configWarning),
    })
  }
  const warningPayload = warnings.length > 0
    ? {
        code: warnings[0].code,
        error: warnings[0].error,
        backupPath: warnings[0].backupPath,
        message: warnings.map(w => w.message).join('\n'),
        all: warnings,
      }
    : null
  return {
    entry,
    cfg,
    defaults,
    hs,
    guard,
    warningPayload,
    json: {
      active: Boolean(entry),
      mode: entry ? coerceMode(entry) : null,
      defaults,
      autoEnable: Boolean(cfg.autoEnableNewSessions),
      hook: {
        live: hs.live,
        complete: hs.complete,
        active: hs.active,
        disk: guard,
      },
      warning: warningPayload,
    },
  }
}

async function status(ctx, invocation, tokens = []) {
  const id = sessionIdOf(invocation)
  if (!id) return { kind: 'error', text: '当前没有活动会话。' }
  const { entry, defaults, hs, guard, warningPayload, json } = await buildStatusPayload(ctx, id)
  if (tokens[0]?.toLowerCase() === 'json') {
    return {
      kind: 'success',
      text: JSON.stringify(json),
    }
  }
  const lines = []
  if (warningPayload) {
    lines.push(warningPayload.message)
  }
  if (!entry) {
    lines.push(`当前会话：不在无痕模式`)
  } else {
    const live = path => (typeof path === 'string' && path ? path : '尚未解析')
    lines.push(`当前会话：无痕模式已开启（${describeMode(entry)}）`)
    lines.push(`开启时间：${new Date(entry.since).toLocaleString()}`)
    lines.push(`日志路径：${live((await logPathOf(ctx, id)) ?? entry.logPath)}`)
  }
  lines.push(`本机默认：${describeMode(defaults)}`)
  lines.push(
    hs.complete
      ? `上报拦截：已就位（运行中钩子已握手，${REQUIRED_GUARDS.length}/${REQUIRED_GUARDS.length} 守卫已激活）`
      : hs.live
        ? `上报拦截：运行中钩子已握手（已激活：${hs.active.join(', ') || '尚无事件触发'}）`
        : guard === 'patched'
          ? '上报拦截：磁盘已打补丁，但当前运行进程未握手（请重启 DSH 或确认同一进程加载）'
          : guard === 'partial'
            ? '上报拦截：部分缺失 —— 请重新运行 scripts/patch-agentmemory.mjs 并重启 DSH'
            : guard === 'unpatched'
              ? '上报拦截：未就位 —— agentmemory-hooks 仍会上报，跑 scripts/patch-agentmemory.mjs'
              : '上报拦截：未找到 agentmemory 集成本体',
  )
  lines.push(`配置文件：${configPath()}`)
  lines.push(`焚毁审计：${auditPath()}`)
  return { kind: 'success', text: lines.join('\n') }
}

async function defaultCommand(invocation, tokens) {
  if (tokens.length === 0) {
    const current = await readConfig()
    const lines = []
    const cfgWarn = formatConfigWarning()
    if (cfgWarn) lines.push(cfgWarn)
    lines.push(
      `已保存的默认组合：${describeMode(current)}`,
      `新会话自动开启：${current.autoEnableNewSessions ? '开' : '关'}`,
      `配置文件：${configPath()}`,
      '用 /incognito default inject=on write=off burn=on auto=off 修改。',
    )
    return {
      kind: 'success',
      text: lines.join('\n'),
    }
  }
  const { mode, errors } = parseModeTokens(tokens, await readConfig())
  if (errors.length) return { kind: 'error', text: errors.join('\n') }
  const { mode: saved, config: savedCfg, persisted } = await writeDefaultMode(mode)
  if (!persisted) {
    return { kind: 'error', text: `默认组合写入磁盘失败（${configPath()}），请检查目录权限。` }
  }
  return {
    kind: 'success',
    text: `默认组合已保存：${describeMode(saved)}（新会话自动开启=${savedCfg.autoEnableNewSessions ? '开' : '关'}）`,
  }
}

async function burnCommand(ctx, invocation, tokens) {
  const id = sessionIdOf(invocation)
  if (!id) return { kind: 'error', text: '当前没有活动会话。' }
  const force = tokens.some(token => ['now', '立即', '强制'].includes(token.toLowerCase()))
  if (!force) {
    const entry = entryFor(id) ?? { injectMemory: true, writeMemory: true, burnAfterRead: true }
    setOwnedSession(id, {
      ...entry,
      burnAfterRead: true,
      since: entry.since ?? Date.now(),
      cwd: entry.cwd ?? sessionOf(invocation)?.header?.cwd,
      logPath: entry.logPath ?? (await logPathOf(ctx, id)),
    })
    await persistRuntimeState()
    return {
      kind: 'success',
      text: '已标记：本会话结束时焚毁本地记录（含开启前全部历史，未改动记忆带入/写入开关）。\n要现在删除请用 /incognito burn now。',
    }
  }
  const entry = entryFor(id)
  if (!entry) {
    setOwnedSession(id, {
      injectMemory: true,
      writeMemory: true,
      burnAfterRead: true,
      since: Date.now(),
      cwd: sessionOf(invocation)?.header?.cwd,
      logPath: await logPathOf(ctx, id),
    })
    await persistRuntimeState()
  }
  const result = await burn(ctx, id, 'manual-now')
  return { kind: result.ok ? 'success' : 'error', text: result.message }
}

async function logsCommand() {
  try {
    const text = await readFile(auditPath(), 'utf8')
    const lines = text.trimEnd().split('\n').slice(-15)
    return { kind: 'success', text: `最近 ${lines.length} 条焚毁审计：\n${lines.join('\n')}` }
  } catch {
    return { kind: 'success', text: `还没有焚毁审计记录（${auditPath()}）。` }
  }
}

// ---------------------------------------------------------------------------
// Interactive form
// ---------------------------------------------------------------------------

function questionFor(key, label, defaultOn) {
  return {
    id: key,
    header: label,
    question: `本会话是否${label}？`,
    detail: `默认：${defaultOn ? '开' : '关'}。不选择则沿用默认。`,
    options: [
      { label: '开', description: '本次开启' },
      { label: '关', description: '本次关闭' },
    ],
  }
}

async function interactive(ctx, invocation) {
  const base = await readDefaultMode()
  const questions = service(ctx, 'userQuestions')
  if (!questions || typeof questions.ask !== 'function' || !invocation.agent) {
    return enable(ctx, invocation, base, '未连接到可交互界面，已按默认组合开启。')
  }
  let answer
  try {
    answer = await questions.ask({
      agent: invocation.agent,
      signal: invocation.signal,
      questions: [
        questionFor('injectMemory', '带入历史记忆', base.injectMemory),
        questionFor('writeMemory', '写入共享记忆', base.writeMemory),
        questionFor('burnAfterRead', '阅后即焚', base.burnAfterRead),
      ],
    })
  } catch (error) {
    const code = error?.code
    if (code === 'ASK_ABORTED' || invocation.signal?.aborted) {
      return { kind: 'success', text: '已取消，未开启无痕模式。' }
    }
    if (code === 'NO_PROVIDER') {
      return enable(ctx, invocation, base, `未取得交互界面（${code}），已按默认组合开启。`)
    }
    throw error
  }
  const mode = { ...base }
  for (const item of answer?.answers ?? []) {
    if (!SWITCHES.includes(item.id)) continue
    const picked = Array.isArray(item.selected) && item.selected.length > 0 ? item.selected[0] : undefined
    const value = picked === '开' ? true : picked === '关' ? false : parseBoolean(item.custom)
    if (value !== undefined) mode[item.id] = value
  }
  return enable(ctx, invocation, mode)
}

// ---------------------------------------------------------------------------
// Command dispatch
// ---------------------------------------------------------------------------

async function handle(ctx, invocation) {
  const raw = String(invocation.rawInput ?? '').trim()
  if (!raw) return interactive(ctx, invocation)
  const [head, ...rest] = raw.split(/\s+/u)
  switch (head.toLowerCase()) {
    case 'on':
    case 'open':
    case '开':
    case '开启': {
      const { mode, errors } = parseModeTokens(rest, await readDefaultMode())
      if (errors.length) return { kind: 'error', text: errors.join('\n') }
      return enable(ctx, invocation, mode)
    }
    case 'off':
    case 'exit':
    case 'close':
    case '关':
    case '关闭':
      return disable(ctx, invocation, rest)
    case 'status':
    case 'state':
    case '状态':
      return status(ctx, invocation, rest)
    case 'default':
    case '默认':
      return defaultCommand(invocation, rest)
    case 'burn':
    case '焚':
    case '焚毁':
      return burnCommand(ctx, invocation, rest)
    case 'logs':
    case '日志':
      return logsCommand()
    case 'help':
    case '帮助':
      return { kind: 'success', text: USAGE }
    default:
      return { kind: 'error', text: USAGE }
  }
}

// ---------------------------------------------------------------------------
// Silent Host HTTP API (avoids appending command/run & command/done into chat)
// ---------------------------------------------------------------------------

function authorityHostname(authority) {
  if (typeof authority !== 'string') return ''
  const raw = authority.trim().toLowerCase()
  if (!raw) return ''
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']')
    return end > 1 ? raw.slice(1, end) : ''
  }
  const colon = raw.lastIndexOf(':')
  return colon > 0 && raw.indexOf(':') === colon ? raw.slice(0, colon) : raw
}

function isLoopbackHostname(hostname) {
  if (!hostname) return false
  return hostname === 'localhost' || hostname === '::1' || /^127(?:\.\d{1,3}){3}$/u.test(hostname)
}

function hostTrustedSet(ctx, webServer) {
  const names = new Set()
  const add = value => {
    const name = authorityHostname(value)
    if (name) names.add(name)
  }
  if (typeof webServer?.host === 'string') add(webServer.host)
  const conn = service(ctx, 'connection')
  if (Array.isArray(conn?.trustedHosts)) {
    for (const entry of conn.trustedHosts) add(entry)
  }
  return names
}

function sendJsonResponse(response, statusCode, payload) {
  response.writeHead(statusCode, {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
  })
  response.end(JSON.stringify(payload))
}

function allowIncognitoHttpRequest(request, response, trusted) {
  const host = String(request?.headers?.host ?? '').trim()
  const hostname = authorityHostname(host)
  if (!host || !(isLoopbackHostname(hostname) || trusted.has(hostname))) {
    sendJsonResponse(response, 403, { ok: false, error: 'cross-origin blocked' })
    return false
  }
  const site = String(request?.headers?.['sec-fetch-site'] ?? '').toLowerCase()
  if (site === 'cross-site') {
    sendJsonResponse(response, 403, { ok: false, error: 'cross-origin blocked' })
    return false
  }
  const origin = String(request?.headers?.origin ?? '').trim()
  if (origin === 'null') {
    sendJsonResponse(response, 403, { ok: false, error: 'cross-origin blocked' })
    return false
  }
  if (origin) {
    try {
      if (new URL(origin).host.toLowerCase() !== host.toLowerCase()) {
        sendJsonResponse(response, 403, { ok: false, error: 'cross-origin blocked' })
        return false
      }
    } catch {
      sendJsonResponse(response, 403, { ok: false, error: 'cross-origin blocked' })
      return false
    }
  }
  return true
}

async function readHttpJsonBody(request, maxBytes = 64 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buf.length
    if (size > maxBytes) throw new Error('request body too large')
    chunks.push(buf)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  return JSON.parse(raw)
}

function installHttpRoutes(ctx, ready) {
  if (typeof ctx.inject !== 'function') return
  ctx.inject(['webServer'], host => {
    host.effect(() => {
      if (!host.webServer || typeof host.webServer.register !== 'function') return () => {}
      const dispose = host.webServer.register({
        kind: 'prefix',
        path: '/dsh-incognito/api',
        handler: async (request, response) => {
          const trusted = hostTrustedSet(ctx, host.webServer)
          if (!allowIncognitoHttpRequest(request, response, trusted)) return
          await ready
          const method = String(request.method ?? 'GET').toUpperCase()
          const parsedUrl = new URL(request.url || '/dsh-incognito/api', `http://${request.headers?.host || '127.0.0.1'}`)
          const tail = parsedUrl.pathname.replace(/^\/dsh-incognito\/api\/?/u, '').replace(/\/+$/u, '')

          if (method === 'GET' && (tail === '' || tail === 'status')) {
            const sessionId = parsedUrl.searchParams.get('sessionId') || ''
            const { json } = await buildStatusPayload(ctx, sessionId || undefined)
            sendJsonResponse(response, 200, { ok: true, ...json })
            return
          }

          if (method !== 'POST') {
            response.writeHead(405, { allow: 'GET, POST', 'cache-control': 'no-store' })
            response.end()
            return
          }

          if (String(request.headers?.['x-dsh-incognito'] ?? '') !== '1') {
            sendJsonResponse(response, 400, { ok: false, error: 'missing x-dsh-incognito header' })
            return
          }

          let body
          try {
            body = await readHttpJsonBody(request)
          } catch (error) {
            sendJsonResponse(response, 400, { ok: false, error: String(error?.message ?? error) })
            return
          }
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            sendJsonResponse(response, 400, { ok: false, error: 'invalid JSON body' })
            return
          }

          if (tail === 'enable') {
            const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : ''
            const base = await readDefaultMode()
            const mode = {
              injectMemory: typeof body.injectMemory === 'boolean' ? body.injectMemory : base.injectMemory,
              writeMemory: typeof body.writeMemory === 'boolean' ? body.writeMemory : base.writeMemory,
              burnAfterRead: typeof body.burnAfterRead === 'boolean' ? body.burnAfterRead : base.burnAfterRead,
            }
            const result = await enableSession(ctx, { id: sessionId }, mode)
            const statusPayload = (await buildStatusPayload(ctx, sessionId || undefined)).json
            sendJsonResponse(response, result.kind === 'success' ? 200 : 400, {
              ok: result.kind === 'success',
              kind: result.kind,
              text: result.text,
              status: statusPayload,
            })
            return
          }

          if (tail === 'disable') {
            const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : ''
            const result = await disableSession(
              ctx,
              { id: sessionId },
              {
                burnAfterRead: typeof body.burnAfterRead === 'boolean' ? body.burnAfterRead : undefined,
                confirmed: body.confirm === true,
              },
            )
            const statusPayload = (await buildStatusPayload(ctx, sessionId || undefined)).json
            sendJsonResponse(response, result.kind === 'success' ? 200 : 400, {
              ok: result.kind === 'success',
              kind: result.kind,
              text: result.text,
              status: statusPayload,
            })
            return
          }

          if (tail === 'default') {
            const patch = {}
            if (typeof body.injectMemory === 'boolean') patch.injectMemory = body.injectMemory
            if (typeof body.writeMemory === 'boolean') patch.writeMemory = body.writeMemory
            if (typeof body.burnAfterRead === 'boolean') patch.burnAfterRead = body.burnAfterRead
            if (typeof body.autoEnableNewSessions === 'boolean') patch.autoEnableNewSessions = body.autoEnableNewSessions
            const { mode: saved, config: savedCfg, persisted } = await writeDefaultMode(patch)
            if (!persisted) {
              sendJsonResponse(response, 500, { ok: false, kind: 'error', text: `默认组合写入磁盘失败（${configPath()}），请检查目录权限。` })
              return
            }
            sendJsonResponse(response, 200, {
              ok: true,
              kind: 'success',
              text: `默认组合已保存：${describeMode(saved)}（新会话自动开启=${savedCfg.autoEnableNewSessions ? '开' : '关'}）`,
              defaults: saved,
              autoEnable: Boolean(savedCfg.autoEnableNewSessions),
            })
            return
          }

          sendJsonResponse(response, 404, { ok: false, error: 'unknown incognito api route' })
        },
      })
      return () => {
        try {
          if (typeof dispose === 'function') dispose()
        } catch {
          /* ignore */
        }
      }
    }, 'incognito http api')
  })
}

// ---------------------------------------------------------------------------
// Generic Active Incognito Hiding (Visibility & Persistence Guards)
// ---------------------------------------------------------------------------

function installVisibilityGuards(ctx, ready) {
  if (typeof ctx?.inject !== 'function') return

  const safeInject = (deps, label, install) => {
    try {
      ctx.inject(deps, host => {
        host.effect(() => {
          const disposers = []
          try {
            install(host, disposers)
          } catch {
            /* optional DSH internal shape may differ across versions */
          }
          return () => {
            for (const dispose of disposers.reverse()) {
              try {
                dispose()
              } catch {
                /* ignore */
              }
            }
          }
        }, label)
      })
    } catch {
      /* never fail plugin load if optional service injection is unavailable */
    }
  }

  // 1) Allowlist ONLY DSH's core sidebar session list (NOT sidebar search).
  safeInject(['sessionController'], 'incognito sidebar allowlist', (host, disposers) => {
    const sc = unwrap(host.sessionController)
    if (!sc?.listState) return
    patchMethod(
      sc.listState,
      'list',
      orig => function incognitoAllowSidebarList(...args) {
        return coreSidebarListAls.run(true, () => orig.apply(this, args))
      },
      disposers,
    )
  })

  // 2) Filter sessionQuery inner delegates so pre-bound callers (dsh-context, search, reference, tools)
  //    omit active incognito & burned sessions while active chat & deliverable cards keep working.
  safeInject(['sessionQuery'], 'incognito sessionQuery guard', (host, disposers) => {
    const sq = unwrap(host.sessionQuery)
    if (!sq) return

    if (sq._corpus && typeof sq._corpus === 'object') {
      patchMethod(
        sq._corpus,
        'listSessions',
        orig => async function incognitoFilterListSessions(...args) {
          const records = await orig.apply(this, args)
          if (!Array.isArray(records)) return records
          const allowActive = Boolean(coreSidebarListAls.getStore())
          return records.filter(rec => {
            const id = rec?.header?.id ?? rec?.id
            if (!id) return true
            if (isBurned(id)) return false
            if (!allowActive && entryFor(id) !== undefined) return false
            return true
          })
        },
        disposers,
      )

      patchMethod(
        sq._corpus,
        'projectMany',
        orig => async function incognitoFilterProjectMany(sessionIds, project, signal, ...rest) {
          if (signal?.aborted) signal.throwIfAborted?.()
          if (!Array.isArray(sessionIds)) return orig.call(this, sessionIds, project, signal, ...rest)
          const uniqueIds = [...new Set(sessionIds)]
          const hidden = new Set()
          const allowed = []
          for (const id of uniqueIds) {
            if (isIncognitoOrBurned(id)) hidden.add(id)
            else allowed.push(id)
          }
          if (hidden.size === 0) return orig.call(this, sessionIds, project, signal, ...rest)
          const allowedResults = allowed.length > 0
            ? await orig.call(this, allowed, project, signal, ...rest)
            : []
          const byId = new Map()
          for (const item of allowedResults ?? []) {
            if (item && typeof item.sessionId === 'string') byId.set(item.sessionId, item)
          }
          return uniqueIds.map(id =>
            hidden.has(id)
              ? { sessionId: id, status: 'rejected', reason: sessionNotFoundError(id) }
              : byId.get(id),
          )
        },
        disposers,
      )

      patchMethod(
        sq._corpus,
        'load',
        orig => async function incognitoGuardCorpusLoad(sessionId, ...rest) {
          if (isBurned(sessionId)) throw sessionNotFoundError(sessionId)
          if (entryFor(sessionId) !== undefined && !allowActiveIncognitoLoadAls.getStore()) {
            throw sessionNotFoundError(sessionId)
          }
          return orig.call(this, sessionId, ...rest)
        },
        disposers,
      )
    }

    // SQLite FTS5 reconciliation & indexing suppression for active incognito & burned sessions.
    patchMethod(
      sq,
      '_observeStable',
      orig => async function incognitoFilterObserveStable(...args) {
        const obs = await orig.apply(this, args)
        if (obs && typeof obs === 'object') {
          if (obs.persisted instanceof Map) {
            for (const id of [...obs.persisted.keys()]) {
              if (isIncognitoOrBurned(id)) obs.persisted.delete(id)
            }
          }
          if (obs.live instanceof Map) {
            for (const id of [...obs.live.keys()]) {
              if (isIncognitoOrBurned(id)) obs.live.delete(id)
            }
          }
        }
        return obs
      },
      disposers,
    )

    patchMethod(
      sq,
      '_replacePersistedSession',
      orig => function incognitoSkipReplacePersisted(entry, ...rest) {
        const id = entry?.header?.id ?? entry?.id
        if (isIncognitoOrBurned(id)) return
        return orig.call(this, entry, ...rest)
      },
      disposers,
    )

    patchMethod(
      sq,
      '_replaceLiveSession',
      orig => function incognitoSkipReplaceLive(entry, ...rest) {
        const id = entry?.header?.id ?? entry?.id
        if (isIncognitoOrBurned(id)) return
        return orig.call(this, entry, ...rest)
      },
      disposers,
    )

    // Allow readEvent for active incognito ONLY when NOT triggered by a cross-session agent initiator.
    const readEventKey = typeof sq._readEvent === 'function' ? '_readEvent' : 'readEvent'
    patchMethod(
      sq,
      readEventKey,
      orig => async function incognitoGuardReadEvent(first, ...rest) {
        const sessionId = typeof first === 'string' ? first : first?.sessionId
        if (isBurned(sessionId)) throw sessionNotFoundError(sessionId)
        if (entryFor(sessionId) !== undefined) {
          const agentsSvc = unwrap(service(ctx, 'agents'))
          const init = typeof agentsSvc?.currentInitiator === 'function' ? agentsSvc.currentInitiator() : undefined
          if (init && init.id && init.id !== sessionId) {
            throw sessionNotFoundError(sessionId)
          }
          return allowActiveIncognitoLoadAls.run(true, () => orig.call(this, first, ...rest))
        }
        return orig.call(this, first, ...rest)
      },
      disposers,
    )

    // Defense-in-depth on direct surface/event readers (covers both pre-bound via _corpus.load and direct calls).
    for (const methodName of ['readSession', 'listEvents', 'filterEvents', 'readSurface', 'traceEvent']) {
      patchMethod(
        sq,
        methodName,
        orig => async function incognitoGuardDirectRead(first, ...rest) {
          const sessionId = typeof first === 'string' ? first : first?.sessionId
          if (isIncognitoOrBurned(sessionId)) throw sessionNotFoundError(sessionId)
          return orig.call(this, first, ...rest)
        },
        disposers,
      )
    }

    // Keep active incognito observable for core chat UI; reject burned sessions immediately.
    if (sq._observations && typeof sq._observations === 'object') {
      for (const methodName of ['read', 'inspect']) {
        patchMethod(
          sq._observations,
          methodName,
          orig => async function incognitoGuardObservation(sessionId, ...rest) {
            if (isBurned(sessionId)) throw sessionNotFoundError(sessionId)
            return orig.call(this, sessionId, ...rest)
          },
          disposers,
        )
      }
    }
  })

  // 3) Guard sessionProjectionCache: never write projcache rows for incognito/burned,
  //    and return undefined on cold reads outside core sidebar list.
  safeInject(['sessionProjectionCache'], 'incognito sessionProjectionCache guard', (host, disposers) => {
    const spc = unwrap(host.sessionProjectionCache)
    if (!spc) return

    patchMethod(
      spc,
      'write',
      orig => async function incognitoSkipProjCacheWrite(session, ...rest) {
        const id = session?.id
        if (isIncognitoOrBurned(id)) {
          try {
            this?.markClean?.(session)
          } catch {
            /* ignore */
          }
          return
        }
        return orig.call(this, session, ...rest)
      },
      disposers,
    )

    patchMethod(
      spc,
      'put',
      orig => async function incognitoSkipProjCachePut(id, ...rest) {
        if (isIncognitoOrBurned(id)) return
        return orig.call(this, id, ...rest)
      },
      disposers,
    )

    patchMethod(
      spc,
      'cachedSnapshot',
      orig => function incognitoGuardCachedSnapshot(meta, ...rest) {
        const id = meta?.id
        if (isBurned(id) || (entryFor(id) !== undefined && !coreSidebarListAls.getStore())) {
          return undefined
        }
        return orig.call(this, meta, ...rest)
      },
      disposers,
    )

    patchMethod(
      spc,
      'cachedPredecessorTitle',
      orig => function incognitoGuardCachedPredecessorTitle(meta, ...rest) {
        const id = meta?.id
        if (isBurned(id) || (entryFor(id) !== undefined && !coreSidebarListAls.getStore())) {
          return undefined
        }
        return orig.call(this, meta, ...rest)
      },
      disposers,
    )
  })

  // 4) Suppress auto-titling in sessionTitle (keep manual rename() intact).
  safeInject(['sessionTitle'], 'incognito sessionTitle guard', (host, disposers) => {
    const st = unwrap(host.sessionTitle)
    if (!st) return
    for (const methodName of ['onUserMessage', 'ensureFallback', 'startPending']) {
      patchMethod(
        st,
        methodName,
        orig => function incognitoSkipAutoTitle(session, ...rest) {
          if (isIncognitoOrBurned(session?.id)) return
          return orig.call(this, session, ...rest)
        },
        disposers,
      )
    }
  })

  // 5) Safe startup sweep for orphaned session_projcache entries of previously burned sessions.
  safeInject(['storageDomain'], 'incognito orphan projcache sweep', () => {
    Promise.resolve(ready)
      .then(() => sweepBurnedOrphans(ctx))
      .catch(() => {})
  })
}

// ---------------------------------------------------------------------------
// Plugin entry
// ---------------------------------------------------------------------------

export function apply(ctx) {
  processBootTime = Date.now()
  processBootId = randomUUID()
  const reg = registry()
  // Prime config & maybeAutoEnable synchronously so `dsh.mjs` can consult them on tick 0.
  syncRegistryConfig(readConfigSync())
  reg.maybeAutoEnable = maybeAutoEnable
  reg.onSessionCreated = maybeAutoEnable
  const ready = hydrateRuntimeState(ctx).catch(() => {})

  // Only clear timers on plugin dispose — never burn active sessions on plugin reload/disable/update!
  ctx.effect(() => () => {
    clearAllRetryTimers()
    activeAgents.clear()
  }, 'incognito retry timers')

  // Guard commands.appendLifecycle so slash-command burn (/incognito off confirm, /incognito burn now)
  // does not throw when dsh-commands tries to append command/done after the session has been detached.
  ctx.effect(() => {
    const disposers = []
    const cmds = unwrap(ctx.commands)
    patchMethod(
      cmds,
      'appendLifecycle',
      orig => function incognitoSkipBurnedCommandDone(session, type, data, ...rest) {
        if (type === 'command/done' && isBurned(session?.id)) {
          return Object.freeze({ seq: -1, time: Date.now(), type, data })
        }
        return orig.call(this, session, type, data, ...rest)
      },
      disposers,
    )
    return () => {
      for (const dispose of disposers.reverse()) dispose()
    }
  }, 'incognito command lifecycle guard')

  installVisibilityGuards(ctx, ready)
  installHttpRoutes(ctx, ready)

  ctx.effect(
    () =>
      ctx.commands.register({
        name: 'incognito',
        description: 'Incognito mode for this session: memory in, memory out, burn after read',
        input: { hint: 'on | off | status | default | burn | logs' },
        handler: invocation => handle(ctx, invocation),
      }),
    'incognito command',
  )

  // Auto-enable incognito on genuinely new sessions or inherit from incognito parent sessions.
  ctx.on('session/created', async session => {
    await ready
    maybeAutoEnable(session)
  }, { global: true })

  // Hard layer: refuse the memory tools the active switches disable (bare or MCP-prefixed).
  // Also enforces restrictions on burned sessions and child sessions of incognito parents.
  ctx.on('tools/pre-execute', async (exec, next) => {
    await ready
    const session = exec?.agent?.session
    const id = session?.id
    let entry = entryFor(id)
    if (!entry && id) {
      await syncSessionsFromDiskIfChanged()
      entry = entryFor(id)
    }
    if (!entry && id && registry().burned.has(id)) {
      entry = { injectMemory: false, writeMemory: false, burnAfterRead: true }
    }
    if (!entry) {
      const parentId = parentSessionIdOf(session)
      if (parentId) {
        entry = entryFor(parentId) ?? (registry().burned.has(parentId) ? { injectMemory: false, writeMemory: false, burnAfterRead: true } : undefined)
      }
    }
    if (!entry) return next()
    const reason = isMemoryToolDenied(entry, exec.name, exec.input ?? exec.args ?? exec.arguments ?? exec.params)
    if (reason) return { kind: 'deny', reason }
    return next()
  }, { global: true })

  // Reinstall the soft hint when a session resumes while still registered.
  ctx.on('agent/created', async payload => {
    await ready
    const agent = payload?.agent
    const session = agent?.session
    if (session?.id && agent) activeAgents.set(session.id, agent)
    if (session?.id && !entryFor(session.id)) await syncSessionsFromDiskIfChanged()
    const entry = entryFor(session?.id) ?? entryFor(parentSessionIdOf(session))
    if (entry) installHint(ctx, agent, entry)
  }, { global: true })

  ctx.on('agent/disposed', payload => {
    const agent = payload?.agent
    const id = agent?.session?.id
    if (id && activeAgents.get(id) === agent) activeAgents.delete(id)
    if (agent) dropHint(agent)
  }, { global: true })

  // Burn on session teardown; keep burn=off entries across dispose so resumed sessions stay incognito.
  ctx.on('session/disposed', session => {
    const id = session?.id
    if (!id || burning.has(id)) return
    const entry = entryFor(id)
    if (!entry) return
    if (entry.burnAfterRead === true) {
      return burn(ctx, id, 'disposed').catch(error =>
        audit(`burn session=${id} reason=disposed ok=false error=${String(error?.message ?? error)}`),
      )
    }
  }, { global: true })

  // On workspace archive: burn if burn=on; keep burn=off entries intact so unarchived sessions stay incognito.
  // Defer burn onto the next tick so WorkspaceRegistry.archiveSession finishes its enqueueOperation lock
  // before burn calls ws.detachSession / unpinSession / unarchiveSession (avoids deadlock).
  ctx.on('workspace/session-archived', request => {
    const id = request?.sessionId
    if (!id || burning.has(id)) return
    const entry = entryFor(id)
    if (!entry) return
    if (entry.burnAfterRead === true) {
      markBurned(id)
      setImmediate(() => {
        burn(ctx, id, 'archived').catch(error =>
          audit(`burn session=${id} reason=archived ok=false error=${String(error?.message ?? error)}`),
        )
      })
      return
    }
    setOwnedSession(id, { ...entry, archivedAt: Date.now() })
    return Promise.all([
      persistRuntimeState(),
      audit(`archived session=${id} burn=off preserved=true`),
    ])
  }, { global: true })
}
