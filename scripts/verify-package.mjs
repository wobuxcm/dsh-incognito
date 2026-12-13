#!/usr/bin/env node
/**
 * Static contract check for this bundle: nothing here talks to DSH, it only
 * verifies that the shapes the loader and the Plugins panel read are valid.
 *
 *   node scripts/verify-package.mjs
 */

import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const problems = []
const notes = []

const read = path => readFile(join(root, path), 'utf8')
const json = async path => {
  try {
    return JSON.parse(await read(path))
  } catch (error) {
    problems.push(`${path}: ${error.message}`)
    return undefined
  }
}

async function mustExist(path, limit, allowDirectory = false) {
  try {
    const info = await stat(join(root, path))
    if (info.isDirectory()) {
      if (allowDirectory) notes.push(`${path}/ (目录)`)
      else problems.push(`${path}: 是目录`)
    } else if (limit && info.size > limit) problems.push(`${path}: ${info.size} 字节，超过 ${limit}`)
    else notes.push(`${path} (${info.size} B)`)
  } catch {
    problems.push(`${path}: 不存在`)
  }
}

const manifest = await json('package.json')
if (manifest) {
  if (!manifest.name) problems.push('package.json: 缺 name')
  if (manifest.type !== 'module') problems.push('package.json: type 必须是 module')
  if (typeof manifest.engines?.node !== 'string' || !manifest.engines.node.trim()) {
    problems.push('package.json: engines.node 缺失')
  } else {
    notes.push(`package.json engines.node = ${manifest.engines.node}`)
  }
  if (typeof manifest.scripts?.test !== 'string' || !manifest.scripts.test.trim()) {
    problems.push('package.json: scripts.test 缺失')
  } else {
    notes.push(`package.json scripts.test = ${manifest.scripts.test}`)
  }
  if (typeof manifest.scripts?.verify !== 'string' || !manifest.scripts.verify.trim()) {
    problems.push('package.json: scripts.verify 缺失')
  } else {
    notes.push(`package.json scripts.verify = ${manifest.scripts.verify}`)
  }
  if (!manifest.exports?.['.']) problems.push('package.json: exports["."] 缺失')
  if (!manifest.dsh?.bundle?.patch) problems.push('package.json: dsh.bundle.patch 缺失')
  else await mustExist(manifest.dsh.bundle.patch.replace(/^\.\//u, ''))
  for (const entry of manifest.files ?? []) {
    const target = entry.replace(/^\.\//u, '')
    if (target.includes('*')) {
      await mustExist('locale/en.json')
      await mustExist('locale/zh.json')
      continue
    }
    await mustExist(target, undefined, true)
  }
}

const patch = await read('cordis.patch.yml').catch(() => undefined)
if (patch === undefined) problems.push('cordis.patch.yml: 读不到')
else {
  if (!patch.includes('- insert:')) problems.push('cordis.patch.yml: 没有 insert 段')
  if (!patch.includes('name: dsh-incognito')) problems.push('cordis.patch.yml: insert 的 name 不是 dsh-incognito')
  if (!/id:\s*incognito/u.test(patch)) problems.push('cordis.patch.yml: 缺少 id: incognito')
  notes.push('cordis.patch.yml 结构正常')
}

for (const locale of ['en', 'zh']) {
  const data = await json(`locale/${locale}.json`)
  if (!data) continue
  const meta = data.meta ?? {}
  if (!meta.title) problems.push(`locale/${locale}.json: 缺 meta.title`)
  if (!meta.description) problems.push(`locale/${locale}.json: 缺 meta.description`)
  if (!meta.detail) problems.push(`locale/${locale}.json: 缺 meta.detail`)
  else {
    const detail = meta.detail.replace(/^\.\//u, '')
    await mustExist(detail)
    const text = await read(detail).catch(() => '')
    const images = text.split('\n').filter(line => line.trim().startsWith('!['))
    if (images.length !== 1) problems.push(`${detail}: 图片行应为 1 行，实为 ${images.length}`)
    if (!images[0]?.includes('preview.svg')) problems.push(`${detail}: 图片未指向 preview.svg`)
  }
  notes.push(`locale/${locale}.json → ${meta.title}`)
}

await mustExist('icon.svg', 256 * 1024)
const preview = await read('docs/preview.svg').catch(() => '')
if (!preview) problems.push('docs/preview.svg: 读不到')
else {
  if (!/width="640"/u.test(preview) || !/height="300"/u.test(preview)) problems.push('docs/preview.svg: 尺寸不是 640×300')
  if (!/viewBox="0 0 640 300"/u.test(preview)) problems.push('docs/preview.svg: viewBox 不是 0 0 640 300')
  for (const banned of ['<text', '<foreignObject', '<script', '<animate']) {
    if (preview.includes(banned)) problems.push(`docs/preview.svg: 含 ${banned}`)
  }
  notes.push('docs/preview.svg 合规')
}

await mustExist('.github/workflows/ci.yml')

console.log(notes.map(line => `  ok    ${line}`).join('\n'))
if (problems.length === 0) {
  console.log(`\n包结构校验通过（${notes.length} 项）。`)
} else {
  console.log(`\n${problems.map(line => `  FAIL  ${line}`).join('\n')}`)
  process.exitCode = 1
}
