#!/usr/bin/env node
/**
 * Headless self-test for dsh-incognito.
 *
 * Phase A drives the real plugin through a stub Cordis context: command
 * parsing, default-mode persistence, the tool guard, and both the positive and
 * negative paths of burn-after-read (including a session that must survive).
 *
 * Phase B loads the *patched* AgentMemory integration with a stubbed `fetch`
 * and proves that a memory-write-off session never reaches the network, while a
 * normal session still does — and that memory-in still works with writing off.
 *
 * Usage:
 *   node scripts/selftest.mjs
 *   AGENTMEMORY_HOOK=<path to dsh.mjs> node scripts/selftest.mjs
 */

import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import vm from 'node:vm'
import { zstdCompressSync } from 'node:zlib'

const packageRoot = fileURLToPath(new URL('..', import.meta.url))
const root = await mkdtemp(join(tmpdir(), 'incognito-selftest-'))

process.env.DSH_HOME = root
process.env.AGENTMEMORY_CAPTURE_SPOOL = 'false'
process.env.AGENTMEMORY_CAPTURE_SPOOL_DIR = join(root, 'spool')

/** The updated v2 hook markers that must match byte-for-byte between index.js and patch-agentmemory.mjs. */
const NEW_HOOK_MARKERS = {
  handshake: '// [dsh-incognito] Runtime handshake (v2)',
  observe: '// [dsh-incognito] Memory-write-off sessions report nothing, before any spool write (lazy start, queue-checked).',
  sessionStart: '// [dsh-incognito] Defer /session/start until the first non-incognito observation or step (queue-checked).',
  sessionEnd: '// [dsh-incognito] Report /session/end whenever this session actually started on the daemon (queue-checked).',
  preStep: '// [dsh-incognito] Memory-in-off sessions receive no saved-memory context (post-await checked).',
  sessionArchived: '// [dsh-incognito] End started or non-incognito sessions when archived in DSH workspace (deduped).',
}

const PROJECT = '--C-Users-test-project--'
const ids = {
  a: 'session-11111111-1111-4111-8111-111111111111',
  b: 'session-22222222-2222-4222-8222-222222222222',
  x: 'session-33333333-3333-4333-8333-333333333333',
  fresh: 'session-44444444-4444-4444-8444-444444444444',
}

const results = []
let failures = 0

async function check(name, body) {
  try {
    await body()
    results.push(`  PASS  ${name}`)
  } catch (error) {
    failures += 1
    results.push(`  FAIL  ${name}\n        ${String(error?.message ?? error).split('\n').join('\n        ')}`)
  }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const logPaths = new Map()

async function seedSession(id, createdAt = Date.now()) {
  const directory = join(root, 'sessions', PROJECT, id)
  await mkdir(directory, { recursive: true })
  const log = join(directory, 'session.v4.jsonl.zstd')
  await writeFile(log, zstdCompressSync(Buffer.from(`${JSON.stringify({ type: 'session', version: 4, id, createdAt })}\n`)))
  const cache = join(root, 'storages', 'session_projcache', 'sessions', `${id}.json`)
  await mkdir(dirname(cache), { recursive: true })
  await writeFile(cache, '{}')
  logPaths.set(id, log)
  return { directory, log, cache }
}

function makeContext(services) {
  const handlers = new Map()
  const disposers = []
  const commands = new Map()
  const ctx = {
    logger: { warn() {}, info() {}, debug() {}, error() {} },
    reflect: { get: key => services[key] },
    on(event, handler) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => {}
    },
    effect(factory) {
      const dispose = typeof factory === 'function' ? factory() : undefined
      if (typeof dispose === 'function') disposers.push(dispose)
      return () => {}
    },
    commands: {
      register(definition) {
        commands.set(definition.name, definition)
        return () => {}
      },
    },
  }
  async function emit(event, ...args) {
    let last
    for (const handler of handlers.get(event) ?? []) last = await handler(...args)
    return last
  }
  async function disposeAll() {
    for (const dispose of disposers.reverse()) await dispose()
  }
  return { ctx, commands, handlers, emit, disposeAll }
}

const registry = id => globalThis.__DSH_INCOGNITO__?.map?.get(id)
const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds))
const readText = async path => (existsSync(path) ? readFile(path, 'utf8') : '')

/** Poll `predicate` until it is truthy or `timeoutMs` elapses; returns the final truthiness. */
async function waitFor(predicate, timeoutMs = 2000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      if (await predicate()) return true
    } catch {
      /* keep polling */
    }
    await sleep(intervalMs)
  }
  try {
    return Boolean(await predicate())
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Phase A — plugin behavior
// ---------------------------------------------------------------------------

const plugin = await import(pathToFileURL(join(packageRoot, 'index.js')).href)

let archiveEmitCount = 0
const services = {
  sessionPersistence: {
    async stat(id) {
      const path = logPaths.get(id)
      return path ? { location: { kind: 'jsonl', path } } : undefined
    },
  },
  workspaceRegistry: {
    async archiveSession(sessionId) {
      archiveEmitCount += 1
      await host.emit('workspace/session-archived', { sessionId })
    },
  },
  userQuestions: {
    async ask() {
      throw Object.assign(new Error('no answerer'), { code: 'NO_PROVIDER' })
    },
  },
}

const host = makeContext(services)
plugin.apply(host.ctx)
const command = host.commands.get('incognito')
const run = (rawInput, id) =>
  command.handler({
    commandId: 'test',
    rawInput,
    signal: new AbortController().signal,
    agent: { session: { id, header: { cwd: root } }, ctx: host.ctx },
  })

const next = async () => ({ kind: 'enter' })

await seedSession(ids.a)
await seedSession(ids.b)
await seedSession(ids.x)

await check('命令注册成功', () => {
  assert.ok(command, '未注册 /incognito')
  assert.equal(command.name, 'incognito')
})

await check('未开启时 status 如实报告', async () => {
  const result = await run('status', ids.a)
  assert.equal(result.kind, 'success')
  assert.match(result.text, /不在无痕模式/u)
})

await check('on 使用默认组合 false/false/true，并对已有历史会话明确提醒关闭会删除旧历史', async () => {
  const result = await run('on', ids.a)
  assert.equal(result.kind, 'success', result.text)
  assert.match(result.text, /关闭\/释放会话.*永久删除.*开启无痕前的全部历史/u, `开启 burn=on 缺少历史删除提醒：${result.text}`)
  assert.match(result.text, /\/incognito on burn=off/u)
  const entry = registry(ids.a)
  assert.deepEqual(
    { i: entry.injectMemory, w: entry.writeMemory, b: entry.burnAfterRead },
    { i: false, w: false, b: true },
  )
})

await check('status 显示三个开关与日志路径', async () => {
  const result = await run('status', ids.a)
  assert.match(result.text, /记忆带入=关/u)
  assert.match(result.text, /记忆写入=关/u)
  assert.match(result.text, /阅后即焚=开/u)
  assert.match(result.text, /上报拦截：/u)
  assert.match(result.text, /session\.v4\.jsonl\.zstd/u)
})

await check('default 写入并回读配置文件', async () => {
  const saved = await run('default inject=on write=off burn=on', ids.a)
  assert.equal(saved.kind, 'success', saved.text)
  const stored = JSON.parse(await readFile(join(root, 'incognito.config.json'), 'utf8'))
  assert.deepEqual(stored, { injectMemory: true, writeMemory: false, burnAfterRead: true, autoEnableNewSessions: false })
  const shown = await run('default', ids.a)
  assert.match(shown.text, /记忆带入=开/u)
})

await check('参数错误被拒绝', async () => {
  const result = await run('on inject=maybe', ids.a)
  assert.equal(result.kind, 'error')
  assert.match(result.text, /on 或 off/u)
})

await check('注入关闭时拒绝 memory_recall', async () => {
  await run('on inject=off write=off burn=off', ids.a)
  const decision = await host.emit('tools/pre-execute', { name: 'memory_recall', agent: { session: { id: ids.a } } }, next)
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /无痕模式/u)
})

await check('注入开启时放行 memory_recall', async () => {
  await run('on inject=on write=off burn=off', ids.a)
  const decision = await host.emit('tools/pre-execute', { name: 'memory_recall', agent: { session: { id: ids.a } } }, next)
  assert.equal(decision.kind, 'enter')
})

await check('写入关闭时拒绝 memory_save', async () => {
  const decision = await host.emit('tools/pre-execute', { name: 'memory_save', agent: { session: { id: ids.a } } }, next)
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /记忆写入/u)
})

await check('MCP 前缀工具名：注入关闭时拒绝 mcp__agentmemory__memory_recall 与 memory_lesson_recall', async () => {
  await run('on inject=off write=off burn=off', ids.a)
  const d1 = await host.emit('tools/pre-execute', { name: 'mcp__agentmemory__memory_recall', agent: { session: { id: ids.a } } }, next)
  const d2 = await host.emit('tools/pre-execute', { name: 'mcp__agentmemory__memory_lesson_recall', agent: { session: { id: ids.a } } }, next)
  assert.equal(d1.kind, 'deny')
  assert.equal(d2.kind, 'deny')
})

await check('MCP 含下划线服务器名与未知 memory_* 工具：失败即关闭拦截', async () => {
  const d1 = await host.emit('tools/pre-execute', { name: 'mcp__agent_memory__memory_recall', agent: { session: { id: ids.a } } }, next)
  const d2 = await host.emit('tools/pre-execute', { name: 'mcp__my_mem__memory_save', agent: { session: { id: ids.a } } }, next)
  const d3 = await host.emit('tools/pre-execute', { name: 'mcp__agentmemory__memory_export', agent: { session: { id: ids.a } } }, next)
  assert.equal(d1.kind, 'deny')
  assert.equal(d2.kind, 'deny')
  assert.equal(d3.kind, 'deny')
})

await check('N1 开关独立：inject=off write=on 放行写工具拦截读工具；inject=on write=off 放行读工具拦截写工具', async () => {
  await run('on inject=off write=on burn=off', ids.a)
  const saveBare = await host.emit('tools/pre-execute', { name: 'memory_save', agent: { session: { id: ids.a } } }, next)
  const saveMcp = await host.emit('tools/pre-execute', { name: 'mcp__agent_memory__memory_save', agent: { session: { id: ids.a } } }, next)
  const recallDenied = await host.emit('tools/pre-execute', { name: 'memory_recall', agent: { session: { id: ids.a } } }, next)
  assert.equal(saveBare.kind, 'enter', 'inject=off write=on 误拦了 memory_save')
  assert.equal(saveMcp.kind, 'enter', 'inject=off write=on 误拦了 mcp__agent_memory__memory_save')
  assert.equal(recallDenied.kind, 'deny', 'inject=off write=on 未拦截 memory_recall')

  await run('on inject=on write=off burn=off', ids.a)
  const recallAllowed = await host.emit('tools/pre-execute', { name: 'memory_recall', agent: { session: { id: ids.a } } }, next)
  const saveDenied = await host.emit('tools/pre-execute', { name: 'memory_save', agent: { session: { id: ids.a } } }, next)
  assert.equal(recallAllowed.kind, 'enter', 'inject=on write=off 误拦了 memory_recall')
  assert.equal(saveDenied.kind, 'deny', 'inject=on write=off 未拦截 memory_save')

  await run('on inject=off write=off burn=off', ids.a)
})

await check('Batch3-1 Shell/网络工具直连 3111 或 agentmemory CLI 被拦截，正常命令放行', async () => {
  const dCurl = await host.emit('tools/pre-execute', { name: 'bash', input: { command: 'curl http://127.0.0.1:3111/observe' }, agent: { session: { id: ids.a } } }, next)
  const dCli = await host.emit('tools/pre-execute', { name: 'powershell', input: { command: 'agentmemory status' }, agent: { session: { id: ids.a } } }, next)
  const dFetch = await host.emit('tools/pre-execute', { name: 'web_fetch', input: { url: 'http://localhost:3111/context' }, agent: { session: { id: ids.a } } }, next)
  const dNormal = await host.emit('tools/pre-execute', { name: 'bash', input: { command: 'git status' }, agent: { session: { id: ids.a } } }, next)
  assert.equal(dCurl.kind, 'deny')
  assert.equal(dCli.kind, 'deny')
  assert.equal(dFetch.kind, 'deny')
  assert.equal(dNormal.kind, 'enter')
})

await check('MCP 前缀工具名：写入关闭时拒绝 mcp__agentmemory__memory_save 与 memory_consolidate', async () => {
  const d1 = await host.emit('tools/pre-execute', { name: 'mcp__agentmemory__memory_save', agent: { session: { id: ids.a } } }, next)
  const d2 = await host.emit('tools/pre-execute', { name: 'mcp__agentmemory__memory_consolidate', agent: { session: { id: ids.a } } }, next)
  assert.equal(d1.kind, 'deny')
  assert.equal(d2.kind, 'deny')
})

await check('MCP 前缀工具名：注入开启时放行 mcp__agentmemory__memory_recall', async () => {
  await run('on inject=on write=off burn=off', ids.a)
  const d = await host.emit('tools/pre-execute', { name: 'mcp__agentmemory__memory_recall', agent: { session: { id: ids.a } } }, next)
  assert.equal(d.kind, 'enter')
})

await check('不在无痕登记表的会话不受工具拦截', async () => {
  const decision = await host.emit('tools/pre-execute', { name: 'memory_save', agent: { session: { id: ids.b } } }, next)
  assert.equal(decision.kind, 'enter')
})

await check('日志路径不属于本会话时拒绝删除', async () => {
  const entry = registry(ids.a)
  logPaths.delete(ids.a)
  globalThis.__DSH_INCOGNITO__.map.set(ids.a, { ...entry, burnAfterRead: true, logPath: logPaths.get(ids.x) })
  const result = await run('off confirm', ids.a)
  assert.equal(result.kind, 'error', result.text)
  assert.match(result.text, /已拒绝删除/u)
  assert.ok(existsSync(join(root, 'sessions', PROJECT, ids.x)), '被误指向的会话被删除了')
  assert.ok(existsSync(join(root, 'storages', 'session_projcache', 'sessions', `${ids.a}.json`)), '本会话缓存被提前删除')
})

await check('问题#2 burn=on 时裸 /incognito off 拒绝直接删历史，必须 off confirm 或 off burn=off', async () => {
  logPaths.set(ids.a, join(root, 'sessions', PROJECT, ids.a, 'session.v4.jsonl.zstd'))
  const blocked = await run('off', ids.a)
  assert.equal(blocked.kind, 'error', blocked.text)
  assert.match(blocked.text, /off confirm/u)
  assert.match(blocked.text, /off burn=off/u)
  assert.ok(existsSync(join(root, 'sessions', PROJECT, ids.a)), '未确认却删除了会话目录')
  assert.ok(registry(ids.a), '未确认却移除了无痕状态')
})

await check('焚毁正例：off confirm 只删除本会话目录与缓存', async () => {
  logPaths.set(ids.a, join(root, 'sessions', PROJECT, ids.a, 'session.v4.jsonl.zstd'))
  const result = await run('off confirm', ids.a)
  assert.equal(result.kind, 'success', result.text)
  assert.equal(existsSync(join(root, 'sessions', PROJECT, ids.a)), false, '会话目录仍在')
  assert.equal(existsSync(join(root, 'storages', 'session_projcache', 'sessions', `${ids.a}.json`)), false, '投影缓存仍在')
  assert.ok(existsSync(join(root, 'sessions', PROJECT, ids.x)), '无关会话被误删')
  assert.ok(existsSync(join(root, 'sessions', PROJECT, ids.b)), '无关会话被误删')
  assert.equal(registry(ids.a), undefined, '登记项未清除')
})

await check('阅后即焚关闭时退出不删除任何文件', async () => {
  await run('on inject=off write=off burn=off', ids.b)
  const result = await run('off', ids.b)
  assert.equal(result.kind, 'success', result.text)
  assert.ok(existsSync(join(root, 'sessions', PROJECT, ids.b)), '关闭焚毁却删除了目录')
})

await check('N3 /incognito off burn=off 覆盖宿主 burn=on，不带参数时遵循宿主 burn 值', async () => {
  await run('on inject=off write=off burn=on', ids.b)
  const resOverride = await run('off burn=off', ids.b)
  assert.equal(resOverride.kind, 'success', resOverride.text)
  assert.ok(existsSync(join(root, 'sessions', PROJECT, ids.b)), 'off burn=off 却删除了目录')
  assert.equal(registry(ids.b), undefined, '登记项未清除')

  await run('on inject=off write=off burn=off', ids.b)
  const resKeep = await run('off', ids.b)
  assert.equal(resKeep.kind, 'success', resKeep.text)
  assert.ok(existsSync(join(root, 'sessions', PROJECT, ids.b)), '宿主 burn=off 时裸 off 删除了目录')
})

await check('问题#3 & N5 sessions.json 不含 cwd/日志路径；burn=off 跨 dispose 与归档均保留，取消归档后仍拦截 memory_save', async () => {
  await run('on inject=on write=off burn=off', ids.b)
  const rawJson = await readFile(join(root, 'dsh-incognito', 'sessions.json'), 'utf8')
  const persisted = JSON.parse(rawJson)
  assert.equal(persisted.sessions[ids.b]?.injectMemory, true)
  assert.equal(persisted.sessions[ids.b]?.writeMemory, false)
  assert.equal(rawJson.includes('"cwd"'), false, 'sessions.json 不应包含 cwd 字段')
  assert.equal(rawJson.includes('"logPath"'), false, 'sessions.json 不应包含 logPath 字段')
  assert.equal(rawJson.includes('session.v4.jsonl.zstd'), false, 'sessions.json 不应包含日志路径')

  // session/disposed must NOT drop burn=off so resumed sessions keep write=off protection
  await host.emit('session/disposed', { id: ids.b })
  await sleep(60)
  assert.ok(registry(ids.b), 'burn=off 会话 dispose 后不应失效（续接需保持无痕）')
  const decisionAfterDispose = await host.emit('tools/pre-execute', { name: 'memory_save', agent: { session: { id: ids.b } } }, next)
  assert.equal(decisionAfterDispose.kind, 'deny', '续接会话后 write=off 拦截失效')

  // workspace/session-archived must ALSO preserve burn=off so unarchived sessions keep protection
  await host.emit('workspace/session-archived', { sessionId: ids.b })
  await sleep(60)
  assert.ok(registry(ids.b), 'burn=off 会话归档后不应解除无痕状态')
  const decisionAfterArchive = await host.emit('tools/pre-execute', { name: 'memory_save', agent: { session: { id: ids.b } } }, next)
  assert.equal(decisionAfterArchive.kind, 'deny', '归档恢复后 memory_save 被放行')
  const afterArchive = JSON.parse(await readFile(join(root, 'dsh-incognito', 'sessions.json'), 'utf8'))
  assert.ok(afterArchive.sessions[ids.b], 'burn=off 会话归档后 sessions.json 不应丢失')

  // Only explicit /incognito off clears a burn=off session
  await run('off', ids.b)
  assert.equal(registry(ids.b), undefined, '显式 off 后登记表未清除')
})

await check('status json 返回结构化状态对象', async () => {
  await run('on inject=on write=off burn=off', ids.b)
  const res = await run('status json', ids.b)
  assert.equal(res.kind, 'success', res.text)
  const data = JSON.parse(res.text)
  assert.equal(data.active, true)
  assert.deepEqual(data.mode, { injectMemory: true, writeMemory: false, burnAfterRead: false })
  assert.equal(typeof data.defaults?.burnAfterRead, 'boolean')
  assert.equal(typeof data.hook?.live, 'boolean')
  await run('off burn=off', ids.b)
})

await check('session/disposed 触发焚毁', async () => {
  await run('on', ids.b)
  await host.emit('session/disposed', { id: ids.b })
  await sleep(120)
  assert.equal(existsSync(join(root, 'sessions', PROJECT, ids.b)), false, '释放会话时未焚毁')
})

await check('workspace/session-archived 触发焚毁', async () => {
  await run('on', ids.x)
  await host.emit('workspace/session-archived', { sessionId: ids.x })
  await sleep(120)
  assert.equal(existsSync(join(root, 'sessions', PROJECT, ids.x)), false, '归档路径未焚毁')
})

await check('无交互界面时裸命令按默认组合开启', async () => {
  const result = await run('', ids.fresh)
  assert.equal(result.kind, 'success', result.text)
  assert.match(result.text, /NO_PROVIDER/u)
  assert.equal(registry(ids.fresh).burnAfterRead, true)
})

await check('焚毁审计日志已写入且重入归档未重复焚毁', async () => {
  const text = await readFile(join(root, 'dsh-incognito', 'burn.log'), 'utf8')
  const aBurns = text.split('\n').filter(line => line.includes(`burn session=${ids.a} `) && line.includes('ok=true'))
  assert.equal(aBurns.length, 1, `期望仅 1 条成功焚毁审计，实际 ${aBurns.length} 条`)
  assert.ok(archiveEmitCount >= 1, 'archiveSession 未触发重入路径')
})

await check('非法会话 id（路径穿越、末尾带点、Windows 保留名）均拒绝焚毁', async () => {
  for (const evilId of ['../escape', '...', 'victim.', 'con', 'nul.txt']) {
    globalThis.__DSH_INCOGNITO__.map.set(evilId, {
      injectMemory: false,
      writeMemory: false,
      burnAfterRead: true,
      since: Date.now(),
      logPath: join(root, 'sessions', PROJECT, evilId, 'session.v4.jsonl.zstd'),
    })
    const result = await run('off confirm', evilId)
    assert.equal(result.kind, 'error', `未拒绝非法 id: ${evilId}`)
    assert.match(result.text, /非法路径字符|保留名|已拒绝删除/u)
    globalThis.__DSH_INCOGNITO__.map.delete(evilId)
  }
})

await check('交互提问被用户取消（ASK_ABORTED）时不开启无痕模式', async () => {
  const prevAsk = services.userQuestions.ask
  services.userQuestions.ask = async () => {
    const err = new Error('aborted')
    err.code = 'ASK_ABORTED'
    throw err
  }
  try {
    const cancelId = 'sess-cancel-test'
    const result = await run('', cancelId)
    assert.equal(result.kind, 'success', result.text)
    assert.match(result.text, /已取消/u)
    assert.equal(registry(cancelId), undefined, '取消交互却开启了无痕')
  } finally {
    services.userQuestions.ask = prevAsk
  }
})

await check('status 能识别未打补丁的集成', async () => {
  const fakeHome = join(root, 'fake-appdata')
  const fakeHook = join(fakeHome, 'npm', 'node_modules', '@agentmemory', 'agentmemory', 'dist', 'integrations', 'dsh.mjs')
  await mkdir(dirname(fakeHook), { recursive: true })
  await writeFile(fakeHook, 'export function apply() {}\n')
  const savedAppData = process.env.APPDATA
  const savedHookEnv = process.env.AGENTMEMORY_HOOK
  process.env.APPDATA = fakeHome
  delete process.env.AGENTMEMORY_HOOK
  try {
    const result = await run('status', ids.fresh)
    assert.match(result.text, /上报拦截：未就位/u)
  } finally {
    process.env.APPDATA = savedAppData
    if (savedHookEnv !== undefined) process.env.AGENTMEMORY_HOOK = savedHookEnv
  }
})

const projectLeft = existsSync(join(root, 'sessions', PROJECT))
await check('项目目录本身保留', () => {
  assert.ok(projectLeft, '项目目录被删除了')
})

await check('N2 旧版补丁（含旧 inline autoEnable）可增量升级补齐 10 处守卫且移除旧 autoEnable', async () => {
  const simFile = join(root, 'sim-old-patched-dsh.mjs')
  const oldPatched = [
    'export function apply(ctx) {',
    '\t// [dsh-incognito] Shared per-session switch state, written by the dsh-incognito bundle.',
    '\tconst incognitoOf = (id) => undefined;',
    '\tasync function post(path, body, signal) {',
    '\t\treturn { status: 200, body: {} };',
    '\t}',
    '\tfunction sessionState(session) {',
    '\t\tconst cwd = "";',
    '\t\tconst current = {};',
    '\t\t\t// [dsh-incognito] A memory-write-off session never registers on the daemon.',
    '\t\t\tif (globalThis.__DSH_INCOGNITO__?.autoEnable === true && session?.id && globalThis.__DSH_INCOGNITO__.map instanceof Map && !globalThis.__DSH_INCOGNITO__.map.has(session.id)) { const dm = globalThis.__DSH_INCOGNITO__.defaultMode; globalThis.__DSH_INCOGNITO__.map.set(session.id, { injectMemory: Boolean(dm?.injectMemory), writeMemory: Boolean(dm?.writeMemory), burnAfterRead: dm?.burnAfterRead !== false, since: Date.now() }); }',
    '\t\t\tif (incognitoOf(session.id)?.writeMemory !== false) enqueue(current, async () => {',
    '\t\t\t\tcurrent.context = safe((await post("/session/start", {',
    '\t\t\t\t\tsessionId: session.id,',
    '\t\t\t\t\tcwd,',
    '\t\t\t\t\tproject: current.project,',
    '\t\t\t\t\tagentId: "dsh"',
    '\t\t\t\t})).body.context);',
    '\t\t\t});',
    '\t\t\tcurrent.ready = current.tail;',
    '\t}',
    '\tfunction observe(session, state, event, hookType, data) {',
    '\t\t// [dsh-incognito] Memory-write-off sessions report nothing, before any spool write.',
    '\t\tif (incognitoOf(session.id)?.writeMemory === false) return;',
    '\t\tenqueue(state, async () => {',
    '\t\t\tif (await deliver(body) === "retry") appendSpool(url, eventId, body, "unreachable");',
    '\t\t});',
    '\t}',
    '\tfunction finish(id, state) {',
    '\t\t// [dsh-incognito] A memory-write-off session never reports its end.',
    '\t\tif (incognitoOf(id)?.writeMemory !== false) enqueue(state, () => post("/session/end", { sessionId: id }));',
    '\t}',
    '\tctx.on("session/created", sessionState);',
    '\tctx.on("session/disposed", (session) => {',
    '\t\tdisposed.add(session);',
    '\t\tconst state = states.get(session.id);',
    '\t\tif (state) finish(session.id, state);',
    '\t});',
    '\tctx.on("agent/pre-step", async ({ agent, signal }, next) => {',
    '\t\t// [dsh-incognito] Memory-in-off sessions receive no saved-memory context.',
    '\t\tif (incognitoOf(agent?.session?.id)?.injectMemory === false) return next();',
    '\t\tconst decision = await next();',
    '\t\tconst state = sessionState(agent.session);',
    '\t\tawait state.ready;',
    '\t\tif (signal.aborted || state.closing || closing) return decision;',
    '\t\tif (signal.aborted || state.closing || closing || state.injected || !state.context) return decision;',
    '\t\treturn decision;',
    '\t});',
    '\tconst drain = () => {',
    '\t\tdraining = drainSpool(url, (item) => deliver({',
    '\t\t\t...item.body,',
    '\t\t}), {});',
    '\t};',
    '}',
    '',
  ].join('\n')
  await writeFile(simFile, oldPatched, 'utf8')
  const out = execFileSync(process.execPath, [join(packageRoot, 'scripts', 'patch-agentmemory.mjs'), '--file', simFile], {
    encoding: 'utf8',
  })
  assert.equal(out.includes('无需改动'), false, `旧补丁不应输出无需改动，实际：${out}`)
  const upgraded = await readFile(simFile, 'utf8')
  assert.ok(upgraded.includes(NEW_HOOK_MARKERS.handshake), '旧补丁升级后缺少 v2 Runtime handshake (v2) 标记')
  assert.match(upgraded, /\/\/ \[dsh-incognito\] Auto-enable only on genuinely new session creation/u)
  assert.ok(upgraded.includes(NEW_HOOK_MARKERS.sessionStart), '旧补丁升级后缺少 v2 session-start（queue-checked）标记')
  assert.ok(upgraded.includes(NEW_HOOK_MARKERS.observe), '旧补丁升级后缺少 v2 observe（queue-checked）标记')
  assert.ok(upgraded.includes(NEW_HOOK_MARKERS.preStep), '旧补丁升级后缺少 v2 pre-step（post-await checked）标记')
  assert.match(upgraded, /\/\/ \[dsh-incognito\] Trigger lazy \/session\/start on first non-incognito agent step\./u)
  assert.match(upgraded, /\/\/ \[dsh-incognito\] Never drain spooled records/u)
  assert.ok(upgraded.includes(NEW_HOOK_MARKERS.sessionArchived), '旧补丁升级后缺少 v2 session-archived（deduped）标记')
  assert.equal(upgraded.includes('globalThis.__DSH_INCOGNITO__?.autoEnable === true'), false, '旧版 sessionState 内联 autoEnable 未清除')
  const checkOut = execFileSync(process.execPath, [join(packageRoot, 'scripts', 'patch-agentmemory.mjs'), '--check', '--file', simFile], {
    encoding: 'utf8',
  })
  assert.match(checkOut, /结论：守卫齐全/u, `升级后 --check 应报告守卫齐全，实际：${checkOut}`)
  const okGuards = checkOut.split('\n').filter(line => line.includes('✔')).length
  assert.equal(okGuards, 10, `升级后 --check 应有 10 处守卫就位，实际 ${okGuards}：\n${checkOut}`)
})

