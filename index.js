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

import { appendFile, lstat, mkdir, readdir, readFile, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { homedir } from 'node:os'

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
  '  /incognito off             退出无痕（阅后即焚开启时立即焚毁）',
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

async function readConfig() {
  try {
    return coerceConfig(JSON.parse(await readFile(configPath(), 'utf8')))
  } catch {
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

const pendingBurns = new Map()
const retryTimers = new Map()
const MAX_BURN_RETRIES = 6
const BASE_BURN_RETRY_MS = 30_000
let stateWriteChain = Promise.resolve()

function clearRetryTimer(id) {
  const timer = retryTimers.get(id)
  if (timer) {
    clearTimeout(timer)
    retryTimers.delete(id)
  }
}

function clearAllRetryTimers() {
  for (const timer of retryTimers.values()) clearTimeout(timer)
  retryTimers.clear()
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

function serializeRegistryState() {
  const sessions = {}
  for (const [id, entry] of registry().map.entries()) {
    if (!entry || typeof entry !== 'object') continue
    sessions[id] = {
      injectMemory: Boolean(entry.injectMemory),
      writeMemory: Boolean(entry.writeMemory),
      burnAfterRead: Boolean(entry.burnAfterRead),
      since: typeof entry.since === 'number' ? entry.since : Date.now(),
    }
  }
  const pending = {}
  for (const [id, record] of pendingBurns.entries()) {
    if (!record || typeof record !== 'object') continue
    pending[id] = {
      id,
      directory: record.directory,
      reason: record.reason,
      since: record.since,
    }
  }
  return { version: 1, sessions, pendingBurns: pending }
}

function persistRuntimeState() {
  const target = sessionsStatePath()
  stateWriteChain = stateWriteChain
    .then(() => atomicWriteJson(target, serializeRegistryState()))
    .catch(() => false)
  return stateWriteChain
}

async function hydrateRuntimeState(ctx) {
  const cfg = await readConfig()
  syncRegistryConfig(cfg)

  let parsed
  try {
    parsed = JSON.parse(await readFile(sessionsStatePath(), 'utf8'))
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      await audit(`hydrate sessions.json ok=false error=${String(error?.code ?? error?.message ?? error)}`)
    }
    return
  }
  if (!parsed || typeof parsed !== 'object') return
  const map = registry().map
  if (parsed.sessions && typeof parsed.sessions === 'object') {
    for (const [id, raw] of Object.entries(parsed.sessions)) {
      if (!raw || typeof raw !== 'object' || map.has(id)) continue
      map.set(id, {
        ...coerceMode(raw),
        since: typeof raw.since === 'number' ? raw.since : Date.now(),
      })
    }
  }
  if (parsed.pendingBurns && typeof parsed.pendingBurns === 'object') {
    for (const [id, record] of Object.entries(parsed.pendingBurns)) {
      if (!record || typeof record !== 'object') continue
      pendingBurns.set(id, record)
      await retryPendingBurn(ctx, id, record, 0).catch(() => {})
    }
  }
}

async function writeDefaultMode(patch) {
  const current = await readConfig()
  const nextCfg = coerceConfig({ ...current, ...patch })
  const persisted = await atomicWriteJson(configPath(), nextCfg)
  if (persisted) syncRegistryConfig(nextCfg)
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

/** All 6 marker lines inserted by `scripts/patch-agentmemory.mjs`. */
const HOOK_MARKERS = [
  '// [dsh-incognito] Shared per-session switch state',
  '// [dsh-incognito] Runtime handshake',
  '// [dsh-incognito] Memory-write-off sessions report nothing',
  '// [dsh-incognito] A memory-write-off session never registers',
  '// [dsh-incognito] A memory-write-off session never reports its end',
  '// [dsh-incognito] Memory-in-off sessions receive no saved-memory context',
]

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
  () => join(homedir(), '.npm-global', 'lib', 'node_modules', '@agentmemory', 'agentmemory', 'dist', 'integrations', 'dsh.mjs'),
  () => join(homedir(), 'AppData', 'Roaming', 'npm', 'node_modules', '@agentmemory', 'agentmemory', 'dist', 'integrations', 'dsh.mjs'),
  () => '/usr/local/lib/node_modules/@agentmemory/agentmemory/dist/integrations/dsh.mjs',
]

/**
 * Whether the AgentMemory integration carries all 5 guard markers on disk.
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
      if (hits === HOOK_MARKERS.length) return 'patched'
      if (hits > 0) return 'partial'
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

async function retryPendingBurn(ctx, id, record, attempt = 0) {
  if (!record || record.id !== id || typeof record.directory !== 'string' || !record.directory) {
    pendingBurns.delete(id)
    clearRetryTimer(id)
    await persistRuntimeState()
    await audit(`burn-retry session=${id} ok=false problem=invalid-or-mismatched-record`)
    return
  }
  // If user subsequently switched this session to burnAfterRead=false, cancel pending burn immediately.
  if (entryFor(id)?.burnAfterRead === false) {
    pendingBurns.delete(id)
    clearRetryTimer(id)
    await persistRuntimeState()
    await audit(`burn-retry session=${id} ok=false cancelled=burn-disabled`)
    return
  }
  const problem = await sessionDirProblem(record.directory, id)
  if (problem) {
    pendingBurns.delete(id)
    clearRetryTimer(id)
    await persistRuntimeState()
    await audit(`burn-retry session=${id} ok=false problem=${problem}`)
    return
  }
  const problems = []
  try {
    await rm(record.directory, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 })
    if (await pathStillExists(record.directory)) problems.push('session-dir-still-exists')
  } catch (error) {
    problems.push(`session-dir:${String(error?.code ?? error?.message ?? error)}`)
  }
  // Always compute projcache path from validated session id; never trust persisted record.cache.
  const cache = projCachePath(id)
  try {
    await rm(cache, { force: true, maxRetries: 6, retryDelay: 200 })
    if (await pathStillExists(cache)) problems.push('projcache-still-exists')
  } catch (error) {
    problems.push(`projcache:${String(error?.code ?? error?.message ?? error)}`)
  }
  const ok = problems.length === 0
  if (ok) {
    pendingBurns.delete(id)
    clearRetryTimer(id)
    if (entryFor(id)?.burnAfterRead === true) registry().map.delete(id)
    await persistRuntimeState()
  } else {
    schedulePendingBurnRetry(ctx, id, attempt)
  }
  await audit(`burn-retry session=${id} reason=${record.reason ?? 'startup'} attempt=${attempt} ok=${ok} problems=${JSON.stringify(problems)}`)
}

async function purgeSessionSpool(id) {
  if (!id) return 0
  let dir
  try {
    dir = globalThis[HOOK_HANDSHAKE_KEY]?.spoolDir?.()
  } catch {
    /* ignore */
  }
  if (!dir) dir = process.env.AGENTMEMORY_CAPTURE_SPOOL_DIR?.trim()
  if (!dir) return 0
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return 0
  }
  let purged = 0
  for (const item of entries) {
    if (!item.isFile() || !item.name.endsWith('.jsonl')) continue
    const filePath = join(dir, item.name)
    const stem = item.name.slice(0, -'.jsonl'.length)
    // Avoid racing with dsh.mjs concurrent append/drain if spool lock files are active.
    if ((await pathStillExists(join(dir, `${stem}.lock`))) || (await pathStillExists(join(dir, `${stem}.drain.lock`)))) {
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
        }
      }
    } catch {
      /* spool file may have been drained/removed concurrently */
    }
  }
  return purged
}

