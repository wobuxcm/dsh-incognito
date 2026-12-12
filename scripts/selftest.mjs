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
import { execFileSync, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { zstdCompressSync } from 'node:zlib'

const packageRoot = fileURLToPath(new URL('..', import.meta.url))
const root = await mkdtemp(join(tmpdir(), 'incognito-selftest-'))

process.env.DSH_HOME = root
process.env.AGENTMEMORY_CAPTURE_SPOOL = 'false'
process.env.AGENTMEMORY_CAPTURE_SPOOL_DIR = join(root, 'spool')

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

await check('N2 旧版补丁（含旧 inline autoEnable）可增量升级补齐 8 处守卫且移除旧 autoEnable', async () => {
  const simFile = join(root, 'sim-old-patched-dsh.mjs')
  const oldPatched = [
    'export function apply(ctx) {',
    '\t// [dsh-incognito] Shared per-session switch state, written by the dsh-incognito bundle.',
    '\tconst incognitoOf = (id) => undefined;',
    '\tasync function post(path, body, signal) {',
    '\t\treturn { status: 200, body: {} };',
    '\t}',
    '\tfunction sessionState(session) {',
    '\t\tconst current = {};',
    '\t\t\t// [dsh-incognito] A memory-write-off session never registers on the daemon.',
    '\t\t\tif (globalThis.__DSH_INCOGNITO__?.autoEnable === true && session?.id && globalThis.__DSH_INCOGNITO__.map instanceof Map && !globalThis.__DSH_INCOGNITO__.map.has(session.id)) { const dm = globalThis.__DSH_INCOGNITO__.defaultMode; globalThis.__DSH_INCOGNITO__.map.set(session.id, { injectMemory: Boolean(dm?.injectMemory), writeMemory: Boolean(dm?.writeMemory), burnAfterRead: dm?.burnAfterRead !== false, since: Date.now() }); }',
    '\t\t\tif (incognitoOf(session.id)?.writeMemory !== false) enqueue(current, async () => {});',
    '\t}',
    '\tfunction observe(session, state, event, hookType, data) {',
    '\t\t// [dsh-incognito] Memory-write-off sessions report nothing, before any spool write.',
    '\t\tif (incognitoOf(session.id)?.writeMemory === false) return;',
    '\t}',
    '\tfunction finish(id, state) {',
    '\t\t// [dsh-incognito] A memory-write-off session never reports its end.',
    '\t\tif (incognitoOf(id)?.writeMemory !== false) enqueue(state, () => post("/session/end", { sessionId: id }));',
    '\t}',
    '\tctx.on("session/created", sessionState);',
    '\tctx.on("agent/pre-step", async ({ agent, signal }, next) => {',
    '\t\t// [dsh-incognito] Memory-in-off sessions receive no saved-memory context.',
    '\t\tif (incognitoOf(agent?.session?.id)?.injectMemory === false) return next();',
    '\t\tconst decision = await next();',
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
  assert.match(upgraded, /\/\/ \[dsh-incognito\] Runtime handshake/u)
  assert.match(upgraded, /\/\/ \[dsh-incognito\] Auto-enable only on genuinely new session creation/u)
  assert.match(upgraded, /\/\/ \[dsh-incognito\] Never drain spooled records/u)
  assert.equal(upgraded.includes('globalThis.__DSH_INCOGNITO__?.autoEnable === true'), false, '旧版 sessionState 内联 autoEnable 未清除')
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
    assert.deepEqual(deletedIndexIds, [burnId], '未调用可选 sessionQuery.deleteSession')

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

  await memory.disposeAll()
} else {
  results.push('  SKIP  Phase B（未提供 AGENTMEMORY_HOOK 路径或未打补丁）')
}

// ---------------------------------------------------------------------------

console.log(`\ndsh-incognito 自测 @ ${root}\n`)
console.log(results.join('\n'))
console.log(`\n结果：${results.filter(line => line.includes('PASS')).length} 通过 / ${failures} 失败\n`)
process.exitCode = failures === 0 ? 0 : 1