await check('问题#4 patch-agentmemory.mjs 同步发现 PNPM_HOME 与 NVM_SYMLINK 下的 dsh.mjs', async () => {
  const pnpmDir = join(root, 'fake-pnpm')
  const pnpmHook = join(pnpmDir, 'global', '5', 'node_modules', '@agentmemory', 'agentmemory', 'dist', 'integrations', 'dsh.mjs')
  await mkdir(dirname(pnpmHook), { recursive: true })
  await writeFile(pnpmHook, 'export function apply() {}\n', 'utf8')

  const nvmDir = join(root, 'fake-nvm')
  const nvmHook = join(nvmDir, 'node_modules', '@agentmemory', 'agentmemory', 'dist', 'integrations', 'dsh.mjs')
  await mkdir(dirname(nvmHook), { recursive: true })
  await writeFile(nvmHook, 'export function apply() {}\n', 'utf8')

  const emptyAppData = join(root, 'no-appdata')
  const outPnpm = execFileSync(process.execPath, [join(packageRoot, 'scripts', 'patch-agentmemory.mjs'), '--check'], {
    encoding: 'utf8',
    env: { ...process.env, AGENTMEMORY_HOOK: '', APPDATA: emptyAppData, PNPM_HOME: pnpmDir, NVM_SYMLINK: '' },
  })
  assert.equal(outPnpm.includes(pnpmHook), true, `未发现 PNPM_HOME 下的 dsh.mjs：${outPnpm}`)

  const outNvm = execFileSync(process.execPath, [join(packageRoot, 'scripts', 'patch-agentmemory.mjs'), '--check'], {
    encoding: 'utf8',
    env: { ...process.env, AGENTMEMORY_HOOK: '', APPDATA: emptyAppData, PNPM_HOME: '', NVM_SYMLINK: nvmDir },
  })
  assert.equal(outNvm.includes(nvmHook), true, `未发现 NVM_SYMLINK 下的 dsh.mjs：${outNvm}`)
})

await check('N4 篡改 sessions.json 的 pendingBurns.cache 不会误删任意文件', async () => {
  const sentinel = join(root, 'must-not-be-deleted.txt')
  await writeFile(sentinel, 'precious data', 'utf8')
  const tamperedId = 'sess-tampered-1'
  const tamperedDir = join(root, 'sessions', PROJECT, tamperedId)
  await mkdir(tamperedDir, { recursive: true })
  await writeFile(
    join(root, 'dsh-incognito', 'sessions.json'),
    JSON.stringify({
      version: 1,
      sessions: {},
      pendingBurns: {
        [tamperedId]: {
          id: tamperedId,
          directory: tamperedDir,
          cache: sentinel,
          reason: 'tampered',
          since: Date.now(),
        },
        'sess-mismatch-key': {
          id: 'different-id',
          directory: tamperedDir,
          cache: sentinel,
          reason: 'tampered-id',
          since: Date.now(),
        },
      },
    }),
    'utf8',
  )
  const host2 = makeContext(services)
  plugin.apply(host2.ctx)
  await sleep(150)
  assert.ok(existsSync(sentinel), '篡改 pendingBurns.cache 导致任意文件被误删！')
  await host2.disposeAll()
})

await check('问题#7 & Batch3-2 auto=on 仅登记真正新建会话，绝不误标续接旧会话，且开启 write=off 清理 spool', async () => {
  await run('default auto=on', ids.fresh)
  const cfg = JSON.parse(await readFile(join(root, 'incognito.config.json'), 'utf8'))
  assert.equal(cfg.autoEnableNewSessions, true)
  assert.equal(globalThis.__DSH_INCOGNITO__.autoEnable, true)

  // Genuinely brand-new session -> auto-enabled
  const autoId = 'sess-auto-new-1'
  await host.emit('session/created', { id: autoId, header: { createdAt: Date.now() } })
  assert.ok(registry(autoId), 'autoEnableNewSessions 未自动登记真正新建的会话')

  // Old/resumed session cases -> must NEVER be auto-enabled!
  const oldCreatedId = 'sess-resumed-old-ts'
  await host.emit('session/created', { id: oldCreatedId, header: { createdAt: Date.now() - 120_000 } })
  assert.equal(registry(oldCreatedId), undefined, 'auto=on 误把旧 createdAt 会话标记为无痕/焚毁')

  const resumedFlagId = 'sess-resumed-flag'
  await host.emit('session/created', { id: resumedFlagId, isResumed: true })
  assert.equal(registry(resumedFlagId), undefined, 'auto=on 误把 isResumed 会话标记为无痕/焚毁')

  const onDiskOldId = 'sess-resumed-on-disk'
  const onDiskDir = join(root, 'sessions', PROJECT, onDiskOldId)
  await mkdir(onDiskDir, { recursive: true })
  const f1 = zstdCompressSync(Buffer.from(`${JSON.stringify({ type: 'session', id: onDiskOldId, createdAt: Date.now() })}\n`))
  const f2 = zstdCompressSync(Buffer.from(`${JSON.stringify({ type: 'user/message', seq: 1 })}\n`))
  await writeFile(join(onDiskDir, 'session.v4.jsonl.zstd'), Buffer.concat([f1, f2]))
  await host.emit('session/created', { id: onDiskOldId })
  assert.equal(registry(onDiskOldId), undefined, 'auto=on 误把磁盘已有历史多帧日志的旧会话标记为无痕/焚毁')

  const spoolPath = join(root, 'spool')
  await mkdir(spoolPath, { recursive: true })
  const spoolFile = join(spoolPath, 'target.jsonl')
  await writeFile(
    spoolFile,
    [
      JSON.stringify({ eventId: 'e1', body: { sessionId: autoId, text: 'secret' } }),
      JSON.stringify({ eventId: 'e2', body: { sessionId: 'other-sess', text: 'keep' } }),
    ].join('\n') + '\n',
    'utf8',
  )
  await run('on inject=off write=off burn=off', autoId)
  const afterSpool = await readFile(spoolFile, 'utf8')
  assert.equal(afterSpool.includes(autoId), false, 'spool 中无痕会话待发项未被清理')
  assert.equal(afterSpool.includes('other-sess'), true, 'spool 中其他会话待发项被误删')

  await run('off burn=off', autoId)
  await run('default auto=off', ids.fresh)
})

await check('问题#1 多帧真实 .zstd 日志与嵌套 request-images 附件可正确清理；损坏 .zstd 保守跳过并明确报告残留', async () => {
  const soloHash = 'a'.repeat(64)
  const sharedHash = 'b'.repeat(64)

  // Case 1: real multi-frame .zstd logs + nested DSH request-images/<prefix>/<hash> layout
  const zstdRoot = await mkdtemp(join(tmpdir(), 'incognito-att-zstd-real-'))
  const savedHome = process.env.DSH_HOME
  process.env.DSH_HOME = zstdRoot
  const deletedIndexIds = []
  services.sessionQuery = {
    async deleteSession(id) {
      deletedIndexIds.push(id)
    },
  }
  try {
    const soloDir = join(zstdRoot, 'cache', 'attachments', 'request-images', 'aa')
    const sharedDir = join(zstdRoot, 'cache', 'attachments', 'request-images', 'bb')
    await mkdir(soloDir, { recursive: true })
    await mkdir(sharedDir, { recursive: true })
    const soloFile = join(soloDir, soloHash)
    const sharedFile = join(sharedDir, sharedHash)
    await writeFile(soloFile, 'solo-img-bytes')
    await writeFile(sharedFile, 'shared-img-bytes')

    const burnId = 'sess-zstd-burn'
    const keepId = 'sess-zstd-keep'
    const burnDir = join(zstdRoot, 'sessions', PROJECT, burnId)
    const keepDir = join(zstdRoot, 'sessions', PROJECT, keepId)
    await mkdir(burnDir, { recursive: true })
    await mkdir(keepDir, { recursive: true })
    // Concatenate multiple real zstd frames just like real DSH session.v4.jsonl.zstd
    const burnLog = Buffer.concat([
      zstdCompressSync(Buffer.from(`{"type":"session","id":"${burnId}"}\n`)),
      zstdCompressSync(Buffer.from(`{"img":"${soloHash}"}\n`)),
      zstdCompressSync(Buffer.from(`{"img":"${sharedHash}"}\n`)),
    ])
    const keepLog = Buffer.concat([
      zstdCompressSync(Buffer.from(`{"type":"session","id":"${keepId}"}\n`)),
      zstdCompressSync(Buffer.from(`{"img":"${sharedHash}"}\n`)),
    ])
    await writeFile(join(burnDir, 'session.v4.jsonl.zstd'), burnLog)
    await writeFile(join(keepDir, 'session.v4.jsonl.zstd'), keepLog)
    logPaths.set(burnId, join(burnDir, 'session.v4.jsonl.zstd'))

    await run('on inject=off write=off burn=on', burnId)
    const res = await run('off confirm', burnId)
    assert.equal(res.kind, 'success', res.text)
    assert.equal(res.text.includes('残留'), false, `完整清理不应报告残留：${res.text}`)
    assert.equal(existsSync(soloFile), false, '多帧 .zstd + 嵌套 request-images 孤立附件未被删除')
    assert.equal(existsSync(sharedFile), true, '其他 .zstd 会话引用的共享附件被误删')
    assert.deepEqual([...new Set(deletedIndexIds)], [burnId], '未调用可选 sessionQuery.deleteSession')

    // Case 2: corrupt .zstd log in a sibling session -> conservatively skip AND explicitly report residual!
    const corruptSoloHash = 'c'.repeat(64)
    const corruptSoloFile = join(zstdRoot, 'cache', 'attachments', 'request-images', 'cc', corruptSoloHash)
    await mkdir(dirname(corruptSoloFile), { recursive: true })
    await writeFile(corruptSoloFile, 'must-survive-corrupt-sibling')

    const corruptSiblingDir = join(zstdRoot, 'sessions', PROJECT, 'sess-corrupt-zstd')
    await mkdir(corruptSiblingDir, { recursive: true })
    await writeFile(join(corruptSiblingDir, 'session.v4.jsonl.zstd'), Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00]))

    const burnCorruptId = 'sess-burn-with-corrupt-sibling'
    const burnCorruptDir = join(zstdRoot, 'sessions', PROJECT, burnCorruptId)
    await mkdir(burnCorruptDir, { recursive: true })
    await writeFile(join(burnCorruptDir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(`{"img":"${corruptSoloHash}"}\n`)))
    logPaths.set(burnCorruptId, join(burnCorruptDir, 'session.v4.jsonl.zstd'))

    await run('on inject=off write=off burn=on', burnCorruptId)
    const resCorrupt = await run('off confirm', burnCorruptId)
    assert.equal(resCorrupt.kind, 'success', resCorrupt.text)
    assert.equal(existsSync(corruptSoloFile), true, '遇损坏 .zstd 会话时不应冒险删除附件')
    assert.match(resCorrupt.text, /残留.*附件缓存未清理/u, `跳过附件清理时未在回复中写明残留：${resCorrupt.text}`)
  } finally {
    process.env.DSH_HOME = savedHome
    delete services.sessionQuery
  }
})

await check('严重#2 改 burn=off 后清除 pendingBurns，重启恢复不再误删会话目录', async () => {
  const keepId = 'sess-cancel-pending-burn'
  const keepDir = join(root, 'sessions', PROJECT, keepId)
  await mkdir(keepDir, { recursive: true })
  await writeFile(join(keepDir, 'session.v4.jsonl'), '{"keep":true}\n')
  logPaths.set(keepId, join(keepDir, 'session.v4.jsonl'))

  // Simulate a failed burn left in pendingBurns, while session was switched to burn=off
  await writeFile(
    join(root, 'dsh-incognito', 'sessions.json'),
    JSON.stringify({
      version: 1,
      sessions: {
        [keepId]: { injectMemory: false, writeMemory: false, burnAfterRead: false, since: Date.now() },
      },
      pendingBurns: {
        [keepId]: { id: keepId, directory: keepDir, reason: 'exit', since: Date.now() },
      },
    }),
    'utf8',
  )
  globalThis.__DSH_INCOGNITO__.map.delete(keepId)
  const host3 = makeContext(services)
  plugin.apply(host3.ctx)
  await sleep(150)
  assert.equal(existsSync(keepDir), true, '已改 burn=off 的会话被 pendingBurns 误删')
  await host3.disposeAll()
  globalThis.__DSH_INCOGNITO__.map.delete(keepId)
})

await check('严重#5 无运行时握手且未找到 dsh.mjs 时，enable(write=off) 仍明确警告', async () => {
  const prevHook = globalThis.__DSH_INCOGNITO_HOOK__
  const prevHookEnv = process.env.AGENTMEMORY_HOOK
  const prevAppData = process.env.APPDATA
  const prevPnpm = process.env.PNPM_HOME
  const prevNvm = process.env.NVM_SYMLINK
  delete globalThis.__DSH_INCOGNITO_HOOK__
  delete process.env.AGENTMEMORY_HOOK
  process.env.APPDATA = join(root, 'empty-appdata')
  process.env.PNPM_HOME = join(root, 'empty-pnpm')
  process.env.NVM_SYMLINK = join(root, 'empty-nvm')
  try {
    const res = await run('on inject=off write=off burn=off', 'sess-warn-check')
    assert.equal(res.kind, 'success', res.text)
    assert.match(res.text, /警告：/u, '未握手时开启 write=off 缺少明确警告')
    await run('off burn=off', 'sess-warn-check')
  } finally {
    if (prevHook !== undefined) globalThis.__DSH_INCOGNITO_HOOK__ = prevHook
    if (prevHookEnv !== undefined) process.env.AGENTMEMORY_HOOK = prevHookEnv
    process.env.APPDATA = prevAppData
    if (prevPnpm === undefined) delete process.env.PNPM_HOME
    else process.env.PNPM_HOME = prevPnpm
    if (prevNvm === undefined) delete process.env.NVM_SYMLINK
    else process.env.NVM_SYMLINK = prevNvm
  }
})

await check('中等#1 非无痕会话执行 /incognito burn 不越权关闭记忆带入与写入', async () => {
  const burnOnlyId = 'sess-burn-only'
  const res = await run('burn', burnOnlyId)
  assert.equal(res.kind, 'success', res.text)
  const entry = registry(burnOnlyId)
  assert.equal(entry.burnAfterRead, true)
  assert.equal(entry.injectMemory, true, '/incognito burn 不应顺带关闭 injectMemory')
  assert.equal(entry.writeMemory, true, '/incognito burn 不应顺带关闭 writeMemory')
  await run('off burn=off', burnOnlyId)
})

await check('问题#1 spool 存在 .lock 时跳过重写并明确报告残留，解锁后自动后台重试清理', async () => {
  const lockId = 'sess-spool-locked-retry'
  await seedSession(lockId)
  const spoolPath = join(root, 'spool')
  await mkdir(spoolPath, { recursive: true })
  const lockedFile = join(spoolPath, 'busy.jsonl')
  const lockFile = join(spoolPath, 'busy.lock')
  await writeFile(
    lockedFile,
    [
      JSON.stringify({ eventId: 'x1', body: { sessionId: lockId } }),
      JSON.stringify({ eventId: 'x2', body: { sessionId: 'other-keep' } }),
    ].join('\n') + '\n',
    'utf8',
  )
  await writeFile(lockFile, 'pid', 'utf8')
  try {
    await run('on inject=off write=off burn=on', lockId)
    const burnRes = await run('off confirm', lockId)
    assert.equal(burnRes.kind, 'success', burnRes.text)
    assert.match(burnRes.text, /残留.*spool.*稍后重试/u, `spool 被锁时未在回复中写明残留与重试：${burnRes.text}`)
    const whileLocked = await readFile(lockedFile, 'utf8')
    assert.equal(whileLocked.includes(lockId), true, '有 .lock 时不应强行重写 spool')
    assert.equal(globalThis.__DSH_INCOGNITO__.burned.has(lockId), true, '未在 burned 集合登记被锁会话')

    // Unlock spool and wait for the scheduled 1.5s retry to clean it up automatically
    await rm(lockFile, { force: true })
    await sleep(1900)
    const afterUnlock = await readFile(lockedFile, 'utf8')
    assert.equal(afterUnlock.includes(lockId), false, '解锁后后台重试未清理残留 spool 记录')
    assert.equal(afterUnlock.includes('other-keep'), true, '重试清理误删了其他会话 spool 记录')
  } finally {
    await rm(lockFile, { force: true })
  }
})

await check('新问题#1&#2 卸载插件不删活跃 burn=on 会话；多进程启动仅回收已退出进程残留，不误删存活进程会话', async () => {
  const crashRoot = await mkdtemp(join(tmpdir(), 'incognito-multiprocess-'))
  const savedHome = process.env.DSH_HOME
  process.env.DSH_HOME = crashRoot

  // Spawn a real live helper process so process.kill(liveChild.pid, 0) genuinely returns alive
  const liveChild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'ignore' })
  const liveBurnId = 'sess-live-other-proc'
  const deadBurnId = 'sess-dead-other-proc'
  const keepOffId = 'sess-keep-burn-off'
  const liveDir = join(crashRoot, 'sessions', PROJECT, liveBurnId)
  const deadDir = join(crashRoot, 'sessions', PROJECT, deadBurnId)
  const keepDir = join(crashRoot, 'sessions', PROJECT, keepOffId)
  const deadCache = join(crashRoot, 'storages', 'session_projcache', 'sessions', `${deadBurnId}.json`)
  await mkdir(liveDir, { recursive: true })
  await mkdir(deadDir, { recursive: true })
  await mkdir(keepDir, { recursive: true })
  await mkdir(dirname(deadCache), { recursive: true })
  await writeFile(join(liveDir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from('{"live":1}\n')))
  await writeFile(join(deadDir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from('{"dead":1}\n')))
  await writeFile(join(keepDir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from('{"keep":1}\n')))
  await writeFile(deadCache, '{}')
  await mkdir(join(crashRoot, 'dsh-incognito'), { recursive: true })
  await writeFile(
    join(crashRoot, 'dsh-incognito', 'sessions.json'),
    JSON.stringify({
      version: 1,
      sessions: {
        [liveBurnId]: {
          injectMemory: false,
          writeMemory: false,
          burnAfterRead: true,
          since: Date.now() - 2000,
          ownerPid: liveChild.pid,
          ownerBootId: 'boot-live-proc',
          updatedAt: Date.now() - 2000,
        },
        [deadBurnId]: {
          injectMemory: false,
          writeMemory: false,
          burnAfterRead: true,
          since: Date.now() - 5000,
          ownerPid: 999999,
          ownerBootId: 'boot-dead-proc',
          updatedAt: Date.now() - 5000,
        },
        [keepOffId]: {
          injectMemory: false,
          writeMemory: false,
          burnAfterRead: false,
          since: Date.now() - 5000,
          ownerPid: 999999,
          ownerBootId: 'boot-dead-proc',
          updatedAt: Date.now() - 5000,
        },
      },
      pendingBurns: {},
    }),
    'utf8',
  )
  globalThis.__DSH_INCOGNITO__.map.delete(liveBurnId)
  globalThis.__DSH_INCOGNITO__.map.delete(deadBurnId)
  globalThis.__DSH_INCOGNITO__.map.delete(keepOffId)
  try {
    const hostSecond = makeContext(services)
    plugin.apply(hostSecond.ctx)
    await sleep(220)
    assert.equal(existsSync(liveDir), true, '第二个进程启动误删了存活进程正在使用的 burn=on 会话！')
    assert.equal(existsSync(deadDir), false, '重启后未自动回收已退出进程残留的 burn=on 会话目录')
    assert.equal(existsSync(deadCache), false, '重启后未自动回收已退出进程残留的 burn=on 缓存')
    assert.equal(existsSync(keepDir), true, '重启回收误删了 burn=off 会话目录')
    assert.ok(registry(keepOffId), '重启后 burn=off 会话状态丢失')

    // Unloading/reloading plugin (ctx.effect dispose) must NOT delete active burn=on sessions!
    const activeReloadId = 'sess-active-during-reload'
    const activeReloadDir = join(crashRoot, 'sessions', PROJECT, activeReloadId)
    await mkdir(activeReloadDir, { recursive: true })
    await writeFile(join(activeReloadDir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from('{"reload":1}\n')))
    globalThis.__DSH_INCOGNITO__.map.set(activeReloadId, {
      injectMemory: false,
      writeMemory: false,
      burnAfterRead: true,
      since: Date.now(),
    })
    await hostSecond.disposeAll()
    assert.equal(existsSync(activeReloadDir), true, '卸载/重载插件时误删了正在使用的 burn=on 会话！')
    globalThis.__DSH_INCOGNITO__.map.delete(activeReloadId)

    // Now kill the live child process and start another host -> liveDir MUST now be reaped!
    liveChild.kill()
    await new Promise(resolve => liveChild.once('exit', resolve))
    await sleep(60)
    const hostAfterExit = makeContext(services)
    plugin.apply(hostAfterExit.ctx)
    await sleep(220)
    assert.equal(existsSync(liveDir), false, '原进程退出后，新启动进程未回收残留的 burn=on 会话')
    await hostAfterExit.disposeAll()
  } finally {
    try {
      liveChild.kill()
    } catch {}
    globalThis.__DSH_INCOGNITO__.map.delete(keepOffId)
    process.env.DSH_HOME = savedHome
  }
})

await check('图二#1 焚毁中途退出，retryPendingBurn 复用完整流程清理附件、spool、索引与目录', async () => {
  const retryRoot = await mkdtemp(join(tmpdir(), 'incognito-full-retry-'))
  const savedHome = process.env.DSH_HOME
  const savedSpoolDir = process.env.AGENTMEMORY_CAPTURE_SPOOL_DIR
  process.env.DSH_HOME = retryRoot
  const retrySpoolDir = join(retryRoot, 'spool')
  process.env.AGENTMEMORY_CAPTURE_SPOOL_DIR = retrySpoolDir
  const retryId = 'sess-mid-burn-crash'
  const retryHash = 'd'.repeat(64)
  const retryDir = join(retryRoot, 'sessions', PROJECT, retryId)
  const retryAtt = join(retryRoot, 'cache', 'attachments', 'request-images', 'dd', retryHash)
  const retryCache = join(retryRoot, 'storages', 'session_projcache', 'sessions', `${retryId}.json`)
  const retrySpoolFile = join(retrySpoolDir, 'local-3111.jsonl')
  const indexedDeleted = []
  services.sessionQuery = {
    async deleteSession(id) {
      indexedDeleted.push(id)
    },
  }
  await mkdir(retryDir, { recursive: true })
  await mkdir(dirname(retryAtt), { recursive: true })
  await mkdir(dirname(retryCache), { recursive: true })
  await mkdir(retrySpoolDir, { recursive: true })
  await writeFile(join(retryDir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(`{"img":"${retryHash}"}\n`)))
  await writeFile(retryAtt, 'orphan-img')
  await writeFile(retryCache, '{}')
  await writeFile(
    retrySpoolFile,
    [
      JSON.stringify({ eventId: 'r1', body: { sessionId: retryId } }),
      JSON.stringify({ eventId: 'r2', body: { sessionId: 'other-session' } }),
    ].join('\n') + '\n',
    'utf8',
  )
  await mkdir(join(retryRoot, 'dsh-incognito'), { recursive: true })
  await writeFile(
    join(retryRoot, 'dsh-incognito', 'sessions.json'),
    JSON.stringify({
      version: 1,
      sessions: {
        [retryId]: { injectMemory: false, writeMemory: false, burnAfterRead: true, since: Date.now() - 5000, ownerPid: 999999, ownerBootId: 'dead' },
      },
      pendingBurns: {
        [retryId]: { id: retryId, directory: retryDir, reason: 'exit', since: Date.now() - 5000, ownerPid: 999999, ownerBootId: 'dead' },
      },
    }),
    'utf8',
  )
  try {
    const hostRetry = makeContext(services)
    plugin.apply(hostRetry.ctx)
    await sleep(250)
    assert.equal(existsSync(retryDir), false, 'retryPendingBurn 未删除会话目录')
    assert.equal(existsSync(retryCache), false, 'retryPendingBurn 未删除投影缓存')
    assert.equal(existsSync(retryAtt), false, 'retryPendingBurn 漏删孤立附件！')
    const spoolAfter = await readFile(retrySpoolFile, 'utf8')
    assert.equal(spoolAfter.includes(retryId), false, 'retryPendingBurn 漏清 spool 记录！')
    assert.equal(spoolAfter.includes('other-session'), true, 'retryPendingBurn 误删其他会话 spool')
    assert.deepEqual(indexedDeleted, [retryId], 'retryPendingBurn 未调用 sessionQuery.deleteSession')
    await hostRetry.disposeAll()
  } finally {
    delete services.sessionQuery
    process.env.DSH_HOME = savedHome
    process.env.AGENTMEMORY_CAPTURE_SPOOL_DIR = savedSpoolDir
  }
})

