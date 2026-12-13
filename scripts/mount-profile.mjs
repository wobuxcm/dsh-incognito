#!/usr/bin/env node
/**
 * Mount (or unmount) this bundle into a DSH profile directly without requiring
 * a package manager install.
 *
 * The script copies only allowlisted package files (from `package.json`'s
 * `files` field plus `package.json` itself) into the profile's `node_modules`
 * via atomic staging, registers the dependency in `package.json` atomically,
 * and adds it to the profile's bundle list so its `cordis.patch.yml` supplies
 * the plugin row.
 *
 * Usage:
 *   node scripts/mount-profile.mjs            mount (idempotent)
 *   node scripts/mount-profile.mjs --force    re-sync latest source into profile
 *   node scripts/mount-profile.mjs --status   report current mount state
 *   node scripts/mount-profile.mjs --unmount  revert every change
 *   node scripts/mount-profile.mjs --help     show usage and exit
 */

import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PACKAGE = 'dsh-incognito'
const RETRYABLE_FS_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])
const self = resolve(fileURLToPath(new URL('..', import.meta.url)))

function printUsage(write = console.log) {
  write([
    'Usage:',
    '  node scripts/mount-profile.mjs            挂载插件到 DSH profile（幂等）',
    '  node scripts/mount-profile.mjs --force    强制重新同步最新源码到已挂载目录',
    '  node scripts/mount-profile.mjs --status   查看当前挂载状态',
    '  node scripts/mount-profile.mjs --unmount  从 profile 卸载并备份原目录',
    '  node scripts/mount-profile.mjs --help     显示帮助信息并退出（同 -h）',
    '',
    'Options:',
    '  --force          仅可与默认挂载模式组合，不可与 --status / --unmount / --help 同用',
    '  --status         只读查看挂载状态（与 --unmount / --help / --force 互斥）',
    '  --unmount        从清单移除并移出挂载目录（与 --status / --help / --force 互斥）',
    '  -h, --help       打印用法并退出（退出码 0，不触碰文件系统）',
    '',
    'Environment:',
    '  DSH_PROFILE_DIR  直接指定目标 profile 目录（优先）',
    '  DSH_HOME         DSH 主目录（默认 ~/.dsh）',
    '  DSH_PROFILE      profile 名称（默认 desktop）',
  ].join('\n'))
}

function parseArgs(argv) {
  const flags = new Set()
  const unknown = []
  for (const arg of argv) {
    if (arg === '-h' || arg === '--help') flags.add('help')
    else if (arg === '--force') flags.add('force')
    else if (arg === '--status') flags.add('status')
    else if (arg === '--unmount') flags.add('unmount')
    else unknown.push(arg)
  }
  if (unknown.length > 0) {
    return { error: `未知参数：${unknown.join(', ')}` }
  }
  const modes = ['help', 'status', 'unmount'].filter(m => flags.has(m))
  if (modes.length > 1) {
    return { error: `参数互斥：不能同时指定 ${modes.map(m => `--${m}`).join('、')}` }
  }
  const mode = modes[0] ?? 'mount'
  const force = flags.has('force')
  if (force && mode !== 'mount') {
    return { error: `参数冲突：--force 仅能用于默认挂载模式，不能与 --${mode} 同用` }
  }
  return { mode, force }
}

function profileDir() {
  const explicit = process.env.DSH_PROFILE_DIR
  if (explicit && explicit.trim()) return resolve(explicit.trim())
  const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  const profile = process.env.DSH_PROFILE?.trim() || 'desktop'
  return resolve(join(home, 'profiles', profile))
}

function sleep(ms) {
  return new Promise(resolveTimer => setTimeout(resolveTimer, ms))
}

async function renameWithRetry(from, to, { retries = 5, baseDelayMs = 60 } = {}) {
  let lastError
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      lastError = error
      if (!RETRYABLE_FS_CODES.has(error?.code) || attempt === retries) {
        throw error
      }
      await sleep(baseDelayMs * (attempt + 1))
    }
  }
  throw lastError
}

function wrapLockError(error, actionDesc, targetPath) {
  if (RETRYABLE_FS_CODES.has(error?.code)) {
    const hint = process.platform === 'win32'
      ? '目标文件或目录可能正被运行中的 DSH 进程或安全软件占用，请先完全关闭 DSH（含托盘/后台进程）后再重试。'
      : '目标文件或目录权限不足或正被其他进程占用，请先完全关闭 DSH 后再重试。'
    const wrapped = new Error(`${actionDesc}失败（${error.code}）：${targetPath}\n${hint}`, { cause: error })
    wrapped.code = error.code
    return wrapped
  }
  return error
}

async function atomicWriteFile(filePath, content) {
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  try {
    await writeFile(tmpPath, content, 'utf8')
    await renameWithRetry(tmpPath, filePath)
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {})
    throw wrapLockError(error, '原子写入文件', filePath)
  }
}

