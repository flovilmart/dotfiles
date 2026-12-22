// Resolves `@earendil-works/*` imports to the locally installed pi package for offline render tests.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { registerHooks } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const PKG = '@earendil-works/pi-coding-agent'

function pkgRootFrom(start) {
  let dir = fs.statSync(start).isDirectory() ? start : path.dirname(start)
  for (let i = 0; i < 8; i++) {
    const file = path.join(dir, 'package.json')
    if (fs.existsSync(file)) {
      try {
        if (JSON.parse(fs.readFileSync(file, 'utf8')).name === PKG) return dir
      } catch {}
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

function execPath(bin, args) {
  try {
    return execFileSync(bin, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return ''
  }
}

export function findPiPackageDir() {
  const candidates = [
    process.env.PI_PACKAGE_DIR,
    execPath('volta', ['which', 'pi']),
    execPath('which', ['pi']),
    path.join(os.homedir(), '.volta/tools/image/packages', PKG, 'lib/node_modules', PKG),
  ].filter(Boolean)
  for (const c of candidates) {
    try {
      const root = pkgRootFrom(fs.realpathSync(c))
      if (root) return root
    } catch {}
  }
  return null
}

export function registerPiResolver(piDir) {
  const entry = pathToFileURL(path.join(piDir, 'dist/index.js')).href
  const anchor = pathToFileURL(path.join(piDir, 'package.json')).href
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === PKG) return { url: entry, shortCircuit: true }
      if (specifier.startsWith('@earendil-works/') || specifier === 'typebox') return nextResolve(specifier, { ...context, parentURL: anchor })
      return nextResolve(specifier, context)
    },
  })
}

export async function loadPiTheme(piDir, name = 'dark') {
  const mod = await import(pathToFileURL(path.join(piDir, 'dist/modes/interactive/theme/theme.js')).href)
  mod.initTheme(name, false)
  return mod.theme
}