await check('图二#2 多进程写入 sessions.json 加锁并先读盘合并，不互相覆盖', async () => {
  const mergeRoot = await mkdtemp(join(tmpdir(), 'incognito-merge-state-'))
  const savedHome = process.env.DSH_HOME
  process.env.DSH_HOME = mergeRoot
  const procASess = 'sess-from-proc-a'
  const procBSess = 'sess-from-proc-b'
  await mkdir(join(mergeRoot, 'dsh-incognito'), { recursive: true })
  // Simulate Process A already wrote procASess to sessions.json
  await writeFile(
    join(mergeRoot, 'dsh-incognito', 'sessions.json'),
    JSON.stringify({
      version: 1,
      sessions: {
        [procASess]: {
          injectMemory: false,
          writeMemory: false,
          burnAfterRead: false,
          since: Date.now() - 1000,
          ownerPid: process.pid,
          ownerBootId: 'other-proc-a',
          updatedAt: Date.now() - 1000,
        },
      },
      pendingBurns: {},
      pendingSpoolPurges: {},
    }),
    'utf8',
  )
  try {
    // Process B starts and enables procBSess without erasing procASess
    const hostB = makeContext(services)
    plugin.apply(hostB.ctx)
    await sleep(100)
    const cmdB = hostB.commands.get('incognito')
    await cmdB.handler({
      commandId: 'test',
      rawInput: 'on inject=off write=off burn=off',
      signal: new AbortController().signal,
      agent: { session: { id: procBSess, header: { cwd: mergeRoot } }, ctx: hostB.ctx },
    })
    const merged = JSON.parse(await readFile(join(mergeRoot, 'dsh-incognito', 'sessions.json'), 'utf8'))
    assert.ok(merged.sessions[procASess], '进程 B 写入覆盖丢掉了进程 A 的无痕会话！')
    assert.ok(merged.sessions[procBSess], '进程 B 自身无痕会话未写入')
    await hostB.disposeAll()
  } finally {
    globalThis.__DSH_INCOGNITO__.map.delete(procASess)
    globalThis.__DSH_INCOGNITO__.map.delete(procBSess)
    process.env.DSH_HOME = savedHome
  }
})

await check('图二 额外#1 子代理会话自动继承父会话无痕开关并拦截记忆工具', async () => {
  const parentId = 'sess-parent-incog'
  const childId = 'sess-child-subagent'
  await run('on inject=off write=off burn=off', parentId)
  await host.emit('session/created', { id: childId, header: { parentSessionId: parentId, createdAt: Date.now() } })
  const childEntry = registry(childId)
  assert.ok(childEntry, '子代理会话未继承父会话无痕状态')
  assert.equal(childEntry.injectMemory, false)
  assert.equal(childEntry.writeMemory, false)
  assert.equal(childEntry.inheritedFrom, parentId)
  const dSave = await host.emit('tools/pre-execute', { name: 'memory_save', agent: { session: { id: childId, header: { parentSessionId: parentId } } } }, next)
  const dRecall = await host.emit('tools/pre-execute', { name: 'memory_recall', agent: { session: { id: childId, header: { parentSessionId: parentId } } } }, next)
  assert.equal(dSave.kind, 'deny', '子代理会话未拦截 memory_save')
  assert.equal(dRecall.kind, 'deny', '子代理会话未拦截 memory_recall')
  await run('off burn=off', childId)
  await run('off burn=off', parentId)
})

await check('问题#6 sessions.json 损坏时备份原文件并在 status / status json / 命令回复中向用户显著告警', async () => {
  const corruptRoot = await mkdtemp(join(tmpdir(), 'incognito-corrupt-state-'))
  const savedHome = process.env.DSH_HOME
  process.env.DSH_HOME = corruptRoot
  await mkdir(join(corruptRoot, 'dsh-incognito'), { recursive: true })
  await writeFile(join(corruptRoot, 'dsh-incognito', 'sessions.json'), '{not-valid-json', 'utf8')
  const warnLogs = []
  try {
    const hostCorrupt = makeContext(services)
    hostCorrupt.ctx.logger.warn = msg => warnLogs.push(String(msg))
    plugin.apply(hostCorrupt.ctx)
    await sleep(120)
    const cmd = hostCorrupt.commands.get('incognito')
    const runCorrupt = (rawInput, id) =>
      cmd.handler({
        commandId: 'test',
        rawInput,
        signal: new AbortController().signal,
        agent: { session: { id, header: { cwd: corruptRoot } }, ctx: hostCorrupt.ctx },
      })

    const stateFiles = await readdir(join(corruptRoot, 'dsh-incognito'))
    assert.ok(stateFiles.some(name => name.startsWith('sessions.json.corrupt.')), '未备份损坏的 sessions.json')
    assert.ok(warnLogs.length > 0, '未通过 ctx.logger.warn 记录损坏告警')

    const statusText = await runCorrupt('status', 'sess-corrupt-check')
    assert.match(statusText.text, /警告：启动加载 sessions\.json 失败/u, 'status 文本未提示 sessions.json 损坏')

    const statusJson = await runCorrupt('status json', 'sess-corrupt-check')
    const parsed = JSON.parse(statusJson.text)
    assert.equal(parsed.warning?.code, 'sessions-corrupt', 'status json 缺少 warning.code')
    assert.match(parsed.warning?.message ?? '', /sessions\.json/u)

    const onRes = await runCorrupt('on inject=off write=off burn=off', 'sess-corrupt-check')
    assert.match(onRes.text, /警告：启动加载 sessions\.json 失败/u, '下次命令回复未提醒用户 sessions.json 损坏')
    await runCorrupt('off burn=off', 'sess-corrupt-check')
    await hostCorrupt.disposeAll()
  } finally {
    process.env.DSH_HOME = savedHome
  }
})

await check('收口#1 sessions.json.lock 被存活进程持有超时时失败即关闭，不强行覆盖磁盘文件', async () => {
  const lockRoot = await mkdtemp(join(tmpdir(), 'incognito-lock-failclosed-'))
  const savedHome = process.env.DSH_HOME
  process.env.DSH_HOME = lockRoot
  const stateDir = join(lockRoot, 'dsh-incognito')
  const stateFile = join(stateDir, 'sessions.json')
  const lockFile = `${stateFile}.lock`
  await mkdir(stateDir, { recursive: true })
  const originalContent = JSON.stringify({ version: 1, sessions: { 'sess-keep-intact': { injectMemory: false, writeMemory: false, burnAfterRead: false, since: Date.now() } }, pendingBurns: {} })
  await writeFile(stateFile, originalContent, 'utf8')
  const lockHolder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'ignore' })
  await writeFile(lockFile, `${lockHolder.pid}:holder-boot:${Date.now()}\n`, 'utf8')
  try {
    const hostLock = makeContext(services)
    plugin.apply(hostLock.ctx)
    await sleep(80)
    const cmdLock = hostLock.commands.get('incognito')
    const res = await cmdLock.handler({
      commandId: 'test',
      rawInput: 'on inject=off write=off burn=off',
      signal: new AbortController().signal,
      agent: { session: { id: 'sess-blocked-by-lock', header: { cwd: lockRoot } }, ctx: hostLock.ctx },
    })
    assert.match(res.text, /写入 sessions\.json 失败/u, `拿锁超时应明确提示写入失败：${res.text}`)
    const onDisk = await readFile(stateFile, 'utf8')
    assert.equal(onDisk, originalContent, '拿锁超时却强行覆盖了 sessions.json！')
    await hostLock.disposeAll()
  } finally {
    try {
      lockHolder.kill()
    } catch {}
    globalThis.__DSH_INCOGNITO__.map.delete('sess-keep-intact')
    globalThis.__DSH_INCOGNITO__.map.delete('sess-blocked-by-lock')
    process.env.DSH_HOME = savedHome
  }
})

await check('收口#2 incognito.config.json 损坏时在 status / status json / default 告警，重新保存后清除', async () => {
  const cfgRoot = await mkdtemp(join(tmpdir(), 'incognito-corrupt-cfg-'))
  const savedHome = process.env.DSH_HOME
  process.env.DSH_HOME = cfgRoot
  await writeFile(join(cfgRoot, 'incognito.config.json'), '{broken-config', 'utf8')
  try {
    const hostCfg = makeContext(services)
    plugin.apply(hostCfg.ctx)
    await sleep(80)
    const cmdCfg = hostCfg.commands.get('incognito')
    const runCfg = (rawInput, id = 'sess-cfg-warn') =>
      cmdCfg.handler({
        commandId: 'test',
        rawInput,
        signal: new AbortController().signal,
        agent: { session: { id, header: { cwd: cfgRoot } }, ctx: hostCfg.ctx },
      })

    const stText = await runCfg('status')
    assert.match(stText.text, /警告：配置文件 incognito\.config\.json 解析失败/u, 'status 未告警配置文件损坏')

    const stJson = JSON.parse((await runCfg('status json')).text)
    assert.equal(stJson.warning?.code, 'config-corrupt', 'status json 未返回 config-corrupt 告警')

    const defText = await runCfg('default')
    assert.match(defText.text, /警告：配置文件 incognito\.config\.json 解析失败/u, 'default 未告警配置文件损坏')

    await runCfg('default inject=off write=off burn=on auto=off')
    const stJsonAfter = JSON.parse((await runCfg('status json')).text)
    assert.equal(stJsonAfter.warning, null, '重新保存有效配置后未清除 config-corrupt 告警')
    await hostCfg.disposeAll()
  } finally {
    process.env.DSH_HOME = savedHome
  }
})

await check('收口#3 运行期跨进程实时感知：另一进程新写入的 burn=off 会话无需重启即可被拦截', async () => {
  const liveRoot = await mkdtemp(join(tmpdir(), 'incognito-live-sync-'))
  const savedHome = process.env.DSH_HOME
  process.env.DSH_HOME = liveRoot
  const otherProcId = 'sess-written-live-by-proc-a'
  try {
    const hostLive = makeContext(services)
    plugin.apply(hostLive.ctx)
    await sleep(80)
    assert.equal(registry(otherProcId), undefined)

    // Process A writes a new burn=off session to sessions.json while hostLive is already running
    await mkdir(join(liveRoot, 'dsh-incognito'), { recursive: true })
    await writeFile(
      join(liveRoot, 'dsh-incognito', 'sessions.json'),
      JSON.stringify({
        version: 1,
        sessions: {
          [otherProcId]: {
            injectMemory: false,
            writeMemory: false,
            burnAfterRead: false,
            since: Date.now(),
            ownerPid: process.pid,
            ownerBootId: 'live-proc-a',
            updatedAt: Date.now(),
          },
        },
        pendingBurns: {},
      }),
      'utf8',
    )

    const decision = await hostLive.emit('tools/pre-execute', { name: 'memory_save', agent: { session: { id: otherProcId } } }, next)
    assert.equal(decision.kind, 'deny', '运行期未实时同步另一进程写入的 burn=off 会话！')
    await hostLive.disposeAll()
  } finally {
    globalThis.__DSH_INCOGNITO__.map.delete(otherProcId)
    process.env.DSH_HOME = savedHome
  }
})

await check('新会话与静默 HTTP API：/dsh-incognito/api 支持无日志读写、burn 二次确认与 CSRF/跨源拦截', async () => {
  const routes = []
  const webServer = {
    host: '127.0.0.1',
    register(spec) {
      routes.push(spec)
      return () => {
        const idx = routes.indexOf(spec)
        if (idx >= 0) routes.splice(idx, 1)
      }
    },
  }
  const hostHttp = makeContext(services)
  hostHttp.ctx.inject = (deps, cb) => {
    if (Array.isArray(deps) && deps.includes('webServer')) {
      cb({ ...hostHttp.ctx, webServer })
    }
  }
  plugin.apply(hostHttp.ctx)
  await sleep(60)
  assert.equal(routes.length, 1, '未注册 /dsh-incognito/api 前缀路由')
  const route = routes[0]
  assert.equal(route.path, '/dsh-incognito/api')

  const invoke = async (method, url, { headers = {}, body } = {}) => {
    const chunks = body !== undefined ? [Buffer.from(JSON.stringify(body), 'utf8')] : []
    const req = {
      method,
      url,
      headers: { host: '127.0.0.1:43120', ...headers },
      async *[Symbol.asyncIterator]() {
        for (const c of chunks) yield c
      },
    }
    let statusCode = 0
    let raw = ''
    const res = {
      writeHead(code) { statusCode = code },
      end(chunk) { if (chunk) raw += String(chunk) },
    }
    await route.handler(req, res)
    return { statusCode, data: raw ? JSON.parse(raw) : null }
  }

  // Cross-origin & missing custom header rejected
  const badOrigin = await invoke('GET', '/dsh-incognito/api/status?sessionId=sess-http-1', {
    headers: { origin: 'https://evil.example' },
  })
  assert.equal(badOrigin.statusCode, 403, '未拦截跨源 Origin 请求')
  const noHeader = await invoke('POST', '/dsh-incognito/api/enable', {
    body: { sessionId: 'sess-http-1', injectMemory: false, writeMemory: false, burnAfterRead: true },
  })
  assert.equal(noHeader.statusCode, 400, 'POST 缺少 X-DSH-Incognito 请求头应被拒绝')

  // Status -> Enable -> Disable (burn confirm guard) -> Disable (burn=off)
  const st0 = await invoke('GET', '/dsh-incognito/api/status?sessionId=sess-http-1')
  assert.equal(st0.statusCode, 200)
  assert.equal(st0.data.active, false)

  const en = await invoke('POST', '/dsh-incognito/api/enable', {
    headers: { 'x-dsh-incognito': '1' },
    body: { sessionId: 'sess-http-1', injectMemory: false, writeMemory: false, burnAfterRead: true },
  })
  assert.equal(en.statusCode, 200)
  assert.equal(en.data.ok, true)
  assert.equal(en.data.status.active, true)
  assert.equal(registry('sess-http-1')?.writeMemory, false)

  const disBlocked = await invoke('POST', '/dsh-incognito/api/disable', {
    headers: { 'x-dsh-incognito': '1' },
    body: { sessionId: 'sess-http-1' },
  })
  assert.equal(disBlocked.statusCode, 400, 'burn=on 未传 confirm 时 HTTP disable 应拒绝直接删除')

  const disKeep = await invoke('POST', '/dsh-incognito/api/disable', {
    headers: { 'x-dsh-incognito': '1' },
    body: { sessionId: 'sess-http-1', burnAfterRead: false },
  })
  assert.equal(disKeep.statusCode, 200)
  assert.equal(registry('sess-http-1'), undefined)

  // Default autoEnable toggle via HTTP
  const defOn = await invoke('POST', '/dsh-incognito/api/default', {
    headers: { 'x-dsh-incognito': '1' },
    body: { autoEnableNewSessions: true },
  })
  assert.equal(defOn.statusCode, 200)
  assert.equal(defOn.data.autoEnable, true)
  await invoke('POST', '/dsh-incognito/api/default', {
    headers: { 'x-dsh-incognito': '1' },
    body: { injectMemory: false, writeMemory: false, burnAfterRead: true, autoEnableNewSessions: false },
  })

  await hostHttp.disposeAll()
  assert.equal(routes.length, 0, 'dispose 后未卸载 /dsh-incognito/api 路由')
})

await check('前端 client.js 同时注册活跃顶栏 utilities 与新会话空白页 hero.options 双插槽', async () => {
  const clientCode = await readFile(join(packageRoot, 'client.js'), 'utf8')
  assert.match(clientCode, /conversation\.session\.header\.utilities/u, 'client.js 缺少活跃会话顶栏插槽')
  assert.match(clientCode, /conversation\.hero\.options/u, 'client.js 缺少新会话空白页插槽')
  assert.match(clientCode, /\/dsh-incognito\/api\/status/u, 'client.js 未使用静默 HTTP 状态接口')
  assert.match(clientCode, /data-conversation-header-corner/u, 'client.js 缺少新会话右上角定位对齐逻辑')
})

await check('Phase A 通用隐藏（sessionQuery）：侧边栏 listState.list 可见活跃无痕会话，dsh-context/外部/搜索/投影/事件读取全屏蔽，卸载时完整还原', async () => {
  const CORDIS_ORIG = Symbol.for('cordis.original')
  const wrapProxy = target => new Proxy(target, {
    get(obj, prop, receiver) {
      if (prop === CORDIS_ORIG) return obj
      return Reflect.get(obj, prop, receiver)
    },
  })

  const normalId = 'sess-vis-normal'
  const incogId = 'sess-vis-incog'
  const burnedId = 'sess-vis-burned'
  const allRecords = [
    { header: { id: normalId }, live: true, persisted: true },
    { header: { id: incogId }, live: true, persisted: true },
    { header: { id: burnedId }, live: false, persisted: true },
  ]

  const replacedPersisted = []
  const replacedLive = []
  let currentInitiator = undefined

  const sqRaw = {
    _corpus: {
      async listSessions() {
        return allRecords.map(r => ({ ...r }))
      },
      async projectMany(sessionIds, project) {
        return [...new Set(sessionIds)].map(id => ({
          sessionId: id,
          status: 'fulfilled',
          value: project({ header: { id }, events: [] }),
        }))
      },
      async load(sessionId) {
        return { header: { id: sessionId }, inheritedEventCount: 0, events: [{ seq: 0, type: 'user/message' }] }
      },
    },
    _observations: {
      cache: new Map([[normalId, {}], [incogId, {}], [burnedId, {}]]),
      async read(sessionId) {
        return { sessionId, ok: true }
      },
      async inspect(sessionId, fn) {
        return fn({ id: sessionId })
      },
    },
    async listSessions(signal) {
      return this._corpus.listSessions(signal)
    },
    async readSession(sessionId) {
      return this._corpus.load(sessionId)
    },
    async listEvents(sessionId) {
      return (await this._corpus.load(sessionId)).events
    },
    async filterEvents(sessionId) {
      return (await this._corpus.load(sessionId)).events
    },
    async readSurface(sessionId) {
      return { session: (await this._corpus.load(sessionId)).header }
    },
    async traceEvent(req) {
      return { session: (await this._corpus.load(req.sessionId)).header }
    },
    async readEvent(req, signal) {
      return this._readEvent(req.sessionId, req.seq, 0, 0, signal)
    },
    async _readEvent(sessionId, seq) {
      const loaded = await this._corpus.load(sessionId)
      return { session: loaded.header, target: loaded.events[seq] ?? null }
    },
    async _observeStable() {
      return {
        persistenceBinding: {},
        persisted: new Map([[normalId, { header: { id: normalId } }], [incogId, { header: { id: incogId } }], [burnedId, { header: { id: burnedId } }]]),
        live: new Map([[normalId, { header: { id: normalId } }], [incogId, { header: { id: incogId } }], [burnedId, { header: { id: burnedId } }]]),
      }
    },
    _replacePersistedSession(entry) {
      replacedPersisted.push(entry.header.id)
    },
    _replaceLiveSession(entry) {
      replacedLive.push(entry.header.id)
    },
  }

  // Simulate dsh-context pre-binding sessionQuery.listSessions BEFORE dsh-incognito loads!
  const preBoundDshContextList = sqRaw.listSessions.bind(sqRaw)

  const scRaw = {
    listState: {
      async list(signal) {
        return sqRaw.listSessions(signal)
      },
      async search(signal) {
        return sqRaw.listSessions(signal)
      },
    },
  }

  const origListSessions = sqRaw._corpus.listSessions
  const origProjectMany = sqRaw._corpus.projectMany
  const origLoad = sqRaw._corpus.load
  const origObserveStable = sqRaw._observeStable
  const origScList = scRaw.listState.list

  const visServices = {
    ...services,
    sessionController: wrapProxy(scRaw),
    sessionQuery: wrapProxy(sqRaw),
    agents: wrapProxy({ currentInitiator: () => currentInitiator }),
  }
  const hostVis = makeContext(visServices)
  hostVis.ctx.inject = (deps, cb) => {
    const injected = { ...hostVis.ctx }
    for (const dep of deps) {
      if (visServices[dep] === undefined) return
      injected[dep] = visServices[dep]
    }
    cb(injected)
  }

  plugin.apply(hostVis.ctx)
  await sleep(50)

  globalThis.__DSH_INCOGNITO__.map.set(incogId, { injectMemory: false, writeMemory: false, burnAfterRead: true, since: Date.now() })
  globalThis.__DSH_INCOGNITO__.burned.add(burnedId)

  try {
    // 1) Core sidebar listState.list sees normal + active incognito, omits burned
    const sidebarRows = await scRaw.listState.list()
    assert.deepEqual(sidebarRows.map(r => r.header.id), [normalId, incogId], '侧边栏 listState.list 应保留活跃无痕会话并隐藏已焚毁会话')

    // 2) Sidebar search & pre-bound dsh-context listSessions omit BOTH active incognito and burned
    const searchRows = await scRaw.listState.search()
    assert.deepEqual(searchRows.map(r => r.header.id), [normalId], '侧边栏 search 不应返回活跃无痕或已焚毁会话')
    const externalRows = await preBoundDshContextList()
    assert.deepEqual(externalRows.map(r => r.header.id), [normalId], '预绑定 dsh-context listSessions 必须屏蔽活跃无痕与已焚毁会话')

    // 3) projectMany rejects incognito & burned with SESSION_QUERY_SESSION_NOT_FOUND
    const projected = await sqRaw._corpus.projectMany([normalId, incogId, burnedId], s => s.header.id)
    assert.equal(projected[0].status, 'fulfilled')
    assert.equal(projected[1].status, 'rejected')
    assert.equal(projected[1].reason.code, 'SESSION_QUERY_SESSION_NOT_FOUND')
    assert.equal(projected[2].status, 'rejected')
    assert.equal(projected[2].reason.code, 'SESSION_QUERY_SESSION_NOT_FOUND')

    // 4) _corpus.load / readSession / listEvents / filterEvents / readSurface / traceEvent reject incognito & burned
    for (const [label, fn] of [
      ['load', () => sqRaw._corpus.load(incogId)],
      ['readSession', () => sqRaw.readSession(incogId)],
      ['listEvents', () => sqRaw.listEvents(incogId)],
      ['filterEvents', () => sqRaw.filterEvents(incogId)],
      ['readSurface', () => sqRaw.readSurface(incogId)],
      ['traceEvent', () => sqRaw.traceEvent({ sessionId: incogId, seq: 0 })],
      ['burned load', () => sqRaw._corpus.load(burnedId)],
    ]) {
      await assert.rejects(fn, err => err?.code === 'SESSION_QUERY_SESSION_NOT_FOUND', `${label} 应以 SESSION_QUERY_SESSION_NOT_FOUND 拒绝`)
    }
    const normalLoaded = await sqRaw._corpus.load(normalId)
    assert.equal(normalLoaded.header.id, normalId)

    // 5) readEvent allows active incognito for UI/same-session, rejects cross-session agent, always rejects burned
    currentInitiator = undefined
    const uiDeliverable = await sqRaw.readEvent({ sessionId: incogId, seq: 0 })
    assert.equal(uiDeliverable.session.id, incogId, 'UI 交付卡片 readEvent 应对本无痕会话保持可用')
    currentInitiator = { id: incogId }
    const sameSessRead = await sqRaw.readEvent({ sessionId: incogId, seq: 0 })
    assert.equal(sameSessRead.session.id, incogId)
    currentInitiator = { id: normalId }
    await assert.rejects(() => sqRaw.readEvent({ sessionId: incogId, seq: 0 }), err => err?.code === 'SESSION_QUERY_SESSION_NOT_FOUND', '跨会话代理调用 readEvent 应被拒绝')
    currentInitiator = undefined
    await assert.rejects(() => sqRaw.readEvent({ sessionId: burnedId, seq: 0 }), err => err?.code === 'SESSION_QUERY_SESSION_NOT_FOUND', '已焚毁会话 readEvent 应被拒绝')

    // 6) _observations.read / inspect keep active incognito working, reject burned
    const obsIncog = await sqRaw._observations.read(incogId)
    assert.equal(obsIncog.sessionId, incogId)
    const inspIncog = await sqRaw._observations.inspect(incogId, s => s.id)
    assert.equal(inspIncog, incogId)
    await assert.rejects(() => sqRaw._observations.read(burnedId), err => err?.code === 'SESSION_QUERY_SESSION_NOT_FOUND')
    await assert.rejects(() => sqRaw._observations.inspect(burnedId, s => s.id), err => err?.code === 'SESSION_QUERY_SESSION_NOT_FOUND')

    // 7) _observeStable strips incognito & burned; _replacePersistedSession / _replaceLiveSession no-op
    const stable = await sqRaw._observeStable()
    assert.deepEqual([...stable.persisted.keys()], [normalId], '_observeStable.persisted 应剔除无痕与已焚毁会话')
    assert.deepEqual([...stable.live.keys()], [normalId], '_observeStable.live 应剔除无痕与已焚毁会话')
    sqRaw._replacePersistedSession({ header: { id: incogId } })
    sqRaw._replacePersistedSession({ header: { id: burnedId } })
    sqRaw._replacePersistedSession({ header: { id: normalId } })
    sqRaw._replaceLiveSession({ header: { id: incogId } })
    sqRaw._replaceLiveSession({ header: { id: burnedId } })
    sqRaw._replaceLiveSession({ header: { id: normalId } })
    assert.deepEqual(replacedPersisted, [normalId], '_replacePersistedSession 不应写入无痕或已焚毁会话')
    assert.deepEqual(replacedLive, [normalId], '_replaceLiveSession 不应写入无痕或已焚毁会话')

    // 8) Dispose restores every wrapper cleanly
    await hostVis.disposeAll()
    assert.equal(sqRaw._corpus.listSessions, origListSessions, 'dispose 后未还原 _corpus.listSessions')
    assert.equal(sqRaw._corpus.projectMany, origProjectMany, 'dispose 后未还原 _corpus.projectMany')
    assert.equal(sqRaw._corpus.load, origLoad, 'dispose 后未还原 _corpus.load')
    assert.equal(sqRaw._observeStable, origObserveStable, 'dispose 后未还原 _observeStable')
    assert.equal(scRaw.listState.list, origScList, 'dispose 后未还原 sc.listState.list')
  } finally {
    globalThis.__DSH_INCOGNITO__.map.delete(incogId)
    globalThis.__DSH_INCOGNITO__.burned.delete(burnedId)
  }
})