function shouldSkipPath(relPosix) {
  const parts = relPosix.split('/').filter(Boolean)
  for (const part of parts) {
    if (part === 'node_modules' || part === '.git') return true
    if (/\.bak(?:[-.].*)?$/iu.test(part)) return true
    if (/\.tmp(?:-.*)?$/iu.test(part)) return true
  }
  return false
}

function globSegmentToRegex(segment) {
  const escaped = segment.replace(/[.+^${}()|[\]\\]/gu, '\\$&')
  const pattern = escaped.replaceAll('*', '[^/]*').replaceAll('?', '[^/]')
  return new RegExp(`^${pattern}$`, 'u')
}

async function expandGlobSegments(rootDir, relDir, segments, idx, out) {
  if (idx >= segments.length) {
    if (relDir && !shouldSkipPath(relDir)) out.push(relDir)
    return
  }
  const seg = segments[idx]
  if (seg === '**') {
    await expandGlobSegments(rootDir, relDir, segments, idx + 1, out)
    const absDir = relDir ? join(rootDir, relDir) : rootDir
    let entries
    try {
      entries = await readdir(absDir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const nextRel = relDir ? `${relDir}/${entry.name}` : entry.name
      if (shouldSkipPath(nextRel)) continue
      if (entry.isDirectory()) {
        await expandGlobSegments(rootDir, nextRel, segments, idx, out)
      }
    }
    return
  }
  if (!seg.includes('*') && !seg.includes('?')) {
    const nextRel = relDir ? `${relDir}/${seg}` : seg
    if (shouldSkipPath(nextRel)) return
    const absNext = join(rootDir, nextRel)
    let info
    try {
      info = await stat(absNext)
    } catch {
      return
    }
    if (idx === segments.length - 1) {
      out.push(nextRel)
    } else if (info.isDirectory()) {
      await expandGlobSegments(rootDir, nextRel, segments, idx + 1, out)
    }
    return
  }
  const absDir = relDir ? join(rootDir, relDir) : rootDir
  let entries
  try {
    entries = await readdir(absDir, { withFileTypes: true })
  } catch {
    return
  }
  const matcher = globSegmentToRegex(seg)
  for (const entry of entries) {
    if (!matcher.test(entry.name)) continue
    const nextRel = relDir ? `${relDir}/${entry.name}` : entry.name
    if (shouldSkipPath(nextRel)) continue
    if (idx === segments.length - 1) {
      out.push(nextRel)
    } else if (entry.isDirectory()) {
      await expandGlobSegments(rootDir, nextRel, segments, idx + 1, out)
    }
  }
}

async function resolveAllowlistedEntries(rootDir) {
  const pkgRaw = await readFile(join(rootDir, 'package.json'), 'utf8')
  const pkg = JSON.parse(pkgRaw)
  if (!Array.isArray(pkg.files) || pkg.files.length === 0) {
    throw new Error('源包 package.json 缺少有效的 files 白名单数组，已取消挂载。')
  }

  const rawEntries = ['package.json', ...pkg.files]
  const resolved = new Set()

  for (const rawEntry of rawEntries) {
    const normalized = String(rawEntry ?? '')
      .trim()
      .replaceAll('\\', '/')
      .replace(/^\.\//u, '')
      .replace(/\/+$/u, '')
    if (!normalized || normalized.startsWith('!')) continue
    const segments = normalized.split('/').filter(Boolean)
    if (isAbsolute(normalized) || segments.includes('..')) {
      throw new Error(`源包 files 白名单包含非法路径：${rawEntry}`)
    }
    if (!normalized.includes('*') && !normalized.includes('?')) {
      if (shouldSkipPath(normalized)) continue
      const absPath = join(rootDir, normalized)
      try {
        await stat(absPath)
      } catch {
        throw new Error(`源包 files 白名单条目不存在：${normalized}`)
      }
      resolved.add(normalized)
      continue
    }
    const matches = []
    await expandGlobSegments(rootDir, '', segments, 0, matches)
    for (const match of matches) resolved.add(match)
  }

  return [...resolved]
}

async function copyAllowlistedPackage(rootDir, stagingDir) {
  const entries = await resolveAllowlistedEntries(rootDir)
  await mkdir(stagingDir, { recursive: true })
  for (const rel of entries) {
    if (shouldSkipPath(rel)) continue
    const src = join(rootDir, rel)
    const dst = join(stagingDir, rel)
    await mkdir(dirname(dst), { recursive: true })
    await cp(src, dst, {
      recursive: true,
      filter: source => {
        const relPath = relative(rootDir, source).replaceAll('\\', '/')
        if (!relPath) return true
        return !shouldSkipPath(relPath)
      },
    })
  }
}

const profile = profileDir()
const manifestPath = join(profile, 'package.json')
const manifestBackup = `${manifestPath}.bak-incognito`
const target = join(profile, 'node_modules', PACKAGE)
const dependencySpec = `file:${self.replaceAll('\\', '/').replace(/\/$/u, '')}`

async function readManifest() {
  return JSON.parse(await readFile(manifestPath, 'utf8'))
}

async function exists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

async function status() {
  const manifest = await readManifest()
  console.log(`profile      ${profile}`)
  console.log(`dependency   ${manifest.dependencies?.[PACKAGE] ?? '(missing)'}`)
  console.log(`bundle list  ${(manifest.dsh?.profile?.bundles ?? []).includes(PACKAGE) ? 'yes' : 'no'}`)
  console.log(`node_modules ${(await exists(target)) ? 'yes' : 'no'}`)
  console.log(`manifest bak ${(await exists(manifestBackup)) ? 'yes' : 'no'}`)
}

async function mount(force) {
  const norm = p => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p))
  if (norm(self) === norm(target)) {
    throw new Error(`禁止在已挂载目标目录内直接运行 mount-profile.mjs：${target}`)
  }

  const manifest = await readManifest()
  manifest.dependencies ??= {}
  manifest.dsh ??= {}
  manifest.dsh.profile ??= {}
  manifest.dsh.profile.bundles ??= []

  const alreadyMounted = manifest.dependencies[PACKAGE] === dependencySpec
    && manifest.dsh.profile.bundles.includes(PACKAGE)
    && await exists(join(target, 'package.json'))

  if (alreadyMounted && !force) {
    console.log(`已是挂载状态：${target}`)
    console.log('要同步最新源码用 --force。')
    return
  }

  if (!(await exists(manifestBackup))) {
    await atomicWriteFile(manifestBackup, await readFile(manifestPath, 'utf8'))
    console.log(`已备份清单：${manifestBackup}`)
  }

  await mkdir(dirname(target), { recursive: true })
  const staging = `${target}.staging-${process.pid}`
  await rm(staging, { recursive: true, force: true })
  try {
    await copyAllowlistedPackage(self, staging)
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => {})
    throw error
  }
  if (!(await exists(join(staging, 'package.json')))) {
    await rm(staging, { recursive: true, force: true })
    throw new Error('暂存副本缺少 package.json，已取消挂载。')
  }

  const retired = `${target}.bak-incognito`
  let movedOld = false
  try {
    if (await exists(target)) {
      try {
        await rm(retired, { recursive: true, force: true, maxRetries: 4, retryDelay: 80 })
      } catch (error) {
        throw wrapLockError(error, '清理旧备份目录', retired)
      }
      try {
        await renameWithRetry(target, retired)
      } catch (error) {
        throw wrapLockError(error, '移出旧挂载目录', target)
      }
      movedOld = true
      console.log(`旧副本移到：${retired}`)
    } else {
      console.log('目录里还没有副本，直接写入。')
    }
    try {
      await renameWithRetry(staging, target)
    } catch (error) {
      throw wrapLockError(error, '写入新挂载目录', target)
    }
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => {})
    if (movedOld && !(await exists(target)) && (await exists(retired))) {
      await renameWithRetry(retired, target).catch(() => {})
    }
    throw error
  }
  console.log(`已复制包：${target}`)

  manifest.dependencies[PACKAGE] = dependencySpec
  if (!manifest.dsh.profile.bundles.includes(PACKAGE)) manifest.dsh.profile.bundles.push(PACKAGE)
  await atomicWriteFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  console.log(`已登记依赖与 bundle：${dependencySpec}`)
  console.log('重启 DSH 进程后生效。')
}

