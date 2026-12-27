/**
 * CLI, MCP and worker client settings. The host plugin uses its own settings.
 * Example client JSON: {"agent":"x1","endpoint":"http://127.0.0.1:19121"}
 *
 * By default, ~/.dsh-relay.json overrides matching fields in ~/.dsh/agent-relay.json.
 * For the CLI and MCP, --config, AGENT_RELAY_CONFIG or DSH_RELAY_CONFIG replaces both files.
 * For shared settings, flags override AGENT_RELAY_* then DSH_RELAY_* then JSON.
 * --env and --env-file select a file for the client, not a process.env overlay.
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, posix, win32 } from 'node:path'

export const DEPLOYMENT_CONFIG = join(homedir(), '.dsh', 'agent-relay.json')
export const PERSONAL_CONFIG = join(homedir(), '.dsh-relay.json')
export const DEFAULT_ENDPOINT = 'http://127.0.0.1:19121'

function text(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : ''
}

function pathTools(platform) {
  return platform === 'win32' ? win32 : posix
}

function resolveHome({ platform, env, homeDir }) {
  const tools = pathTools(platform)
  const supplied = text(homeDir)
  if (supplied) return tools.normalize(supplied)
  if (platform === 'win32') {
    const userProfile = text(env.USERPROFILE)
    if (userProfile) return tools.normalize(userProfile)
    const driveHome = `${text(env.HOMEDRIVE)}${text(env.HOMEPATH)}`
    if (driveHome) return tools.normalize(driveHome)
  }
  return tools.normalize(text(env.HOME) || homedir())
}

function absolutePath(value, tools, cwd) {
  const candidate = text(value)
  if (!candidate) return ''
  return tools.isAbsolute(candidate) ? tools.normalize(candidate) : tools.resolve(cwd, candidate)
}

/**
 * Resolve relative paths against cwd. `config` names the selected path;
 * `configFiles` lists every file to merge, in order. `usedLegacy` means the
 * personal file was selected; its presence also triggers a warning when both
 * default files exist. Explicit config bypasses both defaults and the warning.
 */
export function resolveRelayPaths({
  flags = {}, env = process.env, platform = process.platform,
  homeDir, cwd = process.cwd(),
} = {}) {
  const tools = pathTools(platform)
  const home = resolveHome({ platform, env, homeDir })
  const workingDirectory = absolutePath(cwd, tools, home) || home
  const deploymentConfig = tools.join(home, '.dsh', 'agent-relay.json')
  const personalConfig = tools.join(home, '.dsh-relay.json')
  const explicitConfig = text(
    flags.config ?? flags['config-path'] ?? env.AGENT_RELAY_CONFIG ?? env.DSH_RELAY_CONFIG,
  )
  const explicitEnv = text(
    flags.env ?? flags['env-file'] ?? flags['secret-env-file']
      ?? env.AGENT_RELAY_ENV_FILE ?? env.DSH_RELAY_ENV_FILE
      ?? env.AGENT_RELAY_ENV ?? env.DSH_RELAY_ENV,
  )
  const config = absolutePath(explicitConfig, tools, workingDirectory)
  const configFiles = config ? [config] : [deploymentConfig, personalConfig]
  const selectedConfig = config
    || (existsSync(deploymentConfig) ? deploymentConfig : existsSync(personalConfig) ? personalConfig : deploymentConfig)
  const legacyDetected = !config && existsSync(personalConfig)
  const warnings = legacyDetected
    ? [`检测到旧配置路径 ${personalConfig}，建议迁移到 ${deploymentConfig}`]
    : []
  const envFile = absolutePath(explicitEnv, tools, workingDirectory)
  return {
    platform,
    home,
    config: selectedConfig,
    configFiles,
    deploymentConfig,
    personalConfig,
    env: envFile,
    envFile,
    usedLegacy: !config && selectedConfig === personalConfig,
    warnings,
  }
}

/**
 * Accept the original path array or resolver options. Shallow-merge JSON files
 * in order, skipping missing or malformed files.
 */
export function loadFileConfig(filesOrOptions) {
  const files = Array.isArray(filesOrOptions)
    ? filesOrOptions
    : resolveRelayPaths(filesOrOptions).configFiles
  let merged = {}
  for (const file of files) {
    try {
      if (existsSync(file)) merged = { ...merged, ...JSON.parse(readFileSync(file, 'utf8')) }
    } catch { /* ignore malformed file */ }
  }
  return merged
}

/** Load client JSON and return path warnings. The environment file is not read here. */
export function loadRelayConfig(options = {}) {
  const paths = resolveRelayPaths(options)
  return { paths, file: loadFileConfig(paths.configFiles), warnings: paths.warnings }
}

/**
 * @param {object} [input]
 * @param {object} [input.flags] - parsed argv flags, names without `--`
 * @param {object} [input.env]
 * @param {object} [input.file] - preloaded JSON settings, bypassing file reads
 * @param {string} [input.platform] - selects Windows or POSIX path handling
 * @param {string} [input.homeDir] - overrides the platform home directory
 * @param {string} [input.cwd] - base for relative paths
 * @returns {object} the shared identity + credential settings
 */
export function relaySettings({
  flags = {}, env = process.env, file, platform = process.platform, homeDir, cwd,
} = {}) {
  const paths = resolveRelayPaths({ flags, env, platform, homeDir, cwd })
  const fileConfig = file ?? loadFileConfig(paths.configFiles)
  const value = (v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
  const pick = (flagName, envSuffix, ...fileKeys) => {
    const fromFlag = value(flags[flagName])
    if (fromFlag) return fromFlag
    for (const prefix of ['AGENT_RELAY_', 'DSH_RELAY_']) {
      const fromEnv = value(env[prefix + envSuffix])
      if (fromEnv) return fromEnv
    }
    for (const key of fileKeys) {
      const fromFile = value(fileConfig[key])
      if (fromFile) return fromFile
    }
    return ''
  }
  return {
    agent: pick('agent', 'AGENT', 'agent').toLowerCase(),
    endpoint: pick('broker', 'BROKER_URL', 'endpoint', 'brokerUrl') || DEFAULT_ENDPOINT,
    secret: pick('secret', 'SECRET', 'secret'),
    secretEnv: pick('secret-env', 'SECRET_ENV', 'secret_env', 'secretEnv'),
    secretEnvFile: paths.envFile || pick('secret-env-file', 'SECRET_ENV_FILE', 'secret_env_file', 'secretEnvFile'),
    secretRef: pick('secret-ref', 'SECRET_REF', 'secret_ref', 'secretRef'),
    vaultModule: pick('vault-module', 'VAULT_MODULE', 'vault_module', 'vaultModule'),
    keyId: pick('key-id', 'KEY_ID', 'key_id', 'keyId'),
    python: pick('python', 'PYTHON', 'python'),
  }
}