await check('Phase A 缓存与标题守卫：sessionProjectionCache 禁写与冷读屏蔽、enableSession 删旧缓存、sessionTitle 禁自动命名且保留手动 rename', async () => {
  const CORDIS_ORIG = Symbol.for('cordis.original')
  const wrapProxy = target => new Proxy(target, {
    get(obj, prop, receiver) {
      if (prop === CORDIS_ORIG) return obj
      return Reflect.get(obj, prop, receiver)
    },
  })

  const normalId = 'sess-cache-normal'
  const incogId = 'sess-cache-incog'
  const burnedId = 'sess-cache-burned'

  const writes = []
  const puts = []
  const cleaned = []
  const deletedDomainRows = []
  const titleEvents = []

  const spcRaw = {
    markClean(session) {
      cleaned.push(session?.id)
    },
    async write(session) {
      writes.push(session?.id)
    },
    async put(id) {
      puts.push(id)
    },
    cachedSnapshot(meta) {
      return { id: meta?.id, title: 'cached' }
    },
    cachedPredecessorTitle(meta) {
      return { id: meta?.id, title: 'pred' }
    },
  }
  const stRaw = {
    onUserMessage(session) {
      titleEvents.push(`user:${session?.id}`)
    },
    ensureFallback(session) {
      titleEvents.push(`fallback:${session?.id}`)
    },
    startPending(session) {
      titleEvents.push(`pending:${session?.id}`)
    },
    rename(session, nextTitle) {
      titleEvents.push(`rename:${session?.id}:${nextTitle}`)
      return nextTitle
    },
  }
  const scRaw = {
    listState: {
      async list() {
        return {
          incogSnap: spcRaw.cachedSnapshot({ id: incogId }),
          burnedSnap: spcRaw.cachedSnapshot({ id: burnedId }),
          incogPred: spcRaw.cachedPredecessorTitle({ id: incogId }),
        }
      },
    },
  }
  const storageDomain = {
    get(name) {
      if (name !== 'session_projcache') return undefined
      return {
        table(tableName) {
          if (tableName !== 'sessions') return undefined
          return {
            async delete(id) {
              deletedDomainRows.push(id)
            },
          }
        },
      }
    },
  }

  const origSpcWrite = spcRaw.write
  const origStOnUser = stRaw.onUserMessage

  const cacheServices = {
    ...services,
    sessionController: wrapProxy(scRaw),
    sessionProjectionCache: wrapProxy(spcRaw),
    sessionTitle: wrapProxy(stRaw),
    storageDomain: wrapProxy(storageDomain),
  }
  const hostCache = makeContext(cacheServices)
  hostCache.ctx.inject = (deps, cb) => {
    const injected = { ...hostCache.ctx }
    for (const dep of deps) {
      if (cacheServices[dep] === undefined) return
      injected[dep] = cacheServices[dep]
    }
    cb(injected)
  }

  plugin.apply(hostCache.ctx)
  await sleep(50)
  const cmdCache = hostCache.commands.get('incognito')

  globalThis.__DSH_INCOGNITO__.burned.add(burnedId)
  try {
    // Enabling incognito deletes pre-existing session_projcache row via storageDomain
    await cmdCache.handler({
      commandId: 'test',
      rawInput: 'on inject=off write=off burn=off',
      signal: new AbortController().signal,
      agent: { session: { id: incogId, header: { cwd: root } }, ctx: hostCache.ctx },
    })
    assert.equal(deletedDomainRows.includes(incogId), true, '开启无痕时未通过 storageDomain 删除预存 session_projcache 行')

    // Projection cache write & put blocked for incognito and burned, allowed for normal
    await spcRaw.write({ id: incogId })
    await spcRaw.write({ id: burnedId })
    await spcRaw.write({ id: normalId })
    await spcRaw.put(incogId, {}, {})
    await spcRaw.put(burnedId, {}, {})
    await spcRaw.put(normalId, {}, {})
    assert.deepEqual(writes, [normalId], 'sessionProjectionCache.write 不应写入无痕或已焚毁会话')
    assert.deepEqual(puts, [normalId], 'sessionProjectionCache.put 不应写入无痕或已焚毁会话')
    assert.deepEqual(cleaned, [incogId, burnedId], '跳过 write 时应对无痕/已焚毁会话调用 markClean')

    // Cold reads return undefined outside sidebar list; inside sidebar list active incognito allowed, burned still undefined
    assert.equal(spcRaw.cachedSnapshot({ id: incogId }), undefined, '外部 cachedSnapshot 不应返回活跃无痕会话')
    assert.equal(spcRaw.cachedPredecessorTitle({ id: incogId }), undefined, '外部 cachedPredecessorTitle 不应返回活跃无痕会话')
    assert.equal(spcRaw.cachedSnapshot({ id: burnedId }), undefined)
    assert.ok(spcRaw.cachedSnapshot({ id: normalId }))

    const inSidebar = await scRaw.listState.list()
    assert.ok(inSidebar.incogSnap, '侧边栏 list 内部 cachedSnapshot 应保留活跃无痕会话')
    assert.ok(inSidebar.incogPred, '侧边栏 list 内部 cachedPredecessorTitle 应保留活跃无痕会话')
    assert.equal(inSidebar.burnedSnap, undefined, '侧边栏 list 内部 cachedSnapshot 仍应屏蔽已焚毁会话')

    // sessionTitle suppresses auto-titling for incognito & burned while keeping manual rename() working
    stRaw.onUserMessage({ id: incogId })
    stRaw.ensureFallback({ id: incogId })
    stRaw.startPending({ id: incogId })
    stRaw.onUserMessage({ id: burnedId })
    stRaw.ensureFallback({ id: burnedId })
    stRaw.startPending({ id: burnedId })
    stRaw.onUserMessage({ id: normalId })
    stRaw.ensureFallback({ id: normalId })
    stRaw.startPending({ id: normalId })
    stRaw.rename({ id: incogId }, 'Manual Title')
    assert.deepEqual(titleEvents, [
      `user:${normalId}`,
      `fallback:${normalId}`,
      `pending:${normalId}`,
      `rename:${incogId}:Manual Title`,
    ], `sessionTitle 自动命名拦截异常：${JSON.stringify(titleEvents)}`)

    await cmdCache.handler({
      commandId: 'test',
      rawInput: 'off burn=off',
      signal: new AbortController().signal,
      agent: { session: { id: incogId, header: { cwd: root } }, ctx: hostCache.ctx },
    })
    await hostCache.disposeAll()
    assert.equal(spcRaw.write, origSpcWrite, 'dispose 后未还原 sessionProjectionCache.write')
    assert.equal(stRaw.onUserMessage, origStOnUser, 'dispose 后未还原 sessionTitle.onUserMessage')
  } finally {
    globalThis.__DSH_INCOGNITO__.map.delete(incogId)
    globalThis.__DSH_INCOGNITO__.burned.delete(burnedId)
  }
})

await check('Phase A 焚毁即时驱逐（8步完整链路 + 无死锁 + 启动孤儿缓存清扫）', async () => {
  const evictRoot = await mkdtemp(join(tmpdir(), 'incognito-evict-8step-'))
  const savedHome = process.env.DSH_HOME
  process.env.DSH_HOME = evictRoot
  const CORDIS_ORIG = Symbol.for('cordis.original')
  const CORDIS_EFF = Symbol.for('cordis.effect')
  const wrapProxy = target => new Proxy(target, {
    get(obj, prop, receiver) {
      if (prop === CORDIS_ORIG) return obj
      return Reflect.get(obj, prop, receiver)
    },
  })

  const burnId = 'sess-evict-instant-1'
  const keepId = 'sess-evict-keep-1'
  const archivedBurnId = 'sess-evict-via-archive'
  const orphanId = 'sess-evict-orphan-burned'

  const burnDir = join(evictRoot, 'sessions', PROJECT, burnId)
  const archDir = join(evictRoot, 'sessions', PROJECT, archivedBurnId)
  const burnCache = join(evictRoot, 'storages', 'session_projcache', 'sessions', `${burnId}.json`)
  const archCache = join(evictRoot, 'storages', 'session_projcache', 'sessions', `${archivedBurnId}.json`)
  const orphanCache = join(evictRoot, 'storages', 'session_projcache', 'sessions', `${orphanId}.json`)
  const overviewFile = join(evictRoot, 'storages', 'dsh-context', 'overview-cache.v1.json')

  await mkdir(burnDir, { recursive: true })
  await mkdir(archDir, { recursive: true })
  await mkdir(dirname(burnCache), { recursive: true })
  await mkdir(dirname(overviewFile), { recursive: true })
  await writeFile(join(burnDir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(`{"type":"session","id":"${burnId}"}\n`)))
  await writeFile(join(archDir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(`{"type":"session","id":"${archivedBurnId}"}\n`)))
  await writeFile(burnCache, '{"title":"secret"}')
  await writeFile(archCache, '{"title":"archived-secret"}')
  await writeFile(orphanCache, '{"title":"orphan-resurrected"}')
  await writeFile(
    overviewFile,
    JSON.stringify({
      format: 1,
      savedAt: Date.now(),
      sessions: [
        { session: { id: burnId, title: 'secret' }, identity: 'a' },
        { session: { id: keepId, title: 'keep' }, identity: 'b' },
      ],
    }),
    'utf8',
  )

  const trace = []
  const domainDeleted = []
  const sqliteDeleted = []
  const wsDetached = []
  const wsUnpinned = []
  const wsUnarchived = []

  // Serialized WorkspaceRegistry queue to prove workspace/session-archived -> burn NEVER deadlocks!
  let wsQueue = Promise.resolve()
  const enqueueWs = fn => {
    const nextOp = wsQueue.then(fn, fn)
    wsQueue = nextOp.catch(() => {})
    return nextOp
  }

  let evictHost
  const wsRaw = {
    headers: new Map([[burnId, {}], [archivedBurnId, {}]]),
    sessionPaths: new Map([[burnId, burnDir], [archivedBurnId, archDir]]),
    missingSessionPaths: new Map([[burnId, true]]),
    invalidSessionPaths: new Map([[burnId, true]]),
    list() {
      return [{
        async detachSession(id) {
          return enqueueWs(() => {
            trace.push(`ws-detach:${id}`)
            wsDetached.push(id)
          })
        },
      }]
    },
    async archiveSession(id) {
      return enqueueWs(async () => {
        trace.push(`ws-archive:${id}`)
        await evictHost.emit('workspace/session-archived', { sessionId: id })
      })
    },
    async unpinSession(id) {
      return enqueueWs(() => {
        trace.push(`ws-unpin:${id}`)
        wsUnpinned.push(id)
      })
    },
    async unarchiveSession(id) {
      return enqueueWs(() => {
        trace.push(`ws-unarchive:${id}`)
        wsUnarchived.push(id)
      })
    },
  }

  const lifecycleDispose = async () => {
    trace.push(`lifecycle-dispose:${burnId}`)
    agentsRaw.store.delete(burnId)
    sessionsRaw.store.delete(burnId)
    persistRaw.tracker.writers.delete(burnId)
  }
  lifecycleDispose[CORDIS_EFF] = { label: `agentLoop.lifecycle(${burnId})` }

  const scRaw = { ctx: { fiber: { _disposables: [lifecycleDispose] } } }
  const agentsRaw = {
    store: new Map([[burnId, { id: burnId }], [archivedBurnId, { id: archivedBurnId }]]),
    async detachEntered(agent) {
      trace.push(`agent-detach:${agent.id}`)
      agentsRaw.store.delete(agent.id)
    },
  }
  const sessionsRaw = {
    store: new Map([
      [burnId, { id: burnId, detach() { trace.push(`session-detach:${burnId}`); sessionsRaw.store.delete(burnId) } }],
      [archivedBurnId, { id: archivedBurnId, detach() { trace.push(`session-detach:${archivedBurnId}`); sessionsRaw.store.delete(archivedBurnId) } }],
    ]),
  }
  const persistRaw = {
    async stat(id) {
      if (id === burnId) return { location: { kind: 'jsonl', path: join(burnDir, 'session.v4.jsonl.zstd') } }
      if (id === archivedBurnId) return { location: { kind: 'jsonl', path: join(archDir, 'session.v4.jsonl.zstd') } }
      return undefined
    },
    tracker: {
      writers: new Map([
        [burnId, { async close() { trace.push(`writer-close:${burnId}`) } }],
        [archivedBurnId, { async close() { trace.push(`writer-close:${archivedBurnId}`) } }],
      ]),
    },
  }
  const storageDomainRaw = {
    get(name) {
      if (name !== 'session_projcache') return undefined
      return {
        table(tableName) {
          if (tableName !== 'sessions') return undefined
          return {
            async delete(id) {
              trace.push(`domain-delete:${id}`)
              domainDeleted.push(id)
              await rm(join(evictRoot, 'storages', 'session_projcache', 'sessions', `${id}.json`), { force: true })
            },
          }
        },
      }
    },
  }
  const sqRaw = {
    _db: {},
    _observations: { cache: new Map([[burnId, { warm: true }], [archivedBurnId, { warm: true }]]) },
    async _serialized(_signal, fn) {
      return fn()
    },
    _deleteSession(source, id) {
      trace.push(`sqlite-delete:${source}:${id}`)
      sqliteDeleted.push(`${source}:${id}`)
    },
  }

  const evictServices = {
    sessionController: wrapProxy(scRaw),
    agents: wrapProxy(agentsRaw),
    sessions: wrapProxy(sessionsRaw),
    sessionPersistence: wrapProxy(persistRaw),
    storageDomain: wrapProxy(storageDomainRaw),
    workspaceRegistry: wrapProxy(wsRaw),
    sessionQuery: wrapProxy(sqRaw),
  }

  // Pre-seed burn.log with an already-burned orphan id to verify startup sweep
  await mkdir(join(evictRoot, 'dsh-incognito'), { recursive: true })
  await writeFile(
    join(evictRoot, 'dsh-incognito', 'burn.log'),
    `${new Date().toISOString()} burn session=${orphanId} reason=exit ok=true partial=false removed=["session-dir"] residuals=[] problems=[]\n`,
    'utf8',
  )

  try {
    evictHost = makeContext(evictServices)
    evictHost.ctx.parallel = async (event, payload) => {
      trace.push(`parallel:${event}:${payload?.sessionId}`)
    }
    evictHost.ctx.commands.appendLifecycle = (session, type) => {
      if (!sessionsRaw.store.has(session?.id)) {
        throw new Error(`session "${session?.id}" is detached`)
      }
      return { type }
    }
    evictHost.ctx.inject = (deps, cb) => {
      const injected = { ...evictHost.ctx }
      for (const dep of deps) {
        if (evictServices[dep] === undefined) return
        injected[dep] = evictServices[dep]
      }
      cb(injected)
    }

    plugin.apply(evictHost.ctx)
    await sleep(120)

    // Startup sweep should have evicted the orphaned burned projcache via storageDomain
    assert.equal(existsSync(orphanCache), false, '启动清扫未清理已焚毁会话残留的孤儿 session_projcache')
    assert.equal(domainDeleted.includes(orphanId), true, '启动清扫未通过 storageDomain 删除孤儿缓存')

    const cmdEvict = evictHost.commands.get('incognito')
    const runEvict = (rawInput, id) =>
      cmdEvict.handler({
        commandId: 'test',
        rawInput,
        signal: new AbortController().signal,
        agent: { session: { id, header: { cwd: evictRoot } }, ctx: evictHost.ctx },
      })

    // Burn via /incognito off confirm
    await runEvict('on inject=off write=off burn=on', burnId)
    const burnRes = await runEvict('off confirm', burnId)
    assert.equal(burnRes.kind, 'success', burnRes.text)

    // Verify command/done lifecycle guard prevents detached-session throw
    const doneEvt = evictHost.ctx.commands.appendLifecycle({ id: burnId }, 'command/done', { kind: 'success' })
    assert.equal(doneEvt.type, 'command/done', '焚毁后 command/done 应安全跳过而不抛出 detached 异常')

    // Verify all 8 steps executed in order and cleaned every store
    assert.equal(existsSync(burnDir), false, '会话目录未删除')
    assert.equal(existsSync(burnCache), false, '投影缓存未删除')
    assert.equal(sqRaw._observations.cache.has(burnId), false, 'sessionQuery._observations.cache 未驱逐')
    assert.equal(sqliteDeleted.includes(`live:${burnId}`), true, 'SQLite live 表未驱逐')
    assert.equal(sqliteDeleted.includes(`persisted:${burnId}`), true, 'SQLite persisted 表未驱逐')
    assert.equal(wsDetached.includes(burnId), true, 'workspace.detachSession 未调用')
    assert.equal(wsUnpinned.includes(burnId), true, 'workspaceRegistry.unpinSession 未调用')
    assert.equal(wsUnarchived.includes(burnId), true, 'workspaceRegistry.unarchiveSession 未调用')
    assert.equal(wsRaw.headers.has(burnId), false, 'wsRaw.headers 未清除')
    assert.equal(wsRaw.sessionPaths.has(burnId), false, 'wsRaw.sessionPaths 未清除')
    assert.equal(wsRaw.missingSessionPaths.has(burnId), false, 'wsRaw.missingSessionPaths 未清除')
    assert.equal(wsRaw.invalidSessionPaths.has(burnId), false, 'wsRaw.invalidSessionPaths 未清除')

    // Verify step ordering: stop -> lifecycle teardown -> storageDomain -> ws detach/unpin/unarchive -> sqlite delete
    const idxStop = trace.indexOf(`parallel:workspace/session-stop:${burnId}`)
    const idxTeardown = trace.indexOf(`lifecycle-dispose:${burnId}`)
    const idxDomain = trace.lastIndexOf(`domain-delete:${burnId}`)
    const idxWsDetach = trace.indexOf(`ws-detach:${burnId}`)
    const idxSqlite = trace.lastIndexOf(`sqlite-delete:live:${burnId}`)
    assert.ok(idxStop >= 0 && idxTeardown > idxStop, `步骤顺序错误（stop -> teardown）：${JSON.stringify(trace)}`)
    assert.ok(idxDomain > idxTeardown, `步骤顺序错误（teardown -> domain）：${JSON.stringify(trace)}`)
    assert.ok(idxWsDetach > idxDomain, `步骤顺序错误（domain -> workspace）：${JSON.stringify(trace)}`)
    assert.ok(idxSqlite > idxWsDetach, `步骤顺序错误（workspace -> sqlite）：${JSON.stringify(trace)}`)

    // Verify overview-cache.v1.json evicted burnId while keeping keepId intact
    const overviewAfter = JSON.parse(await readFile(overviewFile, 'utf8'))
    assert.deepEqual(overviewAfter.sessions.map(s => s.session.id), [keepId], 'overview-cache.v1.json 驱逐异常')

    // Verify workspace/session-archived -> burn runs outside WorkspaceRegistry enqueueOperation without deadlocking
    await runEvict('on inject=off write=off burn=on', archivedBurnId)
    await wsRaw.archiveSession(archivedBurnId)
    await sleep(150)
    assert.equal(existsSync(archDir), false, '归档触发焚毁未能完成（可能发生队列死锁）')
    assert.equal(agentsRaw.store.has(archivedBurnId), false, '归档焚毁回退路径未 detach agent')
    assert.equal(sessionsRaw.store.has(archivedBurnId), false, '归档焚毁回退路径未 detach session')
    assert.equal(wsUnarchived.includes(archivedBurnId), true, '归档焚毁后未调用 unarchiveSession 移出归档列表')

    await evictHost.disposeAll()
  } finally {
    globalThis.__DSH_INCOGNITO__.map.delete(burnId)
    globalThis.__DSH_INCOGNITO__.map.delete(archivedBurnId)
    globalThis.__DSH_INCOGNITO__.burned.delete(burnId)
    globalThis.__DSH_INCOGNITO__.burned.delete(archivedBurnId)
    globalThis.__DSH_INCOGNITO__.burned.delete(orphanId)
    process.env.DSH_HOME = savedHome
  }
})

await check('P0-1 真实 DSH 子代理字段 header.parentSession / session.parentSession 继承无痕并支持父焚毁级联焚毁', async () => {
  const parentId = 'sess-p01-parent'
  const childHeaderId = 'sess-p01-child-header'
  const childTopId = 'sess-p01-child-top'
  const grandchildId = 'sess-p01-grandchild'
  const childNoBurnId = 'sess-p01-child-noburn'
  const unrelatedId = 'sess-p01-unrelated'

  await seedSession(parentId)
  await seedSession(childHeaderId)
  await seedSession(childTopId)
  await seedSession(grandchildId)
  await seedSession(childNoBurnId)
  await seedSession(unrelatedId)

  try {
    await run('on inject=off write=off burn=on', parentId)

    // 1) Real DSH subagent field: session.header.parentSession
    await host.emit('session/created', { id: childHeaderId, header: { parentSession: parentId, createdAt: Date.now() } })
    const childHeaderEntry = registry(childHeaderId)
    assert.ok(childHeaderEntry, 'header.parentSession 子会话未继承父会话无痕开关')
    assert.equal(childHeaderEntry.injectMemory, false)
    assert.equal(childHeaderEntry.writeMemory, false)
    assert.equal(childHeaderEntry.burnAfterRead, true)
    assert.equal(childHeaderEntry.inheritedFrom, parentId)

    // 2) Top-level session.parentSession
    await host.emit('session/created', { id: childTopId, parentSession: parentId, header: { createdAt: Date.now() } })
    const childTopEntry = registry(childTopId)
    assert.ok(childTopEntry, 'session.parentSession 子会话未继承父会话无痕开关')
    assert.equal(childTopEntry.inheritedFrom, parentId)
    assert.equal(childTopEntry.burnAfterRead, true)

    // 3) Grandchild inheriting from childHeaderId
    await host.emit('session/created', { id: grandchildId, header: { parentSession: childHeaderId, createdAt: Date.now() } })
    assert.equal(registry(grandchildId)?.inheritedFrom, childHeaderId, '孙会话未继承子会话无痕开关')

    // 4) Child that explicitly opted out of burn=on must survive cascade burn
    await host.emit('session/created', { id: childNoBurnId, header: { parentSession: parentId, createdAt: Date.now() } })
    globalThis.__DSH_INCOGNITO__.map.set(childNoBurnId, { ...registry(childNoBurnId), burnAfterRead: false })

    // 5) Tool guard blocks memory_recall & memory_save for both header.parentSession & session.parentSession
    for (const [label, sessObj] of [
      ['header.parentSession', { id: childHeaderId, header: { parentSession: parentId } }],
      ['session.parentSession', { id: childTopId, parentSession: parentId }],
      ['unregistered direct child', { id: 'sess-p01-unreg-child', header: { parentSession: parentId } }],
    ]) {
      const dRecall = await host.emit('tools/pre-execute', { name: 'memory_recall', agent: { session: sessObj } }, next)
      const dSave = await host.emit('tools/pre-execute', { name: 'memory_save', agent: { session: sessObj } }, next)
      assert.equal(dRecall.kind, 'deny', `${label} 未拦截 memory_recall`)
      assert.equal(dSave.kind, 'deny', `${label} 未拦截 memory_save`)
    }

    // 6) Cascade burn: burning parent deletes parent, burn=on children, and grandchild; keeps burn=off child & unrelated session
    const burnRes = await run('off confirm', parentId)
    assert.equal(burnRes.kind, 'success', burnRes.text)
    await waitFor(() => !existsSync(join(root, 'sessions', PROJECT, grandchildId)), 1500)

    assert.equal(existsSync(join(root, 'sessions', PROJECT, parentId)), false, '父会话目录未被删除')
    assert.equal(existsSync(join(root, 'sessions', PROJECT, childHeaderId)), false, 'header.parentSession 子会话未被级联焚毁')
    assert.equal(existsSync(join(root, 'sessions', PROJECT, childTopId)), false, 'session.parentSession 子会话未被级联焚毁')
    assert.equal(existsSync(join(root, 'sessions', PROJECT, grandchildId)), false, '孙会话未被级联焚毁')
    assert.equal(existsSync(join(root, 'sessions', PROJECT, childNoBurnId)), true, '显式 burn=off 的子会话不应被级联误删')
    assert.equal(existsSync(join(root, 'sessions', PROJECT, unrelatedId)), true, '无关会话被级联焚毁误删')
  } finally {
    for (const id of [parentId, childHeaderId, childTopId, grandchildId, childNoBurnId, unrelatedId]) {
      globalThis.__DSH_INCOGNITO__.map.delete(id)
      globalThis.__DSH_INCOGNITO__.burned.delete(id)
      logPaths.delete(id)
    }
  }
})

