#!/usr/bin/env node
/**
 * Mount (or unmount) this bundle into a DSH profile by hand.
 *
 * `pnpm install` cannot be used on this machine while the profile's node_modules
 * records a store directory that no longer exists, so this script performs the
 * same end state without the package manager: the package is copied into the
 * profile's node_modules, listed as a dependency, and added to the profile's
 * bundle list so its own cordis.patch.yml supplies the plugin row.
 *
 * Usage:
 *   node scripts/mount-profile.mjs            mount (idempotent)
 *   node scripts/mount-profile.mjs --status   report current mount state
 *   node scripts/mount-profile.mjs --unmount  revert every change
 */

import { cp, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PACKAGE = 'dsh-incognito'
const self = fileURLToPath(new URL('..', import.meta.url))

function profileDir() {
  const explicit = process.env.DSH_PROFILE_DIR
  if (explicit && explicit.trim()) return resolve(explicit.trim())
  const home = process.env.DSH_HOME?.trim() || join(process.env.USERPROFILE ?? '', '.dsh')
  const profile = process.env.DSH_PROFILE?.trim() || 'desktop'
  return resolve(join(home, 'profiles', profile))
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
    await writeFile(manifestBackup, await readFile(manifestPath, 'utf8'), 'utf8')
    console.log(`已备份清单：${manifestBackup}`)
  }

  if (await exists(target)) {
    const retired = `${target}.bak-incognito`
    await rm(retired, { recursive: true, force: true })
    await rename(target, retired)
    console.log(`旧副本移到：${retired}`)
  } else {
    console.log('目录里还没有副本，直接写入。')
  }
  await mkdir(dirname(target), { recursive: true })
  await cp(self, target, {
    recursive: true,
    filter: source => !source.includes('node_modules') && !source.endsWith('.bak'),
  })
  console.log(`已复制包：${target}`)

  manifest.dependencies[PACKAGE] = dependencySpec
  if (!manifest.dsh.profile.bundles.includes(PACKAGE)) manifest.dsh.profile.bundles.push(PACKAGE)
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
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
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  console.log(`已按字段从清单移除 ${PACKAGE}（不影响之后安装的其他插件）：${manifestPath}`)

  if (await exists(target)) {
    const retired = `${target}.bak-incognito`
    await rm(retired, { recursive: true, force: true })
    await rename(target, retired)
    console.log(`已将包目录移至备份：${retired}`)
  } else {
    console.log(`包目录本就不存在，无需移除：${target}`)
  }
  console.log('重启 DSH 进程后生效。')
}

const mode = process.argv[2]
const force = process.argv.includes('--force')
if (mode === '--status') await status()
else if (mode === '--unmount') await unmount()
else await mount(force)