const ATTACHMENT_HASH_RE = /\b[a-f0-9]{64}\b/giu
const COMPRESSED_EXT_RE = /\.(?:zst|zstd|gz|gzip|br|xz|bz2|zip|7z|lz4)$/iu
const ATTACHMENT_SCAN_BUDGET_MS = 2000
const ATTACHMENT_SCAN_MAX_DEPTH = 4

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
    if (COMPRESSED_EXT_RE.test(item.name)) {
      return { found, ok: false, reason: 'compressed-log' }
    }
    try {
      const st = await lstat(full)
      if (st.size > 20 * 1024 * 1024) return { found, ok: false, reason: 'file-too-large' }
      const buf = await readFile(full)
      const text = buf.toString('latin1')
      for (const match of text.matchAll(ATTACHMENT_HASH_RE)) {
        const hash = match[0].toLowerCase()
        if (knownNames.has(hash)) found.add(hash)
      }
    } catch (error) {
      return { found, ok: false, reason: error?.code ?? 'read-err' }
    }
  }
  return { found, ok: true }
}

async function cleanupOrphanAttachments(targetSessionDir) {
  const attDir = attachmentsDir()
  let attItems
  try {
    attItems = await readdir(attDir, { withFileTypes: true })
  } catch {
    return { removed: 0, skipped: false }
  }
  const byHash = new Map()
  for (const item of attItems) {
    if (!item.isFile()) continue
    const base = item.name.toLowerCase()
    const match = /^([a-f0-9]{64})(?:\.[^.]+)?$/iu.exec(base)
    if (!match) continue
    const hash = match[1]
    const list = byHash.get(hash) ?? []
    list.push(join(attDir, item.name))
    byHash.set(hash, list)
  }
  if (byHash.size === 0) return { removed: 0, skipped: false }

  const deadline = Date.now() + ATTACHMENT_SCAN_BUDGET_MS
  const own = await extractAttachmentHashes(targetSessionDir, byHash, deadline)
  if (!own.ok || own.found.size === 0) {
    return { removed: 0, skipped: !own.ok, reason: own.reason }
  }

  const candidates = new Set(own.found)
  const normTarget = normalizeForPrefix(resolve(targetSessionDir))
  const root = sessionsRoot()
  let projects
  try {
    projects = await readdir(root, { withFileTypes: true })
  } catch (error) {
    return { removed: 0, skipped: true, reason: error?.code ?? 'sessions-readdir-err' }
  }

  for (const proj of projects) {
    if (Date.now() > deadline) return { removed: 0, skipped: true, reason: 'timeout' }
    if (!proj.isDirectory()) continue
    const projDir = join(root, proj.name)
    let sessions
    try {
      sessions = await readdir(projDir, { withFileTypes: true })
    } catch (error) {
      return { removed: 0, skipped: true, reason: error?.code ?? 'proj-readdir-err' }
    }
    for (const sess of sessions) {
      if (Date.now() > deadline) return { removed: 0, skipped: true, reason: 'timeout' }
      if (!sess.isDirectory()) continue
      const sessDir = join(projDir, sess.name)
      if (normalizeForPrefix(resolve(sessDir)) === normTarget) continue
      const other = await extractAttachmentHashes(sessDir, candidates, deadline)
      if (!other.ok) return { removed: 0, skipped: true, reason: other.reason }
      for (const h of other.found) candidates.delete(h)
      if (candidates.size === 0) return { removed: 0, skipped: false }
    }
  }

  let removed = 0
  for (const hash of candidates) {
    for (const filePath of byHash.get(hash) ?? []) {
      try {
        await rm(filePath, { force: true })
        removed += 1
      } catch {
        /* best effort on individual attachment */
      }
    }
  }
  return { removed, skipped: false }
}