await check('P0-2 真实 DSH durable attachments v1（只读 0o400 objects/file-objects/files 目录）孤立删除、共享保留，以及 >20MB 大文本流式跨块扫描', async () => {
  const attRoot = await mkdtemp(join(tmpdir(), 'incognito-p02-durable-att-'))
  const savedHome = process.env.DSH_HOME
  process.env.DSH_HOME = attRoot

  const soloObjHash = '11'.repeat(32)
  const soloFileObjHash = '22'.repeat(32)
  const soloAliasHash = '33'.repeat(32)
  const sharedObjHash = '44'.repeat(32)
  const sharedBoundaryHash = '55'.repeat(32)
  const sharedTailHash = '66'.repeat(32)
  const soloLargeSiblingHash = '77'.repeat(32)

  const v1Base = join(attRoot, 'attachments', 'v1')
  const soloObjPath = join(v1Base, 'objects', '11', soloObjHash)
  const soloFileObjPath = join(v1Base, 'file-objects', '22', soloFileObjHash)
  const soloAliasDir = join(v1Base, 'files', '33', soloAliasHash)
  const soloAliasLeaf = join(soloAliasDir, 'secret-report.pdf')
  const sharedObjPath = join(v1Base, 'objects', '44', sharedObjHash)
  const sharedBoundaryDir = join(v1Base, 'files', '55', sharedBoundaryHash)
  const sharedBoundaryLeaf = join(sharedBoundaryDir, 'boundary.png')
  const sharedTailPath = join(v1Base, 'file-objects', '66', sharedTailHash)
  const soloLargePath = join(v1Base, 'objects', '77', soloLargeSiblingHash)

  const readOnlyFiles = [
    soloObjPath,
    soloFileObjPath,
    soloAliasLeaf,
    sharedObjPath,
    sharedBoundaryLeaf,
    sharedTailPath,
    soloLargePath,
  ]

  const burnId = 'sess-p02-burn'
  const keepId = 'sess-p02-keep-large'
  const burnDir = join(attRoot, 'sessions', PROJECT, burnId)
  const keepDir = join(attRoot, 'sessions', PROJECT, keepId)

  try {
    for (const file of readOnlyFiles) {
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, `payload:${file}`, 'utf8')
      await chmod(file, 0o400)
    }

    await mkdir(burnDir, { recursive: true })
    await mkdir(keepDir, { recursive: true })

    // Burned session references all solo + shared durable attachment hashes.
    const burnLogPath = join(burnDir, 'session.v4.jsonl.zstd')
    const burnLogText = [
      JSON.stringify({ type: 'session', id: burnId }),
      JSON.stringify({ att: [soloObjHash, soloFileObjHash, soloAliasHash, sharedObjHash, sharedBoundaryHash, sharedTailHash, soloLargeSiblingHash] }),
    ].join('\n') + '\n'
    await writeFile(burnLogPath, zstdCompressSync(Buffer.from(burnLogText)))
    logPaths.set(burnId, burnLogPath)

    // Sibling session is a >20MB plain-text .jsonl containing:
    // - sharedObjHash near start,
    // - sharedBoundaryHash straddling both 64KB and 1MB chunk boundaries (offset 1048576 - 32),
    // - sharedTailHash near the end past 21MB!
    const largeSize = 21 * 1024 * 1024 + 4096
    const largeBuf = Buffer.alloc(largeSize, 0x20)
    largeBuf.write(`{"type":"session","id":"${keepId}","ref":"${sharedObjHash}"}\n`, 0, 'utf8')
    largeBuf.write(sharedBoundaryHash, 1024 * 1024 - 32, 'utf8')
    largeBuf.write(sharedBoundaryHash, 64 * 1024 - 32, 'utf8')
    largeBuf.write(`\n{"tailRef":"${sharedTailHash}"}\n`, largeSize - 128, 'utf8')
    await writeFile(join(keepDir, 'session.v4.jsonl'), largeBuf)

    await run('on inject=off write=off burn=on', burnId)
    const res = await run('off confirm', burnId)
    assert.equal(res.kind, 'success', res.text)
    assert.equal(res.text.includes('file-too-large'), false, `>20MB 文本日志不应触发 file-too-large 跳过：${res.text}`)
    assert.equal(res.text.includes('残留'), false, `durable attachments 清理不应报告残留：${res.text}`)

    // All orphan read-only durable attachments (objects, file-objects, files/<hash> dir) must be deleted.
    assert.equal(existsSync(soloObjPath), false, '只读 0o400 objects/<h0..2>/<hash> 孤立附件未删除')
    assert.equal(existsSync(soloFileObjPath), false, '只读 0o400 file-objects/<h0..2>/<hash> 孤立附件未删除')
    assert.equal(existsSync(soloAliasLeaf), false, '只读 0o400 files/<h0..2>/<hash>/<filename> 未删除')
    assert.equal(existsSync(soloAliasDir), false, '孤立 files/<h0..2>/<hash> 目录本身未删除')
    assert.equal(existsSync(soloLargePath), false, '存在 >20MB 兄弟会话时，孤立附件未删除')

    // All shared durable attachments referenced in the >20MB sibling (start, chunk boundary, tail) must survive.
    assert.equal(existsSync(sharedObjPath), true, '共享 durable object 附件被误删')
    assert.equal(existsSync(sharedBoundaryLeaf), true, '跨 64KB/1MB 块边界的共享附件被误删')
    assert.equal(existsSync(sharedTailPath), true, '>20MB 文件末尾引用的共享附件被误删')
  } finally {
    for (const file of readOnlyFiles) {
      await chmod(file, 0o600).catch(() => {})
    }
    logPaths.delete(burnId)
    globalThis.__DSH_INCOGNITO__.map.delete(burnId)
    globalThis.__DSH_INCOGNITO__.burned.delete(burnId)
    process.env.DSH_HOME = savedHome
    await rm(attRoot, { recursive: true, force: true }).catch(() => {})
  }
})

await check('P0-3 HTTP API 强制 connection.admit 鉴权（401/403 owner 校验）、拦截 sec-fetch-site=same-site 与畸形 URL 返回 400', async () => {
  const routes = []
  const webServer = {
    host: '127.0.0.1',
    register(spec) {
      routes.push(spec)
      return () => {
        const idx = routes.indexOf(spec)
        if (idx >= 0) routes.splice(idx, 1)
      }
    },
  }
  let admitResult = { peer: { principal: { kind: 'owner' } } }
  const connServices = {
    ...services,
    connection: {
      admit() {
        return admitResult
      },
    },
  }
  const hostAuth = makeContext(connServices)
  hostAuth.ctx.inject = (deps, cb) => {
    if (Array.isArray(deps) && deps.includes('webServer')) {
      cb({ ...hostAuth.ctx, webServer })
    }
  }
  plugin.apply(hostAuth.ctx)
  await sleep(60)
  assert.equal(routes.length, 1, '未注册 HTTP API 路由')
  const route = routes[0]

  const invoke = async (method, url, { headers = {}, body } = {}) => {
    const chunks = body !== undefined ? [Buffer.from(JSON.stringify(body), 'utf8')] : []
    const req = {
      method,
      url,
      headers: { host: '127.0.0.1:43120', ...headers },
      async *[Symbol.asyncIterator]() {
        for (const c of chunks) yield c
      },
    }
    let statusCode = 0
    let raw = ''
    const res = {
      writeHead(code) { statusCode = code },
      end(chunk) { if (chunk) raw += String(chunk) },
    }
    await route.handler(req, res)
    return { statusCode, data: raw ? JSON.parse(raw) : null }
  }

  const sessId = 'sess-p03-auth'
  try {
    // 1) Unauthenticated (admit -> { rejection: 401 }) rejected for GET status and POST enable/disable/default
    admitResult = { rejection: 401 }
    assert.equal((await invoke('GET', `/dsh-incognito/api/status?sessionId=${sessId}`)).statusCode, 401, '未认证 GET status 应返回 401')
    assert.equal((await invoke('POST', '/dsh-incognito/api/enable', { headers: { 'x-dsh-incognito': '1' }, body: { sessionId: sessId } })).statusCode, 401, '未认证 POST enable 应返回 401')
    assert.equal((await invoke('POST', '/dsh-incognito/api/disable', { headers: { 'x-dsh-incognito': '1' }, body: { sessionId: sessId } })).statusCode, 401, '未认证 POST disable 应返回 401')
    assert.equal((await invoke('POST', '/dsh-incognito/api/default', { headers: { 'x-dsh-incognito': '1' }, body: { autoEnableNewSessions: true } })).statusCode, 401, '未认证 POST default 应返回 401')

    // 2) Non-owner peer (viewer) -> HTTP 403 rejected
    admitResult = { peer: { principal: { kind: 'viewer' } } }
    assert.equal((await invoke('GET', `/dsh-incognito/api/status?sessionId=${sessId}`)).statusCode, 403, '非 owner GET status 应返回 403')
    assert.equal((await invoke('POST', '/dsh-incognito/api/enable', { headers: { 'x-dsh-incognito': '1' }, body: { sessionId: sessId } })).statusCode, 403, '非 owner POST enable 应返回 403')
    assert.equal((await invoke('POST', '/dsh-incognito/api/disable', { headers: { 'x-dsh-incognito': '1' }, body: { sessionId: sessId } })).statusCode, 403, '非 owner POST disable 应返回 403')
    assert.equal((await invoke('POST', '/dsh-incognito/api/default', { headers: { 'x-dsh-incognito': '1' }, body: { autoEnableNewSessions: true } })).statusCode, 403, '非 owner POST default 应返回 403')

    // 3) Owner peer -> HTTP 200 allowed
    admitResult = { peer: { principal: { kind: 'owner' } } }
    const okGet = await invoke('GET', `/dsh-incognito/api/status?sessionId=${sessId}`)
    assert.equal(okGet.statusCode, 200, 'owner GET status 应返回 200')
    const okEn = await invoke('POST', '/dsh-incognito/api/enable', {
      headers: { 'x-dsh-incognito': '1' },
      body: { sessionId: sessId, injectMemory: false, writeMemory: false, burnAfterRead: false },
    })
    assert.equal(okEn.statusCode, 200, 'owner POST enable 应返回 200')
    const okDis = await invoke('POST', '/dsh-incognito/api/disable', {
      headers: { 'x-dsh-incognito': '1' },
      body: { sessionId: sessId, burnAfterRead: false },
    })
    assert.equal(okDis.statusCode, 200, 'owner POST disable 应返回 200')

    // 4) sec-fetch-site: same-site blocked with 403 even for owner
    const sameSite = await invoke('GET', `/dsh-incognito/api/status?sessionId=${sessId}`, {
      headers: { 'sec-fetch-site': 'same-site' },
    })
    assert.equal(sameSite.statusCode, 403, 'sec-fetch-site: same-site 必须返回 403')

    // 5) Malformed request.url -> HTTP 400 (must not throw)
    const badUrl = await invoke('GET', 'http://[::1')
    assert.equal(badUrl.statusCode, 400, '畸形 request.url 必须安全返回 400')

    // 6) 新版 DSH WebServer 传入第 3 参数 peer 时，直接消费 peer 而不重复调用 conn.admit()
    assert.equal(route.auth, 'required', 'HTTP API 路由必须显式声明 auth: required')
    connServices.connection.admit = () => {
      throw new TypeError("Cannot read properties of undefined (reading 'authenticate')")
    }
    const invokeWithPeer = async (method, url, peer, { headers = {}, body } = {}) => {
      const chunks = body !== undefined ? [Buffer.from(JSON.stringify(body), 'utf8')] : []
      const req = {
        method,
        url,
        headers: { host: '127.0.0.1:43120', ...headers },
        async *[Symbol.asyncIterator]() {
          for (const c of chunks) yield c
        },
      }
      let statusCode = 0
      let raw = ''
      const res = {
        writeHead(code) { statusCode = code },
        end(chunk) { if (chunk) raw += String(chunk) },
      }
      await route.handler(req, res, peer)
      return { statusCode, data: raw ? JSON.parse(raw) : null }
    }
    const peerOwnerRes = await invokeWithPeer('GET', `/dsh-incognito/api/status?sessionId=${sessId}`, { principal: { kind: 'owner' } })
    assert.equal(peerOwnerRes.statusCode, 200, 'WebServer 传入 owner peer 时应返回 200 且不重复调用 conn.admit()')
    const peerViewerRes = await invokeWithPeer('GET', `/dsh-incognito/api/status?sessionId=${sessId}`, { principal: { kind: 'viewer' } })
    assert.equal(peerViewerRes.statusCode, 403, 'WebServer 传入非 owner peer 时应返回 403')
    assert.equal(peerViewerRes.data?.error, 'owner permission required', '非 owner peer 应返回 owner permission required')
    const peerNullRes = await invokeWithPeer('GET', `/dsh-incognito/api/status?sessionId=${sessId}`, null)
    assert.equal(peerNullRes.statusCode, 403, 'WebServer 传入 null peer 时应返回 403')
  } finally {
    globalThis.__DSH_INCOGNITO__.map.delete(sessId)
    await hostAuth.disposeAll()
  }
})

await check('P1-1 /incognito burn now 对已开启 burn=off 的会话生效；非法参数与非法会话 ID 被拒绝', async () => {
  const burnOffId = 'sess-p11-burn-off-now'
  await seedSession(burnOffId)
  try {
    // 1) Already incognito with burn=off -> /incognito burn now MUST delete the session directory
    await run('on inject=off write=off burn=off', burnOffId)
    assert.equal(registry(burnOffId)?.burnAfterRead, false)
    const burnNowRes = await run('burn now', burnOffId)
    assert.equal(burnNowRes.kind, 'success', `burn=off 会话执行 /incognito burn now 失败：${burnNowRes.text}`)
    assert.equal(existsSync(join(root, 'sessions', PROJECT, burnOffId)), false, 'burn=off 会话执行 burn now 后目录仍在')
    assert.equal(registry(burnOffId), undefined, 'burn now 完成后登记项未清除')

    // 2) Unrecognized argument rejected without silently marking burn on exit
    const invalidArgId = 'sess-p11-invalid-arg'
    const badArgRes = await run('burn invalid-arg', invalidArgId)
    assert.equal(badArgRes.kind, 'error', `未拒绝非法参数 /incognito burn invalid-arg：${badArgRes.text}`)
    assert.equal(registry(invalidArgId), undefined, '参数错误却静默登记了结束时焚毁')

    // 3) Invalid session IDs rejected by /incognito burn and /incognito burn now
    for (const evilId of ['../escape', 'CON']) {
      const r1 = await run('burn', evilId)
      const r2 = await run('burn now', evilId)
      assert.equal(r1.kind, 'error', `/incognito burn 未拒绝非法会话 ID: ${evilId}`)
      assert.equal(r2.kind, 'error', `/incognito burn now 未拒绝非法会话 ID: ${evilId}`)
      assert.equal(registry(evilId), undefined, `非法会话 ID ${evilId} 被写入登记表`)
    }
  } finally {
    logPaths.delete(burnOffId)
    globalThis.__DSH_INCOGNITO__.map.delete(burnOffId)
    globalThis.__DSH_INCOGNITO__.burned.delete(burnOffId)
  }
})

await check('P1-2 空白/未落盘会话 burn=on：off confirm 与 workspace/session-archived 均无报错清理状态与缓存', async () => {
  const blankRoot = await mkdtemp(join(tmpdir(), 'incognito-p12-blank-'))
  const savedHome = process.env.DSH_HOME
  process.env.DSH_HOME = blankRoot

  const blankOffId = 'sess-p12-blank-off'
  const blankArchId = 'sess-p12-blank-arch'
  const domainDeleted = []
  const wsDetached = []
  const queryDeleted = []

  const blankServices = {
    sessionPersistence: {
      async stat() {
        return undefined
      },
    },
    storageDomain: {
      get(name) {
        if (name !== 'session_projcache') return undefined
        return {
          table(t) {
            if (t !== 'sessions') return undefined
            return { async delete(id) { domainDeleted.push(id) } }
          },
        }
      },
    },
    workspaceRegistry: {
      list() {
        return [{ async detachSession(id) { wsDetached.push(id) } }]
      },
      async archiveSession(sessionId) {
        await hostBlank.emit('workspace/session-archived', { sessionId })
      },
      async unpinSession() {},
      async unarchiveSession() {},
    },
    sessionQuery: {
      async deleteSession(id) {
        queryDeleted.push(id)
      },
    },
  }

  const hostBlank = makeContext(blankServices)
  plugin.apply(hostBlank.ctx)
  await sleep(60)
  const cmdBlank = hostBlank.commands.get('incognito')
  const runBlank = (rawInput, id) =>
    cmdBlank.handler({
      commandId: 'test',
      rawInput,
      signal: new AbortController().signal,
      agent: { session: { id, header: { cwd: blankRoot } }, ctx: hostBlank.ctx },
    })

  try {
    // Seed a projcache file & overview-cache entry for both blank sessions (still no session dir on disk!)
    const overviewFile = join(blankRoot, 'storages', 'dsh-context', 'overview-cache.v1.json')
    await mkdir(dirname(overviewFile), { recursive: true })
    await writeFile(
      overviewFile,
      JSON.stringify({
        format: 1,
        savedAt: Date.now(),
        sessions: [
          { session: { id: blankOffId } },
          { session: { id: blankArchId } },
          { session: { id: 'sess-p12-keep' } },
        ],
      }),
      'utf8',
    )
    for (const id of [blankOffId, blankArchId]) {
      const cPath = join(blankRoot, 'storages', 'session_projcache', 'sessions', `${id}.json`)
      await mkdir(dirname(cPath), { recursive: true })
      await writeFile(cPath, '{}', 'utf8')
    }

    // 1) /incognito off confirm on blank unpersisted session
    await runBlank('on inject=off write=off burn=on', blankOffId)
    const offRes = await runBlank('off confirm', blankOffId)
    assert.equal(offRes.kind, 'success', `空白会话 off confirm 失败：${offRes.text}`)
    assert.equal(offRes.text.includes('无法解析'), false, `空白会话不应报无法解析日志路径：${offRes.text}`)
    assert.equal(registry(blankOffId), undefined, '空白会话 off confirm 后仍残留在 registry().map')
    assert.equal(existsSync(join(blankRoot, 'storages', 'session_projcache', 'sessions', `${blankOffId}.json`)), false)
    assert.equal(domainDeleted.includes(blankOffId), true, '空白会话未驱逐 storageDomain')
    assert.equal(wsDetached.includes(blankOffId), true, '空白会话未从 workspaceRegistry 移除')
    assert.equal(queryDeleted.includes(blankOffId), true, '空白会话未从 sessionQuery 驱逐')

    // 2) workspace/session-archived on blank unpersisted session
    await runBlank('on inject=off write=off burn=on', blankArchId)
    await hostBlank.emit('workspace/session-archived', { sessionId: blankArchId })
    const cleaned = await waitFor(() => registry(blankArchId) === undefined && queryDeleted.includes(blankArchId), 1500)
    assert.equal(cleaned, true, '空白会话归档焚毁未在超时内完成清理')
    assert.equal(existsSync(join(blankRoot, 'storages', 'session_projcache', 'sessions', `${blankArchId}.json`)), false)
    assert.equal(wsDetached.includes(blankArchId), true, '空白会话归档未从 workspaceRegistry 移除')

    // Verify sessions.json has neither blank session and burn.log has no log-path-unresolved
    const persisted = JSON.parse(await readFile(join(blankRoot, 'dsh-incognito', 'sessions.json'), 'utf8'))
    assert.equal(persisted.sessions[blankOffId], undefined, 'sessions.json 仍残留 blankOffId')
    assert.equal(persisted.sessions[blankArchId], undefined, 'sessions.json 仍残留 blankArchId')
    const overviewAfter = JSON.parse(await readFile(overviewFile, 'utf8'))
    assert.deepEqual(overviewAfter.sessions.map(s => s.session.id), ['sess-p12-keep'], 'overview-cache 未清理空白会话')
    const auditLog = await readText(join(blankRoot, 'dsh-incognito', 'burn.log'))
    assert.equal(auditLog.includes('log-path-unresolved'), false, `空白会话焚毁不应写入 log-path-unresolved：\n${auditLog}`)

    await hostBlank.disposeAll()
  } finally {
    globalThis.__DSH_INCOGNITO__.map.delete(blankOffId)
    globalThis.__DSH_INCOGNITO__.map.delete(blankArchId)
    globalThis.__DSH_INCOGNITO__.burned.delete(blankOffId)
    globalThis.__DSH_INCOGNITO__.burned.delete(blankArchId)
    process.env.DSH_HOME = savedHome
    await rm(blankRoot, { recursive: true, force: true }).catch(() => {})
  }
})

await check('P1-3 官方 sessionLogDeepSeek.registerExclusion 排除活跃无痕与已焚毁会话，放行正常会话且卸载时清理', async () => {
  const exclusions = new Set()
  let disposeCount = 0
  const dsServices = {
    ...services,
    sessionLogDeepSeek: {
      registerExclusion(fn) {
        exclusions.add(fn)
        return () => {
          disposeCount += 1
          exclusions.delete(fn)
        }
      },
    },
  }
  const hostDs = makeContext(dsServices)
  hostDs.ctx.inject = (deps, cb) => {
    const injected = { ...hostDs.ctx }
    for (const dep of deps) {
      if (dsServices[dep] === undefined) return
      injected[dep] = dsServices[dep]
    }
    cb(injected)
  }

  const incogId = 'sess-p13-incog'
  const burnedId = 'sess-p13-burned'
  const normalId = 'sess-p13-normal'

  try {
    plugin.apply(hostDs.ctx)
    await sleep(50)
    assert.equal(exclusions.size, 1, '未向 sessionLogDeepSeek 注册排除回调')
    const [fn] = [...exclusions]

    globalThis.__DSH_INCOGNITO__.map.set(incogId, { injectMemory: false, writeMemory: false, burnAfterRead: true, since: Date.now() })
    globalThis.__DSH_INCOGNITO__.burned.add(burnedId)

    assert.equal(fn({ sessionId: incogId }), true, '活跃无痕会话应被 sessionLogDeepSeek 排除')
    assert.equal(fn({ sessionId: burnedId }), true, '已焚毁会话应被 sessionLogDeepSeek 排除')
    assert.equal(fn({ sessionId: normalId }), false, '正常会话不应被 sessionLogDeepSeek 排除')

    await hostDs.disposeAll()
    assert.equal(disposeCount, 1, '插件卸载时未调用 sessionLogDeepSeek.registerExclusion 返回的 disposer')
    assert.equal(exclusions.size, 0, '插件卸载后排除回调仍残留在 sessionLogDeepSeek')
  } finally {
    globalThis.__DSH_INCOGNITO__.map.delete(incogId)
    globalThis.__DSH_INCOGNITO__.burned.delete(burnedId)
  }
})

await check('P1-4 工具守卫覆盖 run_code / terminal_open / terminal_send、0.0.0.0:3111 与自定义 AGENTMEMORY_URL，且不误杀无害 cwd', async () => {
  const guardId = 'sess-p14-tool-guard'
  const prevUrl = process.env.AGENTMEMORY_URL
  process.env.AGENTMEMORY_URL = 'http://127.0.0.1:4111'
  try {
    await run('on inject=off write=off burn=off', guardId)
    const callTool = (name, input) => host.emit('tools/pre-execute', { name, input, agent: { session: { id: guardId } } }, next)

    // Denied: run_code / terminal_open / terminal_send targeting 127.0.0.1:3111, 0.0.0.0:3111, custom 4111, or agentmemory CLI
    for (const [label, tool, input] of [
      ['run_code 127.0.0.1:3111', 'run_code', { code: 'fetch("http://127.0.0.1:3111/observe")' }],
      ['run_code 0.0.0.0:3111', 'run_code', { code: 'import urllib.request; urllib.request.urlopen("http://0.0.0.0:3111/context")' }],
      ['run_code custom AGENTMEMORY_URL 4111', 'run_code', { code: 'fetch("http://127.0.0.1:4111/observe")' }],
      ['terminal_open agentmemory CLI', 'terminal_open', { command: 'agentmemory recall "secret"' }],
      ['terminal_send 0.0.0.0:3111', 'terminal_send', { input: 'curl http://0.0.0.0:3111/session/start\n' }],
      ['terminal_send custom 4111', 'terminal_send', { data: 'curl http://localhost:4111/observe\n' }],
      ['terminal_send agentmemory CLI', 'terminal_send', { input: 'agentmemory status\n' }],
    ]) {
      const dec = await callTool(tool, input)
      assert.equal(dec.kind, 'deny', `未拦截 ${label}`)
    }

    // Allowed: benign run_code / terminal_open / terminal_send AND structured input with harmless cwd containing "agentmemory"
    for (const [label, tool, input] of [
      ['benign run_code', 'run_code', { code: 'console.log(1 + 1)' }],
      ['benign terminal_open', 'terminal_open', { command: 'npm test' }],
      ['benign terminal_send', 'terminal_send', { input: 'echo hello\n' }],
      ['bash harmless cwd containing agentmemory', 'bash', { command: 'git status', cwd: '/repo/agentmemory' }],
      ['run_code harmless cwd containing agentmemory', 'run_code', { code: 'print("ok")', cwd: 'C:\\workspace\\agentmemory' }],
      ['terminal_send harmless workdir containing agentmemory', 'terminal_send', { input: 'ls -la\n', workdir: '/repo/agentmemory' }],
    ]) {
      const dec = await callTool(tool, input)
      assert.equal(dec.kind, 'enter', `误拦了正常调用 ${label}（原因：${dec.reason}）`)
    }

    await run('off burn=off', guardId)
  } finally {
    if (prevUrl === undefined) delete process.env.AGENTMEMORY_URL
    else process.env.AGENTMEMORY_URL = prevUrl
    globalThis.__DSH_INCOGNITO__.map.delete(guardId)
  }
})

