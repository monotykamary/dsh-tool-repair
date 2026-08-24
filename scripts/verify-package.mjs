#!/usr/bin/env node

import { access, readFile, readdir } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'))
const fail = message => { throw new Error(`package verification failed: ${message}`) }
const exists = async path => { try { await access(resolve(root, path)); return true } catch { return false } }

if (manifest.name !== 'dsh-tool-repair') fail('unexpected package name')
if (manifest.type !== 'module') fail('package must be ESM')
if (typeof manifest.version !== 'string' || !/^\d+\.\d+\.\d+$/u.test(manifest.version)) fail('package version must be stable semver')
if (manifest.dsh?.bundle?.patch !== './cordis.patch.yml') fail('missing DSH bundle patch declaration')
if (manifest.publishConfig?.access !== 'public') fail('npm publication must be public')
if (manifest.dependencies?.jsonrepair !== '^3.15.0') fail('jsonrepair runtime dependency is not pinned to the reviewed range')

const required = [
  'lib/index.js',
  'lib/types/index.d.ts',
  'lib/types/repair.d.ts',
  'lib/types/stream.d.ts',
  'lib/types/types.d.ts',
  'cordis.patch.yml',
  'README.md',
  'LICENSE',
  'THIRD_PARTY_NOTICES.md',
]
for (const path of required) if (!await exists(path)) fail(`missing artifact ${path}`)
for (const [subpath, declaration] of Object.entries(manifest.exports ?? {})) {
  const targets = typeof declaration === 'string' ? [declaration] : Object.values(declaration ?? {})
  for (const target of targets) {
    if (typeof target === 'string' && !await exists(target)) fail(`export ${subpath} points to missing ${target}`)
  }
}

const plugin = await import(pathToFileURL(resolve(root, 'lib/index.js')).href + `?verify=${Date.now()}`)
if (plugin.name !== 'dsh-tool-repair') fail('main entry has the wrong Cordis plugin name')
if (typeof plugin.apply !== 'function') fail('main entry does not export apply()')
for (const service of ['llm', 'tools']) {
  if (!plugin.inject?.includes(service)) fail(`main entry does not inject ${service}`)
}
for (const symbol of ['repairToolCall', 'repairToolCallStream', 'BlockedCallStore']) {
  if (!(symbol in plugin)) fail(`main entry does not export ${symbol}`)
}

const patch = await readFile(resolve(root, 'cordis.patch.yml'), 'utf8')
if (!/- id: dsh-tool-repair(?:\r?\n)+\s+name: dsh-tool-repair/u.test(patch)) {
  fail('bundle patch does not insert dsh-tool-repair')
}
if (!/grammarLeakModels:\s*\r?\n\s+- glm/u.test(patch)) fail('bundle patch does not configure GLM grammar repair')

const jsFiles = (await readdir(resolve(root, 'lib'), { recursive: true }))
  .filter(path => typeof path === 'string' && path.endsWith('.js'))
for (const path of jsFiles) {
  const text = await readFile(resolve(root, 'lib', path), 'utf8')
  if (text.includes('@earendil-works/pi-coding-agent') || text.includes('@mariozechner/pi-coding-agent')) {
    fail(`built artifact ${path} retains a Pi host dependency`)
  }
  if (text.includes(root)) fail(`built artifact ${path} embeds the source checkout path`)
}

console.log(`Verified dsh-tool-repair ${manifest.version}: ${required.length} artifacts, Cordis surface, patch, exports, and host-dependency hygiene.`)