async function cleanupQueryIndex(ctx, id) {
  for (const key of ['sessionQuery', 'sessionSearch', 'sessionIndex']) {
    const svc = service(ctx, key)
    if (!svc) continue
    try {
      if (typeof svc.deleteSession === 'function') {
        await svc.deleteSession(id)
        return true
      }
      if (typeof svc.removeSession === 'function') {
        await svc.removeSession(id)
        return true
      }
    } catch {
      /* never fail burn due to optional query index service */
    }
  }
  return false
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
  if (typeof logPath !== 'string' || !logPath) {
    await audit(`burn session=${id} reason=${reason} ok=false problems=["log-path-unresolved"]`)
    return { ok: false, message: '无法解析该会话的日志路径，未删除任何文件。' }
  }

  // Validate before deleting: one refused target means nothing is touched.
  const directory = dirname(logPath)
  const problem = await sessionDirProblem(directory, id)
  if (problem) {
    await audit(`burn session=${id} reason=${reason} ok=false refused=true problem=${problem}`)
    return { ok: false, message: `已拒绝删除：${problem}。未删除任何文件。` }
  }

  const cache = projCachePath(id)
  pendingBurns.set(id, { id, directory, reason, since: Date.now() })
  await persistRuntimeState()

  await archiveQuietly(ctx, id)

  // Re-verify the exact entry reference after async waits (guards against concurrent re-enable / burn=off).
  if (entryFor(id) !== entry || entry.burnAfterRead !== true) {
    pendingBurns.delete(id)
    clearRetryTimer(id)
    await persistRuntimeState()
    await audit(`burn session=${id} reason=${reason} ok=false cancelled=state-changed`)
    return { ok: false, cancelled: true, message: '会话状态已变更，已取消焚毁。' }
  }

  const removed = []
  const problems = []
  const attResult = await cleanupOrphanAttachments(directory).catch(() => ({ removed: 0, skipped: true, reason: 'error' }))
  const spoolPurged = await purgeSessionSpool(id).catch(() => 0)
  await cleanupQueryIndex(ctx, id).catch(() => false)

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

  if (attResult.removed > 0) removed.push(`attachments:${attResult.removed}`)
  if (spoolPurged > 0) removed.push(`spool:${spoolPurged}`)

  const ok = problems.length === 0
  if (ok) {
    pendingBurns.delete(id)
    clearRetryTimer(id)
    if (registry().map.get(id) === entry) {
      registry().map.delete(id)
    }
    await persistRuntimeState()
  } else {
    schedulePendingBurnRetry(ctx, id, 0)
  }
  await audit(
    `burn session=${id} reason=${reason} ok=${ok} removed=${JSON.stringify(removed)} attSkipped=${Boolean(attResult.skipped)} problems=${JSON.stringify(problems)}`,
  )
  return {
    ok,
    removed,
    problems,
    message: ok
      ? `已焚毁本会话的本地记录（${removed.length} 项）。`
      : `焚毁未完成：${problems.join('；')}`,
  }
}