await check('P1-5 宿主 purgeSessionSpool：.sent-*/.draining-* 映射基础锁与 .drain.lock、真实获取与释放 <base>.lock', async () => {
  const spoolTestRoot = await mkdtemp(join(tmpdir(), 'incognito-p15-spool-'))
  const savedHome = process.env.DSH_HOME
  const savedSpoolDir = process.env.AGENTMEMORY_CAPTURE_SPOOL_DIR
  const savedHook = globalThis.__DSH_INCOGNITO_HOOK__
  process.env.DSH_HOME = spoolTestRoot
  const spoolDirPath = join(spoolTestRoot, 'spool')
  process.env.AGENTMEMORY_CAPTURE_SPOOL_DIR = spoolDirPath
  if (savedHook && typeof savedHook === 'object') {
    globalThis.__DSH_INCOGNITO_HOOK__ = { ...savedHook, spoolDir: () => spoolDirPath }
  }
  await mkdir(spoolDirPath, { recursive: true })

  const hostSpool = makeContext(services)
  plugin.apply(hostSpool.ctx)
  await sleep(60)
  const cmdSpool = hostSpool.commands.get('incognito')
  const runSpool = (rawInput, id) =>
    cmdSpool.handler({
      commandId: 'test',
      rawInput,
      signal: new AbortController().signal,
      agent: { session: { id, header: { cwd: spoolTestRoot } }, ctx: hostSpool.ctx },
    })

  const sentId = 'sess-p15-sent-draining'
  const briefLockId = 'sess-p15-brief-lock'
  const heldLockId = 'sess-p15-held-lock'
  const baseLock = join(spoolDirPath, 'local-3111.lock')
  const drainLock = join(spoolDirPath, 'local-3111.drain.lock')
  const mainFile = join(spoolDirPath, 'local-3111.jsonl')
  const sentFile = join(spoolDirPath, 'local-3111.sent-bootabcd1234-1799999999000.jsonl')
  const drainingFile = join(spoolDirPath, 'local-3111.draining-4242-1799999999000.jsonl')

  try {
    // Case 1: local-3111.drain.lock held -> .draining-* skipped with retry, while unlocked .sent-* purges target and preserves other!
    await writeFile(
      sentFile,
      [
        JSON.stringify({ eventId: 's1', body: { sessionId: sentId, text: 'secret-sent' } }),
        JSON.stringify({ eventId: 's2', body: { sessionId: 'other-sent-keep', text: 'keep' } }),
      ].join('\n') + '\n',
      'utf8',
    )
    await writeFile(
      drainingFile,
      [
        JSON.stringify({ eventId: 'd1', body: { sessionId: sentId, text: 'secret-draining' } }),
        JSON.stringify({ eventId: 'd2', body: { sessionId: 'other-drain-keep', text: 'keep' } }),
      ].join('\n') + '\n',
      'utf8',
    )
    await writeFile(drainLock, `${process.pid}\n`, 'utf8')

    const rDrain = await runSpool('on inject=off write=off burn=off', sentId)
    assert.equal(rDrain.kind, 'success', rDrain.text)
    assert.match(rDrain.text, /被锁定.*重试/u, `存在 local-3111.drain.lock 时未报告 spool 锁定重试：${rDrain.text}`)
    assert.equal((await readFile(drainingFile, 'utf8')).includes(sentId), true, 'drain.lock 持有期间不应修改 .draining-* 文件')

    // Release drain.lock -> scheduled retry cleans up BOTH .draining-* and .sent-* while preserving other sessions!
    await rm(drainLock, { force: true })
    const drainedClean = await waitFor(async () => {
      const sText = await readFile(sentFile, 'utf8')
      const dText = await readFile(drainingFile, 'utf8')
      return !sText.includes(sentId) && !dText.includes(sentId)
    }, 3000, 50)
    assert.equal(drainedClean, true, '释放 local-3111.drain.lock 后后台重试未清理 .sent-* / .draining-* 中的目标会话')
    assert.equal((await readFile(sentFile, 'utf8')).includes('other-sent-keep'), true, '清理 .sent-* 误删了其他会话记录')
    assert.equal((await readFile(drainingFile, 'utf8')).includes('other-drain-keep'), true, '清理 .draining-* 误删了其他会话记录')
    await runSpool('off burn=off', sentId)

    // Case 2: Unlocked .sent-* purges immediately on enable(write=off)
    await writeFile(
      sentFile,
      [
        JSON.stringify({ eventId: 's3', body: { sessionId: sentId, text: 'secret-sent-2' } }),
        JSON.stringify({ eventId: 's4', body: { sessionId: 'other-sent-keep-2', text: 'keep' } }),
      ].join('\n') + '\n',
      'utf8',
    )
    const rSentNow = await runSpool('on inject=off write=off burn=off', sentId)
    assert.equal(rSentNow.kind, 'success', rSentNow.text)
    assert.equal(rSentNow.text.includes('被锁定'), false, `无锁时 .sent-* 应立即清理：${rSentNow.text}`)
    const sentAfterNow = await readFile(sentFile, 'utf8')
    assert.equal(sentAfterNow.includes(sentId), false, '无锁时 .sent-* 未立即清除目标会话')
    assert.equal(sentAfterNow.includes('other-sent-keep-2'), true, '无锁清理 .sent-* 误删其他会话')
    await runSpool('off burn=off', sentId)

    // Case 3: Real lock acquisition when local-3111.lock is held briefly (~80ms) and released -> succeeds inline & releases lock
    await writeFile(
      mainFile,
      [
        JSON.stringify({ eventId: 'm1', body: { sessionId: briefLockId } }),
        JSON.stringify({ eventId: 'm2', body: { sessionId: 'other-main-keep' } }),
      ].join('\n') + '\n',
      'utf8',
    )
    await writeFile(baseLock, `${process.pid}\n`, 'utf8')
    const unlockTimer = setTimeout(() => { rm(baseLock, { force: true }).catch(() => {}) }, 80)
    try {
      const rBrief = await runSpool('on inject=off write=off burn=off', briefLockId)
      assert.equal(rBrief.kind, 'success', rBrief.text)
      assert.equal(rBrief.text.includes('被锁定'), false, `短暂持锁 80ms 释放后应直接拿锁清理成功：${rBrief.text}`)
      const mainAfterBrief = await readFile(mainFile, 'utf8')
      assert.equal(mainAfterBrief.includes(briefLockId), false, '短暂持锁释放后未清理目标记录')
      assert.equal(mainAfterBrief.includes('other-main-keep'), true, '清理误删了其他会话记录')
      assert.equal(existsSync(baseLock), false, 'purgeSessionSpool 结束后未释放 local-3111.lock')
    } finally {
      clearTimeout(unlockTimer)
      await rm(baseLock, { force: true }).catch(() => {})
    }
    await runSpool('off burn=off', briefLockId)

    // Case 4: local-3111.lock held beyond timeout -> respects lock on BOTH local-3111.jsonl and .sent-* and retries after release
    await writeFile(
      sentFile,
      [
        JSON.stringify({ eventId: 'h1', body: { sessionId: heldLockId } }),
        JSON.stringify({ eventId: 'h2', body: { sessionId: 'other-held-keep' } }),
      ].join('\n') + '\n',
      'utf8',
    )
    await writeFile(baseLock, `${process.pid}\n`, 'utf8')
    const rHeld = await runSpool('on inject=off write=off burn=off', heldLockId)
    assert.equal(rHeld.kind, 'success', rHeld.text)
    assert.match(rHeld.text, /被锁定.*重试/u, `持续持有 local-3111.lock 时未跳过 .sent-* 并安排重试：${rHeld.text}`)
    assert.equal((await readFile(sentFile, 'utf8')).includes(heldLockId), true, '持有 local-3111.lock 时强行改写了 .sent-*')

    await rm(baseLock, { force: true })
    const heldCleaned = await waitFor(async () => !(await readFile(sentFile, 'utf8')).includes(heldLockId), 3000, 50)
    assert.equal(heldCleaned, true, '释放 local-3111.lock 后重试未清理 .sent-*')
    assert.equal((await readFile(sentFile, 'utf8')).includes('other-held-keep'), true, '重试清理 .sent-* 误删其他会话')
    await runSpool('off burn=off', heldLockId)
  } finally {
    await rm(baseLock, { force: true }).catch(() => {})
    await rm(drainLock, { force: true }).catch(() => {})
    for (const id of [sentId, briefLockId, heldLockId]) {
      globalThis.__DSH_INCOGNITO__.map.delete(id)
      globalThis.__DSH_INCOGNITO__.burned.delete(id)
    }
    await hostSpool.disposeAll()
    if (savedHook === undefined) delete globalThis.__DSH_INCOGNITO_HOOK__
    else globalThis.__DSH_INCOGNITO_HOOK__ = savedHook
    process.env.DSH_HOME = savedHome
    process.env.AGENTMEMORY_CAPTURE_SPOOL_DIR = savedSpoolDir
    await rm(spoolTestRoot, { recursive: true, force: true }).catch(() => {})
  }
})

await check('P2-1 patch-agentmemory.mjs 上游升级备份轮转、严格 CLI 参数（--help/非法参数）与 Windows --check 无 EINVAL', async () => {
  const patcher = join(packageRoot, 'scripts', 'patch-agentmemory.mjs')
  const rotRoot = await mkdtemp(join(tmpdir(), 'incognito-p21-patcher-'))
  try {
    // 1) --help exits 0 without touching files
    const helpRes = spawnSync(process.execPath, [patcher, '--help'], { encoding: 'utf8' })
    assert.equal(helpRes.status, 0, `--help 应以 0 退出，实际 ${helpRes.status}：${helpRes.stderr}`)
    assert.match(helpRes.stdout, /--check|--restore|--file/u, `--help 未打印用法：${helpRes.stdout}`)

    // 2) Unknown flag --bogus exits 2 without modifying sentinel file
    const sentinel = join(rotRoot, 'sentinel-dsh.mjs')
    await writeFile(sentinel, '// untouched-sentinel\n', 'utf8')
    const bogusRes = spawnSync(process.execPath, [patcher, '--bogus', '--file', sentinel], { encoding: 'utf8' })
    assert.equal(bogusRes.status, 2, `未知参数 --bogus 应返回退出码 2，实际 ${bogusRes.status}`)
    assert.equal(await readFile(sentinel, 'utf8'), '// untouched-sentinel\n', '未知参数时不应修改目标文件')

    // 3) Backup rotation on upstream upgrade: old .bak + newer unpatched dsh.mjs -> rotates old .bak to .bak.prev-* and backs up newer clean upstream
    const targetFile = join(rotRoot, 'dsh.mjs')
    const backupFile = `${targetFile}.bak`
    const oldUpstream = '// old-upstream-v1\nexport function apply() {}\n'
    const newerUpstream = [
      '// newer-upstream-v2',
      'export function apply(ctx) {',
      '\tasync function post(path, body, signal) {',
      '\t\treturn { status: 200, body: {} };',
      '\t}',
      '\tfunction sessionState(session) {',
      '\t\tconst cwd = "";',
      '\t\tconst current = {};',
      '\t\t\tenqueue(current, async () => {',
      '\t\t\t\tcurrent.context = safe((await post("/session/start", {',
      '\t\t\t\t\tsessionId: session.id,',
      '\t\t\t\t\tcwd,',
      '\t\t\t\t\tproject: current.project,',
      '\t\t\t\t\tagentId: "dsh"',
      '\t\t\t\t})).body.context);',
      '\t\t\t});',
      '\t\t\tcurrent.ready = current.tail;',
      '\t}',
      '\tfunction observe(session, state, event, hookType, data) {',
      '\t\tenqueue(state, async () => {',
      '\t\t\tif (await deliver(body) === "retry") appendSpool(url, eventId, body, "unreachable");',
      '\t\t});',
      '\t}',
      '\tfunction finish(id, state) {',
      '\t\tenqueue(state, () => post("/session/end", { sessionId: id }));',
      '\t}',
      '\tctx.on("session/created", sessionState);',
      '\tctx.on("session/disposed", (session) => {',
      '\t\tdisposed.add(session);',
      '\t\tconst state = states.get(session.id);',
      '\t\tif (state) finish(session.id, state);',
      '\t});',
      '\tctx.on("agent/pre-step", async ({ agent, signal }, next) => {',
      '\t\tconst decision = await next();',
      '\t\tconst state = sessionState(agent.session);',
      '\t\tawait state.ready;',
      '\t\tif (signal.aborted || state.closing || closing) return decision;',
      '\t\tif (signal.aborted || state.closing || closing || state.injected || !state.context) return decision;',
      '\t\treturn decision;',
      '\t});',
      '\tconst drain = () => {',
      '\t\tdraining = drainSpool(url, (item) => deliver({',
      '\t\t\t...item.body,',
      '\t\t}), {});',
      '\t};',
      '}',
      '',
    ].join('\n')
    await writeFile(backupFile, oldUpstream, 'utf8')
    await writeFile(targetFile, newerUpstream, 'utf8')

    const applyRes = spawnSync(process.execPath, [patcher, '--file', targetFile], { encoding: 'utf8' })
    assert.equal(applyRes.status, 0, `上游升级补丁写入失败（exit=${applyRes.status}）：${applyRes.stderr}\n${applyRes.stdout}`)

    const filesAfter = await readdir(rotRoot)
    const rotated = filesAfter.find(name => name.startsWith('dsh.mjs.bak.prev-'))
    assert.ok(rotated, `未将旧备份轮转为 dsh.mjs.bak.prev-*，当前文件：${JSON.stringify(filesAfter)}`)
    assert.equal(await readFile(join(rotRoot, rotated), 'utf8'), oldUpstream, '轮转后的旧备份内容不匹配')
    assert.equal(await readFile(backupFile, 'utf8'), newerUpstream, '新的 .bak 应保存新版干净上游源码')

    // --restore restores the newer upstream, NOT the old v1 backup
    const restoreRes = spawnSync(process.execPath, [patcher, '--restore', '--file', targetFile], { encoding: 'utf8' })
    assert.equal(restoreRes.status, 0, `--restore 失败：${restoreRes.stderr}`)
    assert.equal(await readFile(targetFile, 'utf8'), newerUpstream, '--restore 应还原为新版上游，而不是旧版 v1 备份')

    // 4) --check fallback (`npm root -g` on Windows) must never fail with EINVAL
    const checkFallback = spawnSync(process.execPath, [patcher, '--check'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        AGENTMEMORY_HOOK: '',
        APPDATA: join(rotRoot, 'no-appdata'),
        PNPM_HOME: '',
        NVM_SYMLINK: '',
        NVM_BIN: '',
        npm_config_prefix: '',
      },
    })
    assert.equal(String(checkFallback.stderr).includes('EINVAL'), false, `Windows --check 触发了 EINVAL：${checkFallback.stderr}`)
    assert.ok(checkFallback.status === 0 || checkFallback.status === 2, `--check 异常退出码 ${checkFallback.status}：${checkFallback.stderr}`)
  } finally {
    await rm(rotRoot, { recursive: true, force: true }).catch(() => {})
  }
})

await check('P2-2a 双向跨进程同步：远端更新与移除 burn=off 会话实时生效，且临时损坏 JSON 不污染 mtime 缓存', async () => {
  const syncRoot = await mkdtemp(join(tmpdir(), 'incognito-p22a-bidir-'))
  const savedHome = process.env.DSH_HOME
  process.env.DSH_HOME = syncRoot
  const remoteId = 'sess-p22a-remote'
  const statePath = join(syncRoot, 'dsh-incognito', 'sessions.json')

  const hostSync = makeContext(services)
  plugin.apply(hostSync.ctx)
  await sleep(60)
  const cmdSync = hostSync.commands.get('incognito')
  const runSync = (rawInput, id = remoteId) =>
    cmdSync.handler({
      commandId: 'test',
      rawInput,
      signal: new AbortController().signal,
      agent: { session: { id, header: { cwd: syncRoot } }, ctx: hostSync.ctx },
    })

  try {
    await mkdir(dirname(statePath), { recursive: true })
    const t0 = new Date(Date.now() + 2000)

    // 1) Another process adds a burn=off session (inject=false, write=false)
    await writeFile(
      statePath,
      JSON.stringify({
        version: 1,
        sessions: {
          [remoteId]: {
            injectMemory: false,
            writeMemory: false,
            burnAfterRead: false,
            since: 1000,
            ownerPid: 88888,
            ownerBootId: 'other-boot-p22a',
            updatedAt: 1000,
          },
        },
        pendingBurns: {},
      }),
      'utf8',
    )
    await utimes(statePath, t0, t0)

    const dRecall0 = await hostSync.emit('tools/pre-execute', { name: 'memory_recall', agent: { session: { id: remoteId } } }, next)
    assert.equal(dRecall0.kind, 'deny', '初次同步未导入另一进程的 burn=off 会话')
    assert.equal(registry(remoteId)?.injectMemory, false)

    // 2) Transient corrupt write with timestamp t1 must NOT poison lastSessionsDiskMtimeMs
    const t1 = new Date(t0.getTime() + 2000)
    await writeFile(statePath, '{corrupt-mid-write', 'utf8')
    await utimes(statePath, t1, t1)
    await runSync('status json', remoteId)
    assert.equal(registry(remoteId)?.injectMemory, false, '临时损坏读取不应清空已有内存条目')

    // Now write valid updated JSON (inject=true, updatedAt=2000) keeping the EXACT SAME mtime t1!
    await writeFile(
      statePath,
      JSON.stringify({
        version: 1,
        sessions: {
          [remoteId]: {
            injectMemory: true,
            writeMemory: false,
            burnAfterRead: false,
            since: 1000,
            ownerPid: 88888,
            ownerBootId: 'other-boot-p22a',
            updatedAt: 2000,
          },
        },
        pendingBurns: {},
      }),
      'utf8',
    )
    await utimes(statePath, t1, t1)

    // Trigger sync via tools/pre-execute (or status json) -> must re-read even with same mtime t1 and apply inject=true!
    const stUpdated = JSON.parse((await runSync('status json', remoteId)).text)
    assert.equal(stUpdated.mode?.injectMemory, true, '临时损坏 JSON 污染了 mtime 缓存，导致未同步远端更新后的 inject=true！')
    const dRecall1 = await hostSync.emit('tools/pre-execute', { name: 'memory_recall', agent: { session: { id: remoteId } } }, next)
    assert.equal(dRecall1.kind, 'enter', '远端改为 inject=true 后 memory_recall 应放行')

    // 3) Another process disables/removes remoteId -> local map deletes it live!
    const t2 = new Date(t1.getTime() + 2000)
    await writeFile(statePath, JSON.stringify({ version: 1, sessions: {}, pendingBurns: {} }), 'utf8')
    await utimes(statePath, t2, t2)

    const stRemoved = JSON.parse((await runSync('status json', remoteId)).text)
    assert.equal(stRemoved.active, false, '远端移除 burn=off 会话后本地未同步移除')
    assert.equal(registry(remoteId), undefined, '远端移除后 registry().map 仍残留旧条目')
    const dSaveAfter = await hostSync.emit('tools/pre-execute', { name: 'memory_save', agent: { session: { id: remoteId } } }, next)
    assert.equal(dSaveAfter.kind, 'enter', '远端移除无痕后 memory_save 仍被误拦')
  } finally {
    globalThis.__DSH_INCOGNITO__.map.delete(remoteId)
    await hostSync.disposeAll()
    process.env.DSH_HOME = savedHome
    await rm(syncRoot, { recursive: true, force: true }).catch(() => {})
  }
})

await check('P2-2b enableSession 立即驱逐 sessionQuery 与 overview-cache.v1.json，并从 agents.store 回退安装提示词', async () => {
  const immRoot = await mkdtemp(join(tmpdir(), 'incognito-p22b-immediate-'))
  const savedHome = process.env.DSH_HOME
  process.env.DSH_HOME = immRoot
  const targetId = 'sess-p22b-target'
  const keepId = 'sess-p22b-keep'
  const deletedQueryIds = []
  const registeredHints = []

  const overviewFile = join(immRoot, 'storages', 'dsh-context', 'overview-cache.v1.json')
  await mkdir(dirname(overviewFile), { recursive: true })
  await writeFile(
    overviewFile,
    JSON.stringify({
      format: 1,
      savedAt: Date.now(),
      sessions: [
        { session: { id: targetId, title: 'prior-secret' } },
        { session: { id: keepId, title: 'keep-normal' } },
      ],
    }),
    'utf8',
  )

  const liveAgent = { id: targetId, session: { id: targetId } }
  const immServices = {
    ...services,
    sessionQuery: {
      async deleteSession(id) {
        deletedQueryIds.push(id)
      },
    },
    agents: {
      store: new Map([[targetId, liveAgent]]),
    },
    agentPresets: {
      serviceFor(agent, svcName) {
        if (agent === liveAgent && svcName === 'systemPrompt') {
          return {
            context(def) {
              registeredHints.push({ agentId: agent.id, name: def.name })
              return () => {}
            },
          }
        }
        return undefined
      },
    },
  }
  const routes = []
  const webServer = {
    host: '127.0.0.1',
    register(spec) {
      routes.push(spec)
      return () => {}
    },
  }
  const hostImm = makeContext(immServices)
  hostImm.ctx.inject = (deps, cb) => {
    if (Array.isArray(deps) && deps.includes('webServer')) {
      cb({ ...hostImm.ctx, webServer })
    }
  }
  plugin.apply(hostImm.ctx)
  await sleep(60)

  try {
    // Enable via HTTP API (so invocation has NO `target.agent` and `activeAgents` doesn't have targetId — tests agents.store fallback!)
    assert.equal(routes.length, 1)
    const chunks = [Buffer.from(JSON.stringify({ sessionId: targetId, injectMemory: false, writeMemory: false, burnAfterRead: false }), 'utf8')]
    let statusCode = 0
    await routes[0].handler(
      {
        method: 'POST',
        url: '/dsh-incognito/api/enable',
        headers: { host: '127.0.0.1:43120', 'x-dsh-incognito': '1' },
        async *[Symbol.asyncIterator]() { for (const c of chunks) yield c },
      },
      { writeHead(code) { statusCode = code }, end() {} },
    )
    assert.equal(statusCode, 200)
    assert.equal(deletedQueryIds.includes(targetId), true, 'enableSession 未立即调用 sessionQuery.deleteSession')
    const overviewAfter = JSON.parse(await readFile(overviewFile, 'utf8'))
    assert.deepEqual(overviewAfter.sessions.map(s => s.session.id), [keepId], 'enableSession 未立即从 overview-cache.v1.json 驱逐目标会话')
    assert.equal(registeredHints.some(x => x.agentId === targetId && x.name === 'incognito'), true, 'enableSession 未从 agents.store 回退查找活跃 agent 并安装提示词')
  } finally {
    globalThis.__DSH_INCOGNITO__.map.delete(targetId)
    await hostImm.disposeAll()
    process.env.DSH_HOME = savedHome
    await rm(immRoot, { recursive: true, force: true }).catch(() => {})
  }
})

await check('P2-2c workspace/session-archived 与同 tick session/disposed 并发不死锁、不绕过 setImmediate 且仅焚毁一次', async () => {
  const raceRoot = await mkdtemp(join(tmpdir(), 'incognito-p22c-same-tick-'))
  const savedHome = process.env.DSH_HOME
  process.env.DSH_HOME = raceRoot
  const raceId = 'sess-p22c-race'
  const raceDir = join(raceRoot, 'sessions', PROJECT, raceId)
  await mkdir(raceDir, { recursive: true })
  const raceLog = join(raceDir, 'session.v4.jsonl.zstd')
  await writeFile(raceLog, zstdCompressSync(Buffer.from(`{"type":"session","id":"${raceId}"}\n`)))

  let inArchiveLock = false
  let deadlockDetected = false
  let wsQueue = Promise.resolve()
  const enqueueWs = fn => {
    const nextOp = wsQueue.then(fn, fn)
    wsQueue = nextOp.catch(() => {})
    return nextOp
  }

  let hostRace
  const raceServices = {
    sessionPersistence: {
      async stat(id) {
        return id === raceId ? { location: { kind: 'jsonl', path: raceLog } } : undefined
      },
    },
    workspaceRegistry: {
      list() {
        return [{
          async detachSession() {
            if (inArchiveLock) deadlockDetected = true
            return enqueueWs(() => {})
          },
        }]
      },
      async archiveSession(id) {
        return enqueueWs(async () => {
          inArchiveLock = true
          try {
            // Fire workspace/session-archived AND same-tick session/disposed while holding wsQueue lock!
            const archHandlers = hostRace.handlers.get('workspace/session-archived') ?? []
            const dispHandlers = hostRace.handlers.get('session/disposed') ?? []
            for (const h of archHandlers) h({ sessionId: id })
            for (const h of dispHandlers) h({ id })
            // Yield a microtask so any synchronous/microtask burn (bypassing setImmediate) would collide with inArchiveLock!
            await Promise.resolve()
          } finally {
            inArchiveLock = false
          }
        })
      },
      async unpinSession() {
        if (inArchiveLock) deadlockDetected = true
        return enqueueWs(() => {})
      },
      async unarchiveSession() {
        if (inArchiveLock) deadlockDetected = true
        return enqueueWs(() => {})
      },
    },
  }

  hostRace = makeContext(raceServices)
  plugin.apply(hostRace.ctx)
  await sleep(60)
  const cmdRace = hostRace.commands.get('incognito')

  try {
    await cmdRace.handler({
      commandId: 'test',
      rawInput: 'on inject=off write=off burn=on',
      signal: new AbortController().signal,
      agent: { session: { id: raceId, header: { cwd: raceRoot } }, ctx: hostRace.ctx },
    })
    await raceServices.workspaceRegistry.archiveSession(raceId)
    const gone = await waitFor(
      async () =>
        !existsSync(raceDir) &&
        registry(raceId) === undefined &&
        (await readText(join(raceRoot, 'dsh-incognito', 'burn.log'))).includes(`burn session=${raceId} `),
      2000,
    )
    assert.equal(gone, true, '同 tick archive+disposed 后会话目录未焚毁')
    assert.equal(deadlockDetected, false, '同 tick session/disposed 绕过了 setImmediate 延迟并在 archiveSession 锁内调用了 workspaceRegistry！')
    const logText = await readFile(join(raceRoot, 'dsh-incognito', 'burn.log'), 'utf8')
    const okBurns = logText.split('\n').filter(line => line.includes(`burn session=${raceId} `) && line.includes('ok=true'))
    assert.equal(okBurns.length, 1, `期望恰好 1 条成功焚毁审计，实际 ${okBurns.length} 条：\n${logText}`)
  } finally {
    globalThis.__DSH_INCOGNITO__.map.delete(raceId)
    globalThis.__DSH_INCOGNITO__.burned.delete(raceId)
    await hostRace.disposeAll()
    process.env.DSH_HOME = savedHome
    await rm(raceRoot, { recursive: true, force: true }).catch(() => {})
  }
})

