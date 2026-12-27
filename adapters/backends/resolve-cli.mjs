/**
 * Resolve a CLI command to something Node can spawn directly (no shell).
 *
 * Handles three shapes:
 *   1. A plain executable on PATH → spawn it directly.
 *   2. An npm `.cmd` shim that runs `node "<dp0>\node_modules\...\bin\script.js"`
 *      → spawn `node <script>` (no shell, no quoting issues).
 *   3. A PowerShell wrapper `.cmd` that runs `pwsh -File "<dp0>\wrapper.ps1"`
 *      → spawn `pwsh -NoLogo -ExecutionPolicy Bypass -File <wrapper.ps1>`.
 *
 * Returns `{ file, args }`; call `spawn(file, [...args, ...userArgs], opts)`.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

function wrapperError(cmdName, detail) {
  return new Error(`cannot safely resolve ${cmdName}: ${detail}; migrate to a direct executable or a supported Node/PowerShell wrapper`)
}

function isPathLike(value) {
  return /[\\/]/.test(value) || /^[A-Za-z]:/.test(value)
}

function findWrapper(cmdName, pathValue) {
  const candidates = []
  if (isPathLike(cmdName)) {
    candidates.push(cmdName)
    if (!cmdName.toLowerCase().endsWith('.cmd')) candidates.push(`${cmdName}.cmd`)
  } else {
    const base = cmdName.toLowerCase().endsWith('.cmd') ? cmdName : `${cmdName}.cmd`
    for (const directory of String(pathValue || '').split(';')) {
      if (directory) candidates.push(join(directory, base))
    }
  }
  return candidates.find((candidate) => existsSync(candidate) && candidate.toLowerCase().endsWith('.cmd'))
}

function expandWrapperPath(value, wrapperPath) {
  const marker = /%~?dp0%?/i
  const cleaned = value.replace(/^"|"$/g, '')
  if (!marker.test(cleaned)) return cleaned
  const suffix = cleaned.replace(marker, '').replace(/^[/\\]+/, '')
  return join(dirname(wrapperPath), ...suffix.split(/[\\/]+/).filter(Boolean))
}

export function parseWindowsWrapper(wrapperPath, content = readFileSync(wrapperPath, 'utf8')) {
  const lines = String(content).split(/\r?\n/)
  const nodeLine = lines.find((line) => /\bnode(?:\.exe)?\b/i.test(line) && /%\*/.test(line))
  if (nodeLine) {
    const script = nodeLine.match(/"([^"]+\.m?js)"/i)
    if (script) return { file: process.execPath, args: [expandWrapperPath(script[1], wrapperPath)] }
  }

  const powerShellLine = lines.find((line) => /\b(?:pwsh|powershell)(?:\.exe)?\b/i.test(line) && /-File\b/i.test(line) && /%\*/.test(line))
  if (powerShellLine) {
    const script = powerShellLine.match(/-File\s+(?:"([^"]+\.ps1)"|([^\s]+\.ps1))/i)
    if (script) {
      const interpreter = /\bpowershell(?:\.exe)?\b/i.test(powerShellLine) ? 'powershell.exe' : 'pwsh.exe'
      return {
        file: interpreter,
        args: ['-NoLogo', '-ExecutionPolicy', 'Bypass', '-File', expandWrapperPath(script[1] || script[2], wrapperPath)],
      }
    }
  }

  throw wrapperError(wrapperPath, 'wrapper contents are ambiguous')
}

export function resolveCli(cmdName, { platform = process.platform, path = process.env.PATH } = {}) {
  if (typeof cmdName !== 'string' || !cmdName) throw wrapperError(String(cmdName), 'command is empty')
  if (platform !== 'win32') return { file: cmdName, args: [] }
  const wrapperPath = findWrapper(cmdName, path)
  if (!wrapperPath) return { file: cmdName, args: [] }
  let content
  try {
    content = readFileSync(wrapperPath, 'utf8')
  } catch (error) {
    throw wrapperError(wrapperPath, `wrapper cannot be read: ${error.message}`)
  }
  return parseWindowsWrapper(wrapperPath, content)
}