// ---------------------------------------------------------------------------
// Prompt hint (soft layer; the tool guard below is the hard layer)
// ---------------------------------------------------------------------------

const HINT_NAME = 'incognito'
const hints = new WeakMap()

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

async function enable(ctx, invocation, mode, note) {
  const session = sessionOf(invocation)
  const id = session?.id
  if (!id) return { kind: 'error', text: '当前没有活动会话，无法开启无痕模式。' }
  const logPath = await logPathOf(ctx, id)
  registry().map.set(id, {
    injectMemory: mode.injectMemory,
    writeMemory: mode.writeMemory,
    burnAfterRead: mode.burnAfterRead,
    since: Date.now(),
    cwd: session?.header?.cwd,
    logPath,
  })
  if (!mode.burnAfterRead) {
    pendingBurns.delete(id)
    clearRetryTimer(id)
  }
  const statePersisted = await persistRuntimeState()
  if (!mode.writeMemory) {
    await purgeSessionSpool(id).catch(() => 0)
  }
  installHint(ctx, invocation.agent, mode)
  await audit(`on session=${id} ${JSON.stringify(mode)} logResolved=${Boolean(logPath)} persisted=${statePersisted}`)
  const lines = [`无痕模式已开启（本会话）：${describeMode(mode)}`]
  if (note) lines.push(note)
  if (!statePersisted) {
    lines.push('警告：无痕状态写入 sessions.json 失败，重启 DSH 后状态将丢失。')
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

async function disable(ctx, invocation, tokens = []) {
  const id = sessionIdOf(invocation)
  if (!id) return { kind: 'error', text: '当前没有活动会话。' }
  const entry = entryFor(id)
  if (!entry) return { kind: 'success', text: '当前会话不在无痕模式，未做改动。' }
  if (tokens.length > 0) {
    const { mode, errors } = parseModeTokens(tokens, entry)
    if (errors.length) return { kind: 'error', text: errors.join('\n') }
    entry.burnAfterRead = mode.burnAfterRead
    await persistRuntimeState()
  }
  dropHint(invocation.agent)
  if (entry.burnAfterRead === true) {
    const result = await burn(ctx, id, 'exit')
    if (result.ok) return { kind: 'success', text: `已退出无痕。${result.message}` }
    if (result.cancelled) return { kind: 'success', text: result.message }
    return {
      kind: 'error',
      text: `已退出无痕，但${result.message}\n本会话仍登记为待焚毁，可用 /incognito burn now 重试。`,
    }
  }
  registry().map.delete(id)
  pendingBurns.delete(id)
  clearRetryTimer(id)
  await persistRuntimeState()
  await audit(`off session=${id} burn=off`)
  return { kind: 'success', text: '已退出无痕，本地记录保持原样。' }
}

async function status(ctx, invocation, tokens = []) {
  const id = sessionIdOf(invocation)
  const defaults = await readDefaultMode()
  const entry = entryFor(id)
  if (!id) return { kind: 'error', text: '当前没有活动会话。' }
  const hs = runtimeHookHandshake()
  const guard = await hookGuardState()
  if (tokens[0]?.toLowerCase() === 'json') {
    return {
      kind: 'success',
      text: JSON.stringify({
        active: Boolean(entry),
        mode: entry ? coerceMode(entry) : null,
        defaults,
        hook: {
          live: hs.live,
          complete: hs.complete,
          active: hs.active,
          disk: guard,
        },
      }),
    }
  }
  const lines = []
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
    return {
      kind: 'success',
      text: [
        `已保存的默认组合：${describeMode(current)}`,
        `新会话自动开启：${current.autoEnableNewSessions ? '开' : '关'}`,
        `配置文件：${configPath()}`,
        '用 /incognito default inject=on write=off burn=on auto=off 修改。',
      ].join('\n'),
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
    registry().map.set(id, {
      ...entry,
      burnAfterRead: true,
      since: entry.since ?? Date.now(),
      cwd: entry.cwd ?? sessionOf(invocation)?.header?.cwd,
      logPath: entry.logPath ?? (await logPathOf(ctx, id)),
    })
    await persistRuntimeState()
    return {
      kind: 'success',
      text: '已标记：本会话结束时焚毁本地记录（未改动记忆带入/写入开关）。\n要现在删除请用 /incognito burn now。',
    }
  }
  const entry = entryFor(id)
  if (!entry) {
    registry().map.set(id, {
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
// Plugin entry
// ---------------------------------------------------------------------------

export function apply(ctx) {
  registry()
  const ready = hydrateRuntimeState(ctx).catch(() => {})

  ctx.effect(() => () => clearAllRetryTimers(), 'incognito retry timers')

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

  // Auto-enable incognito on newly created sessions when `autoEnableNewSessions` is on.
  ctx.on('session/created', async session => {
    await ready
    const id = session?.id
    if (!id || registry().autoEnable !== true || entryFor(id)) return
    const mode = coerceMode(registry().defaultMode)
    registry().map.set(id, {
      ...mode,
      since: Date.now(),
    })
    await persistRuntimeState()
  }, { global: true })

  // Hard layer: refuse the memory tools the active switches disable (bare or MCP-prefixed).
  ctx.on('tools/pre-execute', async (exec, next) => {
    await ready
    const id = exec?.agent?.session?.id
    const entry = entryFor(id)
    if (!entry) return next()
    const reason = isMemoryToolDenied(entry, exec.name, exec.input ?? exec.args ?? exec.arguments ?? exec.params)
    if (reason) return { kind: 'deny', reason }
    return next()
  }, { global: true })

  // Reinstall the soft hint when a session resumes while still registered.
  ctx.on('agent/created', async payload => {
    await ready
    const agent = payload?.agent
    const entry = entryFor(agent?.session?.id)
    if (entry) installHint(ctx, agent, entry)
  }, { global: true })

  ctx.on('agent/disposed', payload => {
    const agent = payload?.agent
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

  // On workspace archive (explicit GUI delete/archive), burn if burn=on, else remove entry cleanly.
  ctx.on('workspace/session-archived', request => {
    const id = request?.sessionId
    if (!id || burning.has(id)) return
    const entry = entryFor(id)
    if (!entry) return
    if (entry.burnAfterRead === true) {
      return burn(ctx, id, 'archived').catch(error =>
        audit(`burn session=${id} reason=archived ok=false error=${String(error?.message ?? error)}`),
      )
    }
    registry().map.delete(id)
    pendingBurns.delete(id)
    clearRetryTimer(id)
    return persistRuntimeState()
  }, { global: true })
}