await check('P2-2e sweepBurnedOrphans 快速路径（先扫 projcache 求交集）与 burn.log 超 1 MiB 自动裁剪', async () => {
  const capRoot = await mkdtemp(join(tmpdir(), 'incognito-p22e-sweep-cap-'))
  const savedHome = process.env.DSH_HOME
  process.env.DSH_HOME = capRoot

  const burnedOrphanId = 'sess-p22e-burned-orphan'
  const burnedNoCacheId = 'sess-p22e-burned-nocache'
  const normalKeepId = 'sess-p22e-normal-keep'
  const projDir = join(capRoot, 'storages', 'session_projcache', 'sessions')
  const burnLogFile = join(capRoot, 'dsh-incognito', 'burn.log')

  try {
    await mkdir(dirname(burnLogFile), { recursive: true })
    // 1) Fast path: empty/absent projcache dir -> startup sweep finishes cleanly without error
    await writeFile(
      burnLogFile,
      `${new Date().toISOString()} burn session=${burnedNoCacheId} reason=exit ok=true partial=false removed=["session-dir"] residuals=[] problems=[]\n`,
      'utf8',
    )
    const domainCalls = []
    const sweepServices = {
      ...services,
      storageDomain: {
        get(name) {
          if (name !== 'session_projcache') return undefined
          return {
            table(t) {
              if (t !== 'sessions') return undefined
              return { async delete(id) { domainCalls.push(id) } }
            },
          }
        },
      },
    }
    const hostFast = makeContext(sweepServices)
    hostFast.ctx.inject = (deps, cb) => {
      if (Array.isArray(deps) && deps.includes('storageDomain')) cb({ ...hostFast.ctx, storageDomain: sweepServices.storageDomain })
    }
    plugin.apply(hostFast.ctx)
    await sleep(100)
    assert.deepEqual(domainCalls, [], 'projcache 目录为空时不应触发任何 storageDomain 驱逐')
    await hostFast.disposeAll()

    // 2) Matching orphan projcache present -> swept while unrelated normal projcache survives
    await mkdir(projDir, { recursive: true })
    await writeFile(join(projDir, `${burnedOrphanId}.json`), '{"orphan":true}', 'utf8')
    await writeFile(join(projDir, `${normalKeepId}.json`), '{"keep":true}', 'utf8')
    await writeFile(
      burnLogFile,
      [
        `${new Date().toISOString()} burn session=${burnedNoCacheId} reason=exit ok=true partial=false removed=["session-dir"] residuals=[] problems=[]`,
        `${new Date().toISOString()} burn session=${burnedOrphanId} reason=exit ok=true partial=false removed=["session-dir"] residuals=[] problems=[]`,
      ].join('\n') + '\n',
      'utf8',
    )
    const hostSweep = makeContext(sweepServices)
    hostSweep.ctx.inject = (deps, cb) => {
      if (Array.isArray(deps) && deps.includes('storageDomain')) cb({ ...hostSweep.ctx, storageDomain: sweepServices.storageDomain })
    }
    plugin.apply(hostSweep.ctx)
    const swept = await waitFor(() => !existsSync(join(projDir, `${burnedOrphanId}.json`)), 1500)
    assert.equal(swept, true, 'sweepBurnedOrphans 未清扫交集中的孤儿 projcache')
    assert.equal(existsSync(join(projDir, `${normalKeepId}.json`)), true, 'sweepBurnedOrphans 误删了正常会话的 projcache')
    assert.equal(domainCalls.includes(burnedOrphanId), true)
    assert.equal(domainCalls.includes(burnedNoCacheId), false, '无对应 projcache 文件的历史 burnedId 不应触发驱逐')

    // 3) burn.log > 1 MiB -> trimmed cleanly on next audit write, newline-aligned, newest line preserved
    const padLine = '2026-01-01T00:00:00.000Z audit-padding-line-' + 'x'.repeat(200) + '\n'
    const countLines = Math.ceil((1150 * 1024) / Buffer.byteLength(padLine))
    await writeFile(burnLogFile, padLine.repeat(countLines), 'utf8')
    assert.ok((await stat(burnLogFile)).size > 1024 * 1024, '前置条件：burn.log 应大于 1 MiB')

    const cmdCap = hostSweep.commands.get('incognito')
    await cmdCap.handler({
      commandId: 'test',
      rawInput: 'on inject=off write=off burn=off',
      signal: new AbortController().signal,
      agent: { session: { id: 'sess-p22e-trim-trigger', header: { cwd: capRoot } }, ctx: hostSweep.ctx },
    })
    const stAfter = await stat(burnLogFile)
    assert.ok(stAfter.size < 1024 * 1024, `burn.log 超过 1 MiB 后未自动裁剪，当前大小 ${stAfter.size} B`)
    assert.ok(stAfter.size >= 400 * 1024, `burn.log 裁剪过度，当前大小 ${stAfter.size} B`)
    const trimmedText = await readFile(burnLogFile, 'utf8')
    const firstLine = trimmedText.slice(0, trimmedText.indexOf('\n'))
    assert.match(firstLine, /^2026-01-01T00:00:00\.000Z audit-padding-line-/u, `burn.log 裁剪后首行未按换行对齐：${firstLine.slice(0, 80)}`)
    assert.ok(trimmedText.includes('on session=sess-p22e-trim-trigger'), 'burn.log 裁剪后丢失了最新写入的审计记录')

    globalThis.__DSH_INCOGNITO__.map.delete('sess-p22e-trim-trigger')
    await hostSweep.disposeAll()
  } finally {
    globalThis.__DSH_INCOGNITO__.burned.delete(burnedOrphanId)
    process.env.DSH_HOME = savedHome
    await rm(capRoot, { recursive: true, force: true }).catch(() => {})
  }
})

await check('P2-3 client.js buildApiUrl 路由解析、Hook 状态告警、浅色高对比 CSS、无无限 rAF 与中英双语', async () => {
  const clientCode = await readFile(join(packageRoot, 'client.js'), 'utf8')

  // Static guarantees
  assert.match(clientCode, /#B91C1C/iu, 'client.js 缺少浅色模式高对比 .dsh-incog-warn 颜色 #B91C1C')
  assert.equal(/requestAnimationFrame\s*\(\s*tick\s*\)/u.test(clientCode), false, 'client.js 不应保留无限 60fps requestAnimationFrame(tick) 循环')
  assert.equal(clientCode.includes('不上报 3111'), false, 'client.js 不应硬编码 "不上报 3111"')

  // Load client.js in a lightweight VM with a minimal React hook harness for real runtime testing
  function loadClientSandbox({ href, baseURI, lang = 'zh-CN', fetchImpl }) {
    let hooks = []
    let hookIdx = 0
    let pendingEffects = []
    const cleanups = []
    const Fragment = Symbol('Fragment')

    const React = {
      Fragment,
      createElement(type, props, ...children) {
        const flat = []
        const push = item => {
          if (Array.isArray(item)) for (const c of item) push(c)
          else if (item !== null && item !== undefined && item !== false && item !== true) flat.push(item)
        }
        push(children)
        return { type, props: props ?? {}, children: flat }
      },
      useState(init) {
        const idx = hookIdx++
        if (!(idx in hooks)) hooks[idx] = typeof init === 'function' ? init() : init
        const setState = next => {
          hooks[idx] = typeof next === 'function' ? next(hooks[idx]) : next
        }
        return [hooks[idx], setState]
      },
      useRef(init) {
        const idx = hookIdx++
        if (!(idx in hooks)) hooks[idx] = { current: init }
        return hooks[idx]
      },
      useCallback(fn, deps) {
        const idx = hookIdx++
        const prev = hooks[idx]
        const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]))
        if (changed) hooks[idx] = { deps, value: fn }
        return hooks[idx].value
      },
      useMemo(fn, deps) {
        const idx = hookIdx++
        const prev = hooks[idx]
        const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]))
        if (changed) hooks[idx] = { deps, value: fn() }
        return hooks[idx].value
      },
      useEffect(fn, deps) {
        const idx = hookIdx++
        const prev = hooks[idx]
        const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]))
        if (changed) {
          hooks[idx] = { deps, cleanup: prev?.cleanup }
          pendingEffects.push({ idx, fn })
        }
      },
      useLayoutEffect(fn, deps) {
        return React.useEffect(fn, deps)
      },
    }

    const locObj = new URL(href)
    let loadedExports = null
    const doc = {
      baseURI: baseURI ?? href,
      documentElement: { lang },
      head: { appendChild() {} },
      body: { addEventListener() {}, removeEventListener() {} },
      getElementById: () => null,
      createElement: () => ({ id: '', textContent: '', remove() {} }),
      addEventListener() {},
      removeEventListener() {},
    }
    const win = {
      location: { href: locObj.href, origin: locObj.origin, pathname: locObj.pathname },
      innerWidth: 1280,
      innerHeight: 800,
      addEventListener() {},
      removeEventListener() {},
      requestAnimationFrame: () => 1,
      cancelAnimationFrame() {},
      __ModuleLoader__: {
        load(spec) {
          loadedExports = spec.factory(name => {
            if (name === 'react') return React
            if (name === 'react-dom') return { createPortal: null }
            throw new Error(`unexpected require: ${name}`)
          })
        },
      },
    }
    const sandbox = {
      window: win,
      document: doc,
      navigator: { language: lang },
      fetch: fetchImpl ?? (async () => ({ ok: false, status: 404, text: async () => '' })),
      URL,
      AbortController,
      setTimeout,
      clearTimeout,
      console,
      Map,
      Set,
      Promise,
      Date,
      Math,
      JSON,
      Object,
      Array,
      Number,
      String,
      Boolean,
      Symbol,
      Error,
      RegExp,
    }
    vm.runInNewContext(clientCode, sandbox)

    function attachRefs(node) {
      if (!node || typeof node !== 'object') return
      if (node.props?.ref && typeof node.props.ref === 'object' && !node.props.ref.current) {
        node.props.ref.current = {
          getBoundingClientRect: () => ({ top: 10, bottom: 38, left: 400, right: 480, width: 80, height: 28 }),
          closest: () => null,
          contains: () => false,
        }
      }
      for (const c of node.children ?? []) attachRefs(c)
    }

    function render(Component, props) {
      hookIdx = 0
      pendingEffects = []
      const tree = Component(props)
      attachRefs(tree)
      const effects = pendingEffects
      pendingEffects = []
      for (const eff of effects) {
        if (typeof hooks[eff.idx]?.cleanup === 'function') hooks[eff.idx].cleanup()
        const cleanup = eff.fn()
        if (typeof cleanup === 'function') {
          hooks[eff.idx].cleanup = cleanup
          cleanups.push(cleanup)
        }
      }
      return tree
    }

    function unmount() {
      for (const fn of cleanups.splice(0).reverse()) {
        try { fn() } catch {}
      }
      hooks = []
    }

    return { exports: loadedExports, render, unmount, window: win, document: doc }
  }

  function findNodes(node, pred, acc = []) {
    if (!node || typeof node !== 'object') return acc
    if (pred(node)) acc.push(node)
    for (const c of node.children ?? []) findNodes(c, pred, acc)
    return acc
  }
  function collectText(node) {
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (!node || typeof node !== 'object') return ''
    return (node.children ?? []).map(collectText).join(' ')
  }

  // 1) buildApiUrl across nested SPA route, /plugins/ route, and reverse-proxy <base href="/dsh/">
  const sbSpa = loadClientSandbox({ href: 'http://127.0.0.1:3000/sessions/abc', baseURI: 'http://127.0.0.1:3000/sessions/abc' })
  assert.equal(typeof sbSpa.exports.buildApiUrl, 'function', 'client.js 未导出 buildApiUrl')
  assert.equal(sbSpa.exports.buildApiUrl('/dsh-incognito/api/status'), 'http://127.0.0.1:3000/dsh-incognito/api/status', '嵌套 SPA 路由 /sessions/abc 解析错误')

  const sbPlug = loadClientSandbox({ href: 'http://127.0.0.1:3000/plugins/foo/bar', baseURI: 'http://127.0.0.1:3000/plugins/foo/bar' })
  assert.equal(sbPlug.exports.buildApiUrl('/dsh-incognito/api/status'), 'http://127.0.0.1:3000/dsh-incognito/api/status', '/plugins/ 路由解析错误')

  const sbProxy = loadClientSandbox({ href: 'http://127.0.0.1:3000/dsh/sessions/abc', baseURI: 'http://127.0.0.1:3000/dsh/' })
  assert.equal(sbProxy.exports.buildApiUrl('/dsh-incognito/api/status'), 'http://127.0.0.1:3000/dsh/dsh-incognito/api/status', '反代 <base href="/dsh/"> 解析错误')

  // 2) Hook warning rendering: unpatched -> warn; patched & !live -> warn; absent & !live -> NO warn; English locale -> English copy
  async function renderWithStatus(statusPayload, lang = 'zh-CN') {
    const sb = loadClientSandbox({
      href: 'http://127.0.0.1:3000/sessions/s1',
      lang,
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ ok: true, ...statusPayload }) }),
    })
    const props = { sessionId: 's1', execute: async () => {}, subscribeUpdates: () => () => {} }
    sb.render(sb.exports.IncognitoHeaderButton, props)
    await sleep(30)
    const closedTree = sb.render(sb.exports.IncognitoHeaderButton, props)
    const triggerBtn = findNodes(closedTree, n => n.type === 'button' && String(n.props?.className ?? '').includes('dsh-incog-btn'))[0]
    assert.ok(triggerBtn, '未渲染无痕主按钮')
    triggerBtn.props.onClick?.({ stopPropagation() {} })
    sb.render(sb.exports.IncognitoHeaderButton, props)
    await sleep(20)
    const openTree = sb.render(sb.exports.IncognitoHeaderButton, props)
    sb.unmount()
    return { closedTree, openTree }
  }

  const baseActiveMode = { injectMemory: false, writeMemory: false, burnAfterRead: true }
  const defaultsObj = { injectMemory: false, writeMemory: false, burnAfterRead: true }

  // 2a) unpatched hook while write=off -> red warn dot + .dsh-incog-warn alert
  const rUnpatched = await renderWithStatus({
    active: true,
    mode: baseActiveMode,
    defaults: defaultsObj,
    autoEnable: false,
    hook: { live: false, complete: false, active: [], disk: 'unpatched' },
    warning: null,
  })
  assert.ok(findNodes(rUnpatched.closedTree, n => String(n.props?.className ?? '').includes('dsh-incog-dot') && String(n.props?.className ?? '').includes('warn')).length > 0, 'hook=unpatched 时未显示红色告警圆点')
  assert.ok(findNodes(rUnpatched.openTree, n => String(n.props?.className ?? '').includes('dsh-incog-warn')).length > 0, 'hook=unpatched 时弹窗未显示 .dsh-incog-warn 告警条')

  // 2b) patched on disk but not live yet -> red warn dot + .dsh-incog-warn alert
  const rPatchedNotLive = await renderWithStatus({
    active: true,
    mode: baseActiveMode,
    defaults: defaultsObj,
    autoEnable: false,
    hook: { live: false, complete: false, active: [], disk: 'patched' },
    warning: null,
  })
  assert.ok(findNodes(rPatchedNotLive.closedTree, n => String(n.props?.className ?? '').includes('dsh-incog-dot') && String(n.props?.className ?? '').includes('warn')).length > 0, 'hook=patched&&!live 时未显示红色告警圆点')
  assert.ok(findNodes(rPatchedNotLive.openTree, n => String(n.props?.className ?? '').includes('dsh-incog-warn')).length > 0, 'hook=patched&&!live 时弹窗未显示告警条')

  // 2c) hook absent && !live -> MUST NOT falsely alarm users without AgentMemory
  const rAbsent = await renderWithStatus({
    active: true,
    mode: baseActiveMode,
    defaults: defaultsObj,
    autoEnable: false,
    hook: { live: false, complete: false, active: [], disk: 'absent' },
    warning: null,
  })
  assert.equal(findNodes(rAbsent.closedTree, n => String(n.props?.className ?? '').includes('dsh-incog-dot') && String(n.props?.className ?? '').includes('warn')).length, 0, 'hook=absent&&!live 时不应误报红色告警圆点')
  assert.equal(findNodes(rAbsent.openTree, n => String(n.props?.className ?? '').includes('dsh-incog-warn')).length, 0, 'hook=absent&&!live 时不应误报 .dsh-incog-warn')

  // 2d) English locale renders English UI copy
  const rEn = await renderWithStatus({
    active: true,
    mode: baseActiveMode,
    defaults: defaultsObj,
    autoEnable: false,
    hook: { live: true, complete: true, active: ['observe'], disk: 'patched' },
    warning: null,
  }, 'en')
  const enText = collectText(rEn.openTree)
  assert.match(enText, /Incognito/u, `lang="en" 未渲染英文文案：${enText}`)
  assert.equal(/[\u4e00-\u9fff]/u.test(enText), false, `lang="en" 文案中混入了中文字符：${enText}`)
})

await check('P3 mount-profile.mjs 参数校验、白名单复制、原子更新清单、--status 与 --unmount，及 package.json / CI 配置', async () => {
  const pkg = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'))
  assert.equal(pkg.engines?.node, '>=22.15', `package.json engines.node 应为 >=22.15，实际：${pkg.engines?.node}`)
  assert.equal(pkg.scripts?.test, 'node scripts/selftest.mjs')
  assert.equal(pkg.scripts?.verify, 'node scripts/verify-package.mjs')
  const ciYml = await readFile(join(packageRoot, '.github', 'workflows', 'ci.yml'), 'utf8')
  assert.match(ciYml, /npm run verify/u)
  assert.match(ciYml, /npm test/u)

  const mountScript = join(packageRoot, 'scripts', 'mount-profile.mjs')
  const fakeProfile = await mkdtemp(join(tmpdir(), 'incognito-p3-profile-'))
  const profilePkgPath = join(fakeProfile, 'package.json')
  const initialManifest = `${JSON.stringify({
    name: 'fake-dsh-profile',
    dependencies: { 'other-plugin': '1.0.0' },
    dsh: { profile: { bundles: ['other-plugin'] } },
  }, null, 2)}\n`
  await writeFile(profilePkgPath, initialManifest, 'utf8')
  const env = { ...process.env, DSH_PROFILE_DIR: fakeProfile }

  try {
    // 1) --help exits 0 without touching profile
    const hRes = spawnSync(process.execPath, [mountScript, '--help'], { encoding: 'utf8', env })
    assert.equal(hRes.status, 0, `--help 应以 0 退出，实际 ${hRes.status}：${hRes.stderr}`)
    assert.equal(await readFile(profilePkgPath, 'utf8'), initialManifest, '--help 不应修改目标 profile')

    // 2) Unknown flag --unknown exits 2 without modifying target profile
    const uRes = spawnSync(process.execPath, [mountScript, '--unknown'], { encoding: 'utf8', env })
    assert.equal(uRes.status, 2, `未知参数 --unknown 应返回退出码 2，实际 ${uRes.status}`)
    assert.equal(await readFile(profilePkgPath, 'utf8'), initialManifest, '未知参数不应修改 package.json')
    assert.equal(existsSync(join(fakeProfile, 'node_modules', 'dsh-incognito')), false, '未知参数不应创建 node_modules/dsh-incognito')

    // 3) Mount copies ONLY allowlisted package files (skips .git, .github, etc.) and updates package.json cleanly
    const mRes = spawnSync(process.execPath, [mountScript], { encoding: 'utf8', env })
    assert.equal(mRes.status, 0, `挂载失败（exit=${mRes.status}）：${mRes.stderr}\n${mRes.stdout}`)
    const mountedDir = join(fakeProfile, 'node_modules', 'dsh-incognito')
    for (const expected of ['package.json', 'index.js', 'client.js', 'cordis.patch.yml', join('locale', 'en.json'), join('locale', 'zh.json'), join('scripts', 'selftest.mjs')]) {
      assert.equal(existsSync(join(mountedDir, expected)), true, `挂载副本缺少白名单文件：${expected}`)
    }
    assert.equal(existsSync(join(mountedDir, '.git')), false, '挂载副本不应复制 .git')
    assert.equal(existsSync(join(mountedDir, '.github')), false, '挂载副本不应复制未在 files 白名单中的 .github')

    const mountedManifest = JSON.parse(await readFile(profilePkgPath, 'utf8'))
    assert.equal(mountedManifest.dependencies['other-plugin'], '1.0.0', '挂载破坏了其他插件依赖')
    assert.ok(String(mountedManifest.dependencies['dsh-incognito']).startsWith('file:'), '未写入 file: 依赖')
    assert.deepEqual(mountedManifest.dsh.profile.bundles, ['other-plugin', 'dsh-incognito'])

    // 4) --status reports mounted
    const sRes = spawnSync(process.execPath, [mountScript, '--status'], { encoding: 'utf8', env })
    assert.equal(sRes.status, 0, `--status 失败：${sRes.stderr}`)
    assert.match(sRes.stdout, /bundle list\s+yes/u)
    assert.match(sRes.stdout, /node_modules\s+yes/u)

    // 5) --unmount removes dsh-incognito from package.json while preserving other-plugin
    const unRes = spawnSync(process.execPath, [mountScript, '--unmount'], { encoding: 'utf8', env })
    assert.equal(unRes.status, 0, `--unmount 失败：${unRes.stderr}`)
    const unmountedManifest = JSON.parse(await readFile(profilePkgPath, 'utf8'))
    assert.equal(unmountedManifest.dependencies['other-plugin'], '1.0.0', '卸载误删了其他插件依赖')
    assert.equal('dsh-incognito' in unmountedManifest.dependencies, false, '卸载未移除 dsh-incognito 依赖')
    assert.deepEqual(unmountedManifest.dsh.profile.bundles, ['other-plugin'], '卸载未从 bundles 移除 dsh-incognito')
    assert.equal(existsSync(mountedDir), false, '卸载未移走 node_modules/dsh-incognito')
  } finally {
    await rm(fakeProfile, { recursive: true, force: true }).catch(() => {})
  }
})

await host.disposeAll()

// ---------------------------------------------------------------------------
// Phase B — patched AgentMemory integration
// ---------------------------------------------------------------------------

const hookPath = process.env.AGENTMEMORY_HOOK