async function unmount() {
  const manifest = await readManifest()
  if (manifest.dependencies && PACKAGE in manifest.dependencies) {
    delete manifest.dependencies[PACKAGE]
  }
  if (Array.isArray(manifest.dsh?.profile?.bundles)) {
    manifest.dsh.profile.bundles = manifest.dsh.profile.bundles.filter(name => name !== PACKAGE)
  }
  await atomicWriteFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  console.log(`已按字段从清单移除 ${PACKAGE}（不影响之后安装的其他插件）：${manifestPath}`)

  if (await exists(target)) {
    const retired = `${target}.bak-incognito`
    try {
      await rm(retired, { recursive: true, force: true, maxRetries: 4, retryDelay: 80 })
    } catch (error) {
      throw wrapLockError(error, '清理旧备份目录', retired)
    }
    try {
      await renameWithRetry(target, retired)
    } catch (error) {
      throw wrapLockError(error, '移出已挂载目录', target)
    }
    console.log(`已将包目录移至备份：${retired}`)
  } else {
    console.log(`包目录本就不存在，无需移除：${target}`)
  }
  console.log('重启 DSH 进程后生效。')
}

const parsed = parseArgs(process.argv.slice(2))
if (parsed.error) {
  console.error(`错误：${parsed.error}\n`)
  printUsage(console.error)
  process.exitCode = 2
} else if (parsed.mode === 'help') {
  printUsage(console.log)
} else if (parsed.mode === 'status') {
  await status()
} else if (parsed.mode === 'unmount') {
  await unmount()
} else {
  await mount(parsed.force)
}