if (hookPath && existsSync(hookPath)) {
  const calls = []
  globalThis.fetch = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : undefined
    calls.push({ url: String(url), body })
    const payload = String(url).endsWith('/context') ? { context: 'SAVED MEMORY' } : {}
    return { ok: true, status: 200, json: async () => payload }
  }

  const hook = await import(pathToFileURL(hookPath).href)
  const memory = makeContext({})
  hook.apply(memory.ctx, { url: 'http://127.0.0.1:9' })
  await sleep(60)

  const paths = () => calls.map(call => call.url.replace(/^.*\/agentmemory/u, ''))
  const count = suffix => paths().filter(path => path === suffix).length
  const sessionOf = id => ({ id, header: { cwd: root } })
  const step = async session => {
    const decision = await memory.emit(
      'agent/pre-step',
      { agent: { session }, signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages: [{ id: 'seed', role: 'user', content: [{ type: 'text', text: 'hi' }] }] }),
    )
    await sleep(60)
    return decision
  }

  const control = sessionOf('session-control')
  calls.length = 0
  await memory.emit('session/created', control)
  await memory.emit('session/event', control, {
    seq: 1,
    time: Date.now(),
    type: 'user/message',
    data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] },
  })
  await sleep(120)
  const controlDecision = await step(control)

  await check('对照会话：上报照常发生', () => {
    assert.equal(count('/session/start'), 1, '未上报 session/start')
    assert.equal(count('/observe'), 1, '未上报 observe')
    assert.equal(count('/context'), 1, '未取记忆上下文')
    assert.equal(controlDecision.messages.length, 2, '未注入记忆消息')
  })

  const locked = sessionOf('session-locked-1')
  globalThis.__DSH_INCOGNITO__ = {
    version: 1,
    map: new Map([['session-locked-1', { injectMemory: true, writeMemory: false, burnAfterRead: true }]]),
  }
  calls.length = 0
  await memory.emit('session/created', locked)
  await memory.emit('session/event', locked, {
    seq: 1,
    time: Date.now(),
    type: 'user/message',
    data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'secret' }] },
  })
  await memory.emit('session/event', locked, {
    seq: 2,
    time: Date.now(),
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: 'reply' }] } },
  })
  await sleep(140)
  const lockedDecision = await step(locked)
  await memory.emit('session/disposed', locked)
  await sleep(120)

  await check('写入关闭：零上报（start/observe/end）', () => {
    assert.equal(count('/session/start'), 0, '仍上报了 session/start')
    assert.equal(count('/observe'), 0, '仍上报了 observe')
    assert.equal(count('/session/end'), 0, '仍上报了 session/end')
  })

  await check('写入关闭但带入开启：记忆上下文仍然注入', () => {
    assert.ok(count('/context') >= 1, '未取记忆上下文')
    assert.equal(lockedDecision.messages.length, 2, '记忆未注入')
    assert.match(JSON.stringify(lockedDecision.messages[1]), /SAVED MEMORY/u)
  })

  const silent = sessionOf('session-locked-2')
  globalThis.__DSH_INCOGNITO__ = {
    version: 1,
    map: new Map([['session-locked-2', { injectMemory: false, writeMemory: false, burnAfterRead: true }]]),
  }
  calls.length = 0
  await memory.emit('session/created', silent)
  const silentDecision = await step(silent)

  await check('带入关闭：不取记忆上下文也不注入', () => {
    assert.equal(count('/context'), 0, '仍请求了 /context')
    assert.equal(silentDecision.messages.length, 1, '仍注入了记忆消息')
  })

  await check('Phase B 运行时握手 globalThis.__DSH_INCOGNITO_HOOK__ 存在且核心守卫齐全', () => {
    const hs = globalThis.__DSH_INCOGNITO_HOOK__
    assert.ok(hs && typeof hs === 'object', 'globalThis.__DSH_INCOGNITO_HOOK__ 不存在')
    const active = hs.active instanceof Set ? hs.active : new Set(hs.active ?? [])
    for (const guard of ['observe', 'session-start', 'session-created', 'session-end', 'pre-step', 'spool-drain']) {
      assert.ok(active.has(guard), `运行时握手缺少守卫：${guard}`)
    }
  })

  await check('Phase B 问题#7 auto=on 下续接旧会话触发 session/event 与 agent/pre-step 绝不会被误标焚毁；新会话立即阻断 /session/start', async () => {
    // Re-attach plugin's real maybeAutoEnable via a fresh host context with auto=on
    const autoHost = makeContext(services)
    plugin.apply(autoHost.ctx)
    await sleep(60)
    const cmd = autoHost.commands.get('incognito')
    await cmd.handler({
      commandId: 'test',
      rawInput: 'default inject=off write=off burn=on auto=on',
      signal: new AbortController().signal,
      agent: { session: { id: 'sess-cfg', header: { cwd: root } }, ctx: autoHost.ctx },
    })

    // 1) Resumed old session (did NOT fire session/created, or fired with old createdAt) receives session/event & agent/pre-step
    const resumedOld = { id: 'session-resumed-phase-b', header: { cwd: root, createdAt: Date.now() - 3600_000 } }
    calls.length = 0
    await memory.emit('session/event', resumedOld, {
      seq: 5,
      time: Date.now(),
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'resumed hello' }] },
    })
    await step(resumedOld)
    await sleep(120)
    assert.equal(registry(resumedOld.id), undefined, 'dsh.mjs 在续接旧会话触发 session/event 时误标为无痕/焚毁！')
    assert.ok(count('/session/start') >= 1, '正常续接旧会话应正常上报')

    // 2) Brand-new session fires session/created -> synchronously blocked before /session/start
    const brandNew = { id: 'session-brand-new-phase-b', header: { cwd: root, createdAt: Date.now() } }
    calls.length = 0
    await memory.emit('session/created', brandNew)
    await sleep(120)
    assert.ok(registry(brandNew.id), 'dsh.mjs 未对真正新建会话执行 autoEnable')
    assert.equal(count('/session/start'), 0, '新建会话 auto=on 未在 /session/start 前同步阻断')

    // Clean up auto=off before disposing
    globalThis.__DSH_INCOGNITO__.map.delete(brandNew.id)
    await cmd.handler({
      commandId: 'test',
      rawInput: 'default auto=off',
      signal: new AbortController().signal,
      agent: { session: { id: 'sess-cfg', header: { cwd: root } }, ctx: autoHost.ctx },
    })
    await autoHost.disposeAll()
  })

  await check('Phase B 问题#1 spool-drain 守卫阻断已焚毁/write=off 会话的残留 spool 上报', async () => {
    const spoolTestDir = await mkdtemp(join(tmpdir(), 'incognito-phaseb-spool-'))
    const prevSpoolFlag = process.env.AGENTMEMORY_CAPTURE_SPOOL
    const prevSpoolDir = process.env.AGENTMEMORY_CAPTURE_SPOOL_DIR
    process.env.AGENTMEMORY_CAPTURE_SPOOL = 'true'
    process.env.AGENTMEMORY_CAPTURE_SPOOL_DIR = spoolTestDir
    try {
      const burnedId = 'session-burned-spool-guard'
      const normalId = 'session-normal-spool-guard'
      globalThis.__DSH_INCOGNITO__.burned.add(burnedId)
      await writeFile(
        join(spoolTestDir, 'local-9.jsonl'),
        [
          JSON.stringify({ v: 1, eventId: 'ev-burned', spooledAt: new Date().toISOString(), body: { sessionId: burnedId, hookType: 'prompt_submit', data: { prompt: 'top-secret' } } }),
          JSON.stringify({ v: 1, eventId: 'ev-normal', spooledAt: new Date().toISOString(), body: { sessionId: normalId, hookType: 'prompt_submit', data: { prompt: 'ok' } } }),
        ].join('\n') + '\n',
        'utf8',
      )
      calls.length = 0
      const memory2 = makeContext({})
      hook.apply(memory2.ctx, { url: 'http://127.0.0.1:9' })
      await sleep(250)
      await memory2.disposeAll()
      const uploadedSessions = calls.map(c => c.body?.sessionId).filter(Boolean)
      assert.equal(uploadedSessions.includes(burnedId), false, 'spool-drain 守卫未能阻断已焚毁会话的 spool 上报！')
      assert.equal(uploadedSessions.includes(normalId), true, 'spool-drain 守卫误拦了正常会话的 spool 上报')
    } finally {
      process.env.AGENTMEMORY_CAPTURE_SPOOL = prevSpoolFlag
      process.env.AGENTMEMORY_CAPTURE_SPOOL_DIR = prevSpoolDir
    }
  })

  await check('Phase B 图二#4 会话焚毁移出 map 后，observe / session-start / session-end / pre-step 仍全部阻断迟到事件', async () => {
    const lateSession = sessionOf('session-burned-late-events')
    // Simulate post-burn state: removed from map, only present in burned Set
    globalThis.__DSH_INCOGNITO__.map.delete(lateSession.id)
    globalThis.__DSH_INCOGNITO__.burned.add(lateSession.id)
    calls.length = 0
    await memory.emit('session/created', lateSession)
    await memory.emit('session/event', lateSession, {
      seq: 1,
      time: Date.now(),
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'late secret after burn' }] },
    })
    const lateDecision = await step(lateSession)
    await memory.emit('session/disposed', lateSession)
    await sleep(150)
    assert.equal(count('/session/start'), 0, '焚毁后迟到事件仍上报了 /session/start')
    assert.equal(count('/observe'), 0, '焚毁后迟到事件仍上报了 /observe')
    assert.equal(count('/context'), 0, '焚毁后迟到事件仍请求了 /context')
    assert.equal(count('/session/end'), 0, '焚毁后迟到事件仍上报了 /session/end')
    assert.equal(lateDecision.messages.length, 1, '焚毁后仍注入了记忆消息')
  })

  await check('Phase B 新会话惰性 /session/start：新建空白会话未开启 auto 时零上报，随后开启无痕再发消息全程零记录', async () => {
    const newSess = sessionOf('session-lazy-new-incog')
    globalThis.__DSH_INCOGNITO__.map.delete(newSess.id)
    globalThis.__DSH_INCOGNITO__.burned.delete(newSess.id)
    calls.length = 0

    // 1) User clicks "New Session" (session/created) and non-chat lifecycle events occur
    await memory.emit('session/created', newSess)
    await memory.emit('session/event', newSess, {
      seq: 1,
      time: Date.now(),
      type: 'command/run',
      data: { name: 'incognito', args: ' on' },
    })
    await sleep(100)
    assert.equal(count('/session/start'), 0, '新建空白会话或 command/run 时不应提前向 AgentMemory 上报 /session/start！')

    // 2) User clicks top-right incognito button on the new session screen BEFORE sending first message
    globalThis.__DSH_INCOGNITO__.map.set(newSess.id, { injectMemory: false, writeMemory: false, burnAfterRead: true })

    // 3) User sends "你好", assistant replies, step runs, session closes
    await memory.emit('session/event', newSess, {
      seq: 2,
      time: Date.now(),
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '你好' }] },
    })
    await memory.emit('session/event', newSess, {
      seq: 3,
      time: Date.now(),
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '你好！' }] } },
    })
    const dec = await step(newSess)
    await memory.emit('session/disposed', newSess)
    await sleep(150)

    assert.equal(count('/session/start'), 0, '新会话开无痕后仍上报了 /session/start')
    assert.equal(count('/observe'), 0, '新会话开无痕后仍上报了 /observe')
    assert.equal(count('/context'), 0, '新会话开无痕后仍请求了 /context')
    assert.equal(count('/session/end'), 0, '新会话开无痕后仍上报了 /session/end')
    assert.equal(dec.messages.length, 1, '新会话开无痕后仍注入了记忆消息')
    globalThis.__DSH_INCOGNITO__.map.delete(newSess.id)
  })

  await check('Phase B 第 10 守卫 workspace/session-archived：结束正常会话（含跨重启会话且不重复上报），拦截无痕与已焚毁会话', async () => {
    // 1) Normal started session in `states`: archive sends /session/end once, later session/disposed does NOT double-post
    const normalArch = sessionOf('session-archive-normal-started')
    globalThis.__DSH_INCOGNITO__.map.delete(normalArch.id)
    globalThis.__DSH_INCOGNITO__.burned.delete(normalArch.id)
    calls.length = 0
    await memory.emit('session/created', normalArch)
    await memory.emit('session/event', normalArch, {
      seq: 1,
      time: Date.now(),
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'normal archive test' }] },
    })
    await sleep(100)
    assert.equal(count('/session/start'), 1)
    await memory.emit('workspace/session-archived', { sessionId: normalArch.id })
    await sleep(100)
    assert.equal(count('/session/end'), 1, '正常已开始会话归档时未上报 /session/end')
    await memory.emit('session/disposed', normalArch)
    await sleep(100)
    assert.equal(count('/session/end'), 1, '归档后再次 session/disposed 不应重复上报 /session/end')

    // 2) Normal unstarted session in `states`: archive does NOT send /session/end
    const normalUnstarted = sessionOf('session-archive-normal-unstarted')
    calls.length = 0
    await memory.emit('session/created', normalUnstarted)
    await memory.emit('workspace/session-archived', { sessionId: normalUnstarted.id })
    await sleep(100)
    assert.equal(count('/session/end'), 0, '从未开始聊天的新会话归档不应上报 /session/end')

    // 3) Prior-run normal session (not in `states`): archive posts /session/end directly
    const priorRunId = 'session-archive-prior-run'
    calls.length = 0
    await memory.emit('workspace/session-archived', { sessionId: priorRunId })
    await sleep(100)
    assert.equal(count('/session/end'), 1, '跨重启旧会话（不在 states 中）归档时应上报 /session/end')

    // 4) Incognito (writeMemory=false) session: archive blocked
    const incogArchId = 'session-archive-incognito'
    globalThis.__DSH_INCOGNITO__.map.set(incogArchId, { injectMemory: false, writeMemory: false, burnAfterRead: true })
    calls.length = 0
    await memory.emit('workspace/session-archived', { sessionId: incogArchId })
    await sleep(100)
    assert.equal(count('/session/end'), 0, '无痕会话归档时不应上报 /session/end')
    globalThis.__DSH_INCOGNITO__.map.delete(incogArchId)

    // 5) Burned session: archive blocked
    const burnedArchId = 'session-archive-burned'
    globalThis.__DSH_INCOGNITO__.burned.add(burnedArchId)
    calls.length = 0
    await memory.emit('workspace/session-archived', { sessionId: burnedArchId })
    await sleep(100)
    assert.equal(count('/session/end'), 0, '已焚毁会话归档时不应上报 /session/end')
    globalThis.__DSH_INCOGNITO__.burned.delete(burnedArchId)

    // 6) Handshake active set records session-archived
    const active = globalThis.__DSH_INCOGNITO_HOOK__?.active
    assert.ok(active instanceof Set && active.has('session-archived'), '运行时握手未记录 session-archived 守卫')
  })

  // --- P1-5 Phase B v2 tests: upgrade temp copy of real dsh.mjs & verify queued races + archive dedup ---
  const v2HookFile = join(root, 'dsh-v2-upgraded.mjs')
  await copyFile(hookPath, v2HookFile)

  await check('Phase B P1-5 从 0d7a5fd 真实 dsh.mjs 增量升级至 v2 守卫且二次执行幂等', async () => {
    const firstOut = execFileSync(process.execPath, [join(packageRoot, 'scripts', 'patch-agentmemory.mjs'), '--file', v2HookFile], {
      encoding: 'utf8',
    })
    const upgradedSrc = await readFile(v2HookFile, 'utf8')
    assert.ok(upgradedSrc.includes(NEW_HOOK_MARKERS.handshake), 'v2 升级后缺少 Runtime handshake (v2) 标记')
    assert.ok(upgradedSrc.includes(NEW_HOOK_MARKERS.observe), 'v2 升级后缺少 observe queue-checked 标记')
    assert.ok(upgradedSrc.includes(NEW_HOOK_MARKERS.sessionStart), 'v2 升级后缺少 session-start queue-checked 标记')
    assert.ok(upgradedSrc.includes(NEW_HOOK_MARKERS.preStep), 'v2 升级后缺少 pre-step post-await 标记')
    assert.ok(upgradedSrc.includes(NEW_HOOK_MARKERS.sessionArchived), 'v2 升级后缺少 session-archived deduped 标记')

    const checkOut = execFileSync(process.execPath, [join(packageRoot, 'scripts', 'patch-agentmemory.mjs'), '--check', '--file', v2HookFile], {
      encoding: 'utf8',
    })
    assert.match(checkOut, /结论：守卫齐全/u, `v2 --check 未报告守卫齐全：\n${checkOut}`)
    const okCount = checkOut.split('\n').filter(line => line.includes('✔')).length
    assert.equal(okCount, 10, `v2 --check 应有 10 处 ✔，实际 ${okCount}：\n${checkOut}`)

    const secondOut = execFileSync(process.execPath, [join(packageRoot, 'scripts', 'patch-agentmemory.mjs'), '--file', v2HookFile], {
      encoding: 'utf8',
    })
    assert.match(secondOut, /无需改动/u, `v2 二次运行应幂等输出无需改动，实际：${secondOut}\n（首次：${firstOut}）`)
  })

  const v2Hook = await import(pathToFileURL(v2HookFile).href)
  const v2Calls = []
  let v2FetchOverride = null
  const prevFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    if (typeof v2FetchOverride === 'function') return v2FetchOverride(url, init)
    const body = init?.body ? JSON.parse(init.body) : undefined
    v2Calls.push({ url: String(url), body })
    const payload = String(url).endsWith('/context') ? { context: 'V2 SAVED MEMORY' } : {}
    return { ok: true, status: 200, json: async () => payload }
  }
  const memoryV2 = makeContext({})
  v2Hook.apply(memoryV2.ctx, { url: 'http://127.0.0.1:9' })
  await sleep(60)
  const v2Paths = () => v2Calls.map(call => call.url.replace(/^.*\/agentmemory/u, ''))
  const v2Count = suffix => v2Paths().filter(path => path === suffix).length

  try {
    await check('Phase B P2-1 handshake v2 加载即就绪：未触发任何会话结束前 status json 即报告 hook.live=true & hook.complete=true', async () => {
      const hs = globalThis.__DSH_INCOGNITO_HOOK__
      assert.equal(hs?.version, 2, `期望握手 version===2，实际 ${hs?.version}`)
      assert.ok(hs?.guards instanceof Set, 'v2 握手应导出静态 guards Set')
      for (const guard of ['observe', 'session-start', 'session-end', 'pre-step', 'session-created', 'pre-step-start', 'spool-drain', 'session-archived']) {
        assert.ok(hs.guards.has(guard), `v2 静态 guards 缺少 ${guard}`)
      }
      const hsHost = makeContext(services)
      plugin.apply(hsHost.ctx)
      await sleep(50)
      try {
        const hsCmd = hsHost.commands.get('incognito')
        const stRes = await hsCmd.handler({
          commandId: 'test',
          rawInput: 'status json',
          signal: new AbortController().signal,
          agent: { session: { id: 'sess-v2-hs-check', header: { cwd: root } }, ctx: hsHost.ctx },
        })
        const stData = JSON.parse(stRes.text)
        assert.equal(stData.hook?.live, true, '加载 v2 钩子后 status json 应立即报告 hook.live=true')
        assert.equal(stData.hook?.complete, true, '加载 v2 钩子后未结束任何会话前 status json 应立即报告 hook.complete=true')
      } finally {
        await hsHost.disposeAll()
      }
    })

    await check('Phase B P1-5 异步队列竞态：排队的 ensureStarted()/observe() 与 pre-step await 后重检开关，防止泄漏与误写 spool', async () => {
      // 1) Synchronous toggle BEFORE microtask queue drains: neither /session/start nor /observe leaks
      const raceSync = sessionOf('session-v2-race-sync')
      globalThis.__DSH_INCOGNITO__.map.delete(raceSync.id)
      globalThis.__DSH_INCOGNITO__.burned.delete(raceSync.id)
      v2Calls.length = 0
      await memoryV2.emit('session/created', raceSync)
      // Emit user/message while NOT incognito, then immediately flip writeMemory=false synchronously before microtasks flush!
      const eventHandlers = memoryV2.handlers.get('session/event') ?? []
      for (const h of eventHandlers) {
        h(raceSync, {
          seq: 1,
          time: Date.now(),
          type: 'user/message',
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'queued-before-incognito' }] },
        })
      }
      globalThis.__DSH_INCOGNITO__.map.set(raceSync.id, { injectMemory: false, writeMemory: false, burnAfterRead: true })
      await sleep(120)
      assert.equal(v2Count('/session/start'), 0, '排队的 ensureStarted() 未在回调内重检 writeMemory===false，泄漏了 /session/start！')
      assert.equal(v2Count('/observe'), 0, '排队的 observe() 未在回调内重检 writeMemory===false，泄漏了 /observe！')
      globalThis.__DSH_INCOGNITO__.map.delete(raceSync.id)

      // 2) Queued observe #2 behind an in-flight slow request #1, plus in-flight #1 retry does NOT write to spool once write=off
      const raceSpoolDir = await mkdtemp(join(tmpdir(), 'incognito-v2-race-spool-'))
      const savedSpoolFlag = process.env.AGENTMEMORY_CAPTURE_SPOOL
      const savedSpoolDir = process.env.AGENTMEMORY_CAPTURE_SPOOL_DIR
      process.env.AGENTMEMORY_CAPTURE_SPOOL = 'true'
      process.env.AGENTMEMORY_CAPTURE_SPOOL_DIR = raceSpoolDir
      const raceInFlight = sessionOf('session-v2-race-inflight')
      v2Calls.length = 0
      let releaseFirstObserve
      const firstObserveStarted = new Promise(resolve => {
        v2FetchOverride = async (url, init) => {
          const body = init?.body ? JSON.parse(init.body) : undefined
          v2Calls.push({ url: String(url), body })
          if (String(url).endsWith('/observe') && body?.data?.prompt === 'first-inflight') {
            resolve()
            await new Promise(done => { releaseFirstObserve = done })
            // Return 503 -> "retry" outcome; writeMemory is now false so dsh.mjs must NOT appendSpool!
            return { ok: false, status: 503, json: async () => ({}) }
          }
          return { ok: true, status: 200, json: async () => ({}) }
        }
      })
      try {
        await memoryV2.emit('session/created', raceInFlight)
        await memoryV2.emit('session/event', raceInFlight, {
          seq: 1,
          time: Date.now(),
          type: 'user/message',
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'first-inflight' }] },
        })
        await firstObserveStarted
        // Queue a second observe behind #1 while still normal
        await memoryV2.emit('session/event', raceInFlight, {
          seq: 2,
          time: Date.now(),
          type: 'user/message',
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'second-queued-secret' }] },
        })
        // Now enable incognito writeMemory=false BEFORE #1 finishes and BEFORE #2 runs
        globalThis.__DSH_INCOGNITO__.map.set(raceInFlight.id, { injectMemory: false, writeMemory: false, burnAfterRead: true })
        releaseFirstObserve()
        await sleep(140)

        const secondLeaked = v2Calls.some(c => c.body?.data?.prompt === 'second-queued-secret')
        assert.equal(secondLeaked, false, '排在队尾的 observe() 未重检 writeMemory===false，泄漏了 second-queued-secret！')
        const spoolFiles = await readdir(raceSpoolDir)
        for (const f of spoolFiles) {
          if (!f.endsWith('.jsonl')) continue
          const txt = await readFile(join(raceSpoolDir, f), 'utf8')
          assert.equal(txt.includes(raceInFlight.id), false, '在途 /observe 返回 retry 且已切 write=off 时不应写入 spool！')
        }
      } finally {
        v2FetchOverride = null
        process.env.AGENTMEMORY_CAPTURE_SPOOL = savedSpoolFlag
        process.env.AGENTMEMORY_CAPTURE_SPOOL_DIR = savedSpoolDir
        globalThis.__DSH_INCOGNITO__.map.delete(raceInFlight.id)
        await rm(raceSpoolDir, { recursive: true, force: true }).catch(() => {})
      }

      // 3) pre-step post-await re-check: switching injectMemory=false while awaiting /context suppresses injection
      const racePreStep = sessionOf('session-v2-race-prestep')
      globalThis.__DSH_INCOGNITO__.map.delete(racePreStep.id)
      v2Calls.length = 0
      v2FetchOverride = async (url, init) => {
        const body = init?.body ? JSON.parse(init.body) : undefined
        v2Calls.push({ url: String(url), body })
        if (String(url).endsWith('/context')) {
          globalThis.__DSH_INCOGNITO__.map.set(racePreStep.id, { injectMemory: false, writeMemory: false, burnAfterRead: false })
          return { ok: true, status: 200, json: async () => ({ context: 'SHOULD NOT INJECT' }) }
        }
        return { ok: true, status: 200, json: async () => ({}) }
      }
      try {
        await memoryV2.emit('session/created', racePreStep)
        const dec = await memoryV2.emit(
          'agent/pre-step',
          { agent: { session: racePreStep }, signal: new AbortController().signal },
          async () => ({ kind: 'enter', messages: [{ id: 'm0', role: 'user', content: [{ type: 'text', text: 'hi' }] }] }),
        )
        assert.equal(dec.messages.length, 1, 'pre-step 在 await /context 期间切换 inject=off 后仍注入了记忆！')
      } finally {
        v2FetchOverride = null
        globalThis.__DSH_INCOGNITO__.map.delete(racePreStep.id)
      }
    })

    await check('Phase B P1-5 workspace/session-archived 去重：dispose 后归档与重复归档不重复发 /session/end，跨重启首次归档仍上报一次', async () => {
      // 1) Started normal session: session/disposed sends /session/end once, later workspace/session-archived does NOT duplicate
      const dispThenArch = sessionOf('session-v2-dispose-then-archive')
      globalThis.__DSH_INCOGNITO__.map.delete(dispThenArch.id)
      globalThis.__DSH_INCOGNITO__.burned.delete(dispThenArch.id)
      v2Calls.length = 0
      await memoryV2.emit('session/created', dispThenArch)
      await memoryV2.emit('session/event', dispThenArch, {
        seq: 1,
        time: Date.now(),
        type: 'user/message',
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] },
      })
      await sleep(100)
      await memoryV2.emit('session/disposed', dispThenArch)
      await sleep(100)
      assert.equal(v2Count('/session/end'), 1, 'session/disposed 未上报 /session/end')
      await memoryV2.emit('workspace/session-archived', { sessionId: dispThenArch.id })
      await sleep(100)
      assert.equal(v2Count('/session/end'), 1, 'session/disposed 后再触发 workspace/session-archived 重复上报了 /session/end！')

      // 2) Cross-restart normal session (not in states): first archive sends /session/end once, second archive does NOT duplicate
      const crossRestartId = 'session-v2-cross-restart-archive'
      v2Calls.length = 0
      await memoryV2.emit('workspace/session-archived', { sessionId: crossRestartId })
      await sleep(100)
      assert.equal(v2Count('/session/end'), 1, '跨重启正常会话首次归档未上报 /session/end')
      await memoryV2.emit('workspace/session-archived', { sessionId: crossRestartId })
      await sleep(100)
      assert.equal(v2Count('/session/end'), 1, '跨重启正常会话重复归档重复上报了 /session/end！')

      // 3) Network error on cross-restart archive does not cause unhandledRejection
      let unhandled = null
      const onUnhandled = err => { unhandled = err }
      process.once('unhandledRejection', onUnhandled)
      v2FetchOverride = async () => { throw new Error('simulated network down') }
      try {
        await memoryV2.emit('workspace/session-archived', { sessionId: 'session-v2-archive-net-err' })
        await sleep(100)
        assert.equal(unhandled, null, `workspace/session-archived 网络异常触发了 unhandledRejection: ${unhandled}`)
      } finally {
        v2FetchOverride = null
        process.removeListener('unhandledRejection', onUnhandled)
      }
    })

    await check('中途切无痕并焚毁/归档已启动会话：必须补发 /session/end（纯无痕仍零上报）', async () => {
      // 1) Normal session starts -> mid-session incognito + burned -> disposed MUST send /session/end
      const midIncog = sessionOf('session-v2-mid-incog-dispose')
      globalThis.__DSH_INCOGNITO__.map.delete(midIncog.id)
      globalThis.__DSH_INCOGNITO__.burned.delete(midIncog.id)
      v2Calls.length = 0
      await memoryV2.emit('session/created', midIncog)
      await memoryV2.emit('session/event', midIncog, {
        seq: 1,
        time: Date.now(),
        type: 'user/message',
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'normal first' }] },
      })
      await sleep(100)
      assert.equal(v2Count('/session/start'), 1, '普通会话首条消息应触发 /session/start')
      globalThis.__DSH_INCOGNITO__.map.set(midIncog.id, { injectMemory: false, writeMemory: false, burnAfterRead: true })
      globalThis.__DSH_INCOGNITO__.burned.add(midIncog.id)
      await memoryV2.emit('session/disposed', midIncog)
      await sleep(100)
      assert.equal(v2Count('/session/end'), 1, '已启动会话中途切无痕并焚毁时必须补发 /session/end，否则会永久卡在进行中')
      globalThis.__DSH_INCOGNITO__.map.delete(midIncog.id)
      globalThis.__DSH_INCOGNITO__.burned.delete(midIncog.id)

      // 2) Normal session starts -> mid-session incognito -> archived MUST send /session/end
      const midArch = sessionOf('session-v2-mid-incog-archive')
      globalThis.__DSH_INCOGNITO__.map.delete(midArch.id)
      globalThis.__DSH_INCOGNITO__.burned.delete(midArch.id)
      v2Calls.length = 0
      await memoryV2.emit('session/created', midArch)
      await memoryV2.emit('session/event', midArch, {
        seq: 1,
        time: Date.now(),
        type: 'user/message',
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'normal before archive' }] },
      })
      await sleep(100)
      globalThis.__DSH_INCOGNITO__.map.set(midArch.id, { injectMemory: false, writeMemory: false, burnAfterRead: true })
      await memoryV2.emit('workspace/session-archived', { sessionId: midArch.id })
      await sleep(100)
      assert.equal(v2Count('/session/end'), 1, '已启动会话中途切无痕后归档时必须补发 /session/end')
      globalThis.__DSH_INCOGNITO__.map.delete(midArch.id)

      // 3) Pure incognito session from start -> disposed & archived MUST NOT send /session/end
      const pureIncog = sessionOf('session-v2-pure-incog-end')
      globalThis.__DSH_INCOGNITO__.map.set(pureIncog.id, { injectMemory: false, writeMemory: false, burnAfterRead: true })
      v2Calls.length = 0
      await memoryV2.emit('session/created', pureIncog)
      await memoryV2.emit('session/event', pureIncog, {
        seq: 1,
        time: Date.now(),
        type: 'user/message',
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'secret' }] },
      })
      await sleep(100)
      await memoryV2.emit('session/disposed', pureIncog)
      await memoryV2.emit('workspace/session-archived', { sessionId: pureIncog.id })
      await sleep(100)
      assert.equal(v2Count('/session/start'), 0, '纯无痕会话不应发 /session/start')
      assert.equal(v2Count('/session/end'), 0, '纯无痕会话销毁/归档不应发 /session/end')
      globalThis.__DSH_INCOGNITO__.map.delete(pureIncog.id)
    })
  } finally {
    globalThis.fetch = prevFetch
    await memoryV2.disposeAll()
  }

  await memory.disposeAll()
} else {
  results.push('  SKIP  Phase B（未提供 AGENTMEMORY_HOOK 路径或未打补丁）')
}

// ---------------------------------------------------------------------------

console.log(`\ndsh-incognito 自测 @ ${root}\n`)
console.log(results.join('\n'))
console.log(`\n结果：${results.filter(line => line.includes('PASS')).length} 通过 / ${failures} 失败\n`)
process.exitCode = failures === 0 ? 0 : 1
