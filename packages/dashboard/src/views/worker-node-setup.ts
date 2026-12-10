import type { NodeFleetEntry } from '@amagi/core/node-operator-api'
import type { NodeFleet } from './node-fleet.tsx'

export type NodeProfileKind = 'claude' | 'codex' | 'opencode' | 'omp' | 'agy'

export type NodeProfileSetup = {
  image: string
  loginDir: string
}

export type NodeRepoSetup = {
  mirrorPath: string
  setupCmd: string
  checks: string
}

export type NodeSetupConfig = {
  controller: string
  allowHttp: boolean
  configDir: string
  tokenFile: string
  stateDir: string
  image: string
  slots: number
  cpu: number
  memoryMiB: number
  pids: number
  repos: Record<string, NodeRepoSetup>
  profiles: Record<string, NodeProfileSetup>
}

export type ResolvedWorkerDef = {
  id: string
  kind: NodeProfileKind
  profile: string
  model?: string
  effort?: string
  unsupportedKind?: string
}

export type ResolvedProfileDef = {
  name: string
  kind: NodeProfileKind
  workerIds: string[]
}

const IMAGE_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:/@-]*$/
const ORIGIN_PATTERN =
  /^https?:\/\/(?:\[[0-9a-fA-F:]+\]|[^\p{Cc}\s\\:/?#@%]+)(?::[0-9]+)?\/?(?![\s\S])/u
const STORAGE_PREFIX = 'amagi:node-setup:v1:'

export function defaultControllerOrigin(apiBase: string): string {
  if (apiBase !== '') return apiBase
  if (typeof window === 'undefined') return 'http://127.0.0.1:7777'
  // Vite dev server on :5173 proxies /api to the controller on :7777.
  if (window.location.port === '5173') return 'http://127.0.0.1:7777'
  return window.location.origin
}

export function resolveNodeRepos(node: Pick<NodeFleetEntry, 'allowedRepos'>): string[] {
  return [...node.allowedRepos]
}

const SUPPORTED_NODE_KINDS = new Set<NodeProfileKind>(['claude', 'codex', 'opencode', 'omp', 'agy'])

export function resolveNodeWorkers(
  node: Pick<NodeFleetEntry, 'allowedWorkers'>,
  fleet: Pick<NodeFleet, 'workers'>,
): ResolvedWorkerDef[] {
  return node.allowedWorkers.map((id): ResolvedWorkerDef => {
    const known = fleet.workers.find((worker) => worker.id === id)
    const meta = {
      ...(known?.model ? { model: known.model } : {}),
      ...(known?.effort ? { effort: known.effort } : {}),
    }
    if (known !== undefined && SUPPORTED_NODE_KINDS.has(known.kind as NodeProfileKind)) {
      const kind = known.kind as NodeProfileKind
      return { id, kind, profile: `native-${kind}`, ...meta }
    }
    if (known !== undefined) {
      return { id, kind: 'codex', profile: 'native-codex', unsupportedKind: known.kind, ...meta }
    }
    return { id, kind: 'codex', profile: 'native-codex', ...meta }
  })
}

export function resolveNodeProfiles(
  workerDefs: readonly ResolvedWorkerDef[],
): ResolvedProfileDef[] {
  const byName = new Map<string, ResolvedProfileDef>()
  for (const worker of workerDefs) {
    const existing = byName.get(worker.profile)
    if (existing !== undefined) {
      existing.workerIds.push(worker.id)
    } else {
      byName.set(worker.profile, {
        name: worker.profile,
        kind: worker.kind,
        workerIds: [worker.id],
      })
    }
  }
  return [...byName.values()]
}

export function defaultRepoSetup(repoKey: string): NodeRepoSetup {
  return {
    mirrorPath: `${repoKey}.git`,
    setupCmd: '',
    checks: '',
  }
}

export function defaultProfileSetup(kind: NodeProfileKind): NodeProfileSetup {
  return {
    image: `localhost/amagi-${kind}:1`,
    loginDir: `login-${kind}`,
  }
}

export function defaultNodeSetupConfig(
  node: Pick<NodeFleetEntry, 'id' | 'allowedRepos' | 'allowedWorkers'>,
  fleet: Pick<NodeFleet, 'workers'>,
  controllerOrigin: string,
): NodeSetupConfig {
  const nodeId = node.id.trim() || 'linux-1'
  const repos: Record<string, NodeRepoSetup> = {}
  for (const key of resolveNodeRepos(node)) {
    repos[key] = defaultRepoSetup(key)
  }
  const profiles: Record<string, NodeProfileSetup> = {}
  for (const profile of resolveNodeProfiles(resolveNodeWorkers(node, fleet))) {
    if (profile.kind === 'codex' || profile.kind === 'claude') {
      profiles[profile.name] = defaultProfileSetup(profile.kind)
    }
  }
  return {
    controller: controllerOrigin,
    allowHttp: true,
    configDir: '~/.config/amagi-node',
    tokenFile: `${nodeId}.token`,
    stateDir: `state-${nodeId}`,
    image: 'localhost/amagi-project-tools:1',
    slots: 1,
    cpu: 2,
    memoryMiB: 2048,
    pids: 256,
    repos,
    profiles,
  }
}

export function loadSavedNodeSetup(
  node: Pick<NodeFleetEntry, 'id' | 'allowedRepos' | 'allowedWorkers'>,
  fleet: Pick<NodeFleet, 'workers'>,
  controllerOrigin: string,
): NodeSetupConfig {
  const defaults = defaultNodeSetupConfig(node, fleet, controllerOrigin)
  if (typeof window === 'undefined') return defaults
  try {
    const raw = window.localStorage.getItem(`${STORAGE_PREFIX}${node.id}`)
    if (raw === null) return defaults
    const parsed = JSON.parse(raw) as Partial<NodeSetupConfig> | null
    if (parsed === null || typeof parsed !== 'object') return defaults

    return {
      ...defaults,
      slots:
        typeof parsed.slots === 'number' && Number.isFinite(parsed.slots)
          ? parsed.slots
          : defaults.slots,
      cpu:
        typeof parsed.cpu === 'number' && Number.isFinite(parsed.cpu) ? parsed.cpu : defaults.cpu,
      memoryMiB:
        typeof parsed.memoryMiB === 'number' && Number.isFinite(parsed.memoryMiB)
          ? parsed.memoryMiB
          : defaults.memoryMiB,
    }
  } catch {
    return defaults
  }
}

export function saveNodeSetup(
  nodeId: string,
  config: Pick<NodeSetupConfig, 'slots' | 'cpu' | 'memoryMiB'>,
): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(
      `${STORAGE_PREFIX}${nodeId}`,
      JSON.stringify({ slots: config.slots, cpu: config.cpu, memoryMiB: config.memoryMiB }),
    )
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

export function clearSavedNodeSetup(nodeId: string): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.removeItem(`${STORAGE_PREFIX}${nodeId}`)
  } catch {
    // Ignore storage errors.
  }
}

export function shellDirExpr(dir: string): string {
  const trimmed = dir.trim() || '~/.config/amagi-node'
  if (trimmed === '~') return '$HOME'
  if (trimmed.startsWith('~/')) return `$HOME/${trimmed.slice(2)}`
  return trimmed
}

function shellDoubleQuote(value: string): string {
  return value.replace(/([\\"`])/g, '\\$1')
}

function shellPathUnderNodeDir(path: string): string {
  const trimmed = path.trim()
  if (trimmed === '~') return '$HOME'
  if (trimmed.startsWith('~/')) return `$HOME/${shellDoubleQuote(trimmed.slice(2))}`
  if (trimmed.startsWith('/')) return shellDoubleQuote(trimmed)
  return `$NODE_DIR/${shellDoubleQuote(trimmed)}`
}

const YAML_PLAIN_SAFE = /^[A-Za-z0-9._/@~+:-]+(?: [A-Za-z0-9._/@~+:-]+)*$/
const YAML_RESERVED =
  /^(?:true|false|yes|no|on|off|null|~|[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?|0x[0-9a-fA-F]+|0o[0-7]+|\.inf|-\.inf|\.nan)$/i

function yamlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) && !YAML_RESERVED.test(key) ? key : JSON.stringify(key)
}

function yamlValue(value: string): string {
  if (
    value !== '' &&
    YAML_PLAIN_SAFE.test(value) &&
    !YAML_RESERVED.test(value) &&
    !value.startsWith('-') &&
    !value.startsWith(':') &&
    !value.endsWith(':') &&
    !value.includes(': ')
  ) {
    return value
  }
  return JSON.stringify(value)
}

function parseCheckLines(raw: string): string[] {
  return raw
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
}

export function validateNodeSetup(
  node: Pick<NodeFleetEntry, 'id' | 'allowedRepos' | 'allowedWorkers'>,
  fleet: Pick<NodeFleet, 'workers'>,
  config: NodeSetupConfig,
): string[] {
  const issues: string[] = []
  const controller = config.controller.trim()
  if (!ORIGIN_PATTERN.test(controller) || !URL.canParse(controller)) {
    issues.push('Controller URL must be an http:// or https:// origin without a path or query.')
  } else if (!config.allowHttp && controller.startsWith('http://')) {
    issues.push('Controller URL must use https:// when plain HTTP is disabled.')
  }

  if (config.tokenFile.trim() === '') issues.push('Token file path is required.')
  if (config.stateDir.trim() === '') issues.push('State dir is required.')

  const image = config.image.trim()
  if (image === '' || !IMAGE_PATTERN.test(image)) {
    issues.push('Project tools image must be a valid container image reference.')
  }

  if (!Number.isInteger(config.slots) || config.slots < 1 || config.slots > 128) {
    issues.push('Slots must be a whole number between 1 and 128.')
  }
  if (!Number.isFinite(config.cpu) || config.cpu <= 0 || config.cpu > 1024) {
    issues.push('CPU limit must be greater than 0 and at most 1024.')
  }
  if (
    !Number.isInteger(config.memoryMiB) ||
    config.memoryMiB < 1 ||
    config.memoryMiB > 1024 * 1024
  ) {
    issues.push('Memory limit must be a whole number between 1 and 1048576 MiB.')
  }
  if (!Number.isInteger(config.pids) || config.pids < 1 || config.pids > 1_000_000) {
    issues.push('PIDs limit must be a whole number between 1 and 1000000.')
  }

  for (const key of resolveNodeRepos(node)) {
    const repo = config.repos[key] ?? defaultRepoSetup(key)
    if (repo.mirrorPath.trim() === '') {
      issues.push(`Repository "${key}" needs a bare Git mirror path.`)
    }
  }

  const workerDefs = resolveNodeWorkers(node, fleet)
  for (const profile of resolveNodeProfiles(workerDefs)) {
    if (profile.kind !== 'codex' && profile.kind !== 'claude') continue
    const entry = config.profiles[profile.name] ?? defaultProfileSetup(profile.kind)
    const profileImage = entry.image.trim()
    if (profileImage === '' || !IMAGE_PATTERN.test(profileImage)) {
      issues.push(`Profile "${profile.name}" needs a valid container image reference.`)
    }
    if (entry.loginDir.trim() === '') {
      issues.push(`Profile "${profile.name}" needs a login directory path.`)
    }
  }

  return issues
}

export function buildNodeYaml(
  node: Pick<NodeFleetEntry, 'id' | 'allowedRepos' | 'allowedWorkers'>,
  fleet: Pick<NodeFleet, 'workers'>,
  config: NodeSetupConfig,
  fallbackController: string,
): string {
  const nodeId = node.id.trim() || 'linux-1'
  const controller = config.controller.trim() || fallbackController
  const tokenFile = config.tokenFile.trim() || `${nodeId}.token`
  const stateDir = config.stateDir.trim() || 'state'
  const image = config.image.trim() || 'localhost/amagi-project-tools:1'
  const slots =
    Number.isFinite(config.slots) && config.slots >= 1 ? Math.min(128, Math.floor(config.slots)) : 1
  const cpu = Number.isFinite(config.cpu) && config.cpu > 0 ? Math.min(1024, config.cpu) : 2
  const memoryMiB =
    Number.isFinite(config.memoryMiB) && config.memoryMiB >= 1
      ? Math.min(1024 * 1024, Math.floor(config.memoryMiB))
      : 2048
  const pids =
    Number.isFinite(config.pids) && config.pids >= 1
      ? Math.min(1_000_000, Math.floor(config.pids))
      : 256

  const repos = resolveNodeRepos(node)
  const workerDefs = resolveNodeWorkers(node, fleet)
  const profiles = resolveNodeProfiles(workerDefs)

  const lines = [
    `id: ${yamlValue(nodeId)}`,
    `controller: ${yamlValue(controller)}`,
    ...(config.allowHttp ? [] : ['allow_http: false']),
    `token_file: ${yamlValue(tokenFile)}`,
    `slots: ${slots}`,
    ...(stateDir === 'state' ? [] : [`state_dir: ${yamlValue(stateDir)}`]),
    ...(image === 'localhost/amagi-project-tools:1' ? [] : [`image: ${yamlValue(image)}`]),
  ]

  if (repos.length > 0) {
    lines.push(
      '',
      'repos:',
      ...repos.map((key) => {
        const mirrorPath = (config.repos[key]?.mirrorPath ?? `${key}.git`).trim() || `${key}.git`
        return `  ${yamlKey(key)}: ${yamlValue(mirrorPath)}`
      }),
    )
  }

  const profileLines: string[] = []
  if (workerDefs.length > 0) {
    const byKind = new Map<NodeProfileKind, ResolvedWorkerDef[]>()
    for (const worker of workerDefs) {
      const list = byKind.get(worker.kind)
      if (list !== undefined) list.push(worker)
      else byKind.set(worker.kind, [worker])
    }
    for (const kind of [...byKind.keys()].sort()) {
      profileLines.push(`  ${kind}:`)
      for (const worker of byKind.get(kind) ?? []) {
        profileLines.push(`    - name: ${yamlValue(worker.id)}`)
        if (worker.model) profileLines.push(`      model: ${yamlValue(worker.model)}`)
        if (worker.effort) profileLines.push(`      effort: ${yamlValue(worker.effort)}`)
      }
    }
  }

  for (const profile of profiles) {
    if (profile.kind !== 'codex' && profile.kind !== 'claude') continue
    const defaults = defaultProfileSetup(profile.kind)
    const entry = config.profiles[profile.name] ?? defaults
    const profileImage = entry.image.trim() || defaults.image
    const loginDir = entry.loginDir.trim() || defaults.loginDir
    if (profileImage === defaults.image && loginDir === defaults.loginDir) continue
    profileLines.push(`  ${yamlKey(profile.name)}:`, `    kind: ${yamlValue(profile.kind)}`)
    if (profileImage !== defaults.image) profileLines.push(`    image: ${yamlValue(profileImage)}`)
    if (loginDir !== defaults.loginDir) profileLines.push(`    login_dir: ${yamlValue(loginDir)}`)
  }

  if (profileLines.length > 0) {
    lines.push('', 'profiles:', ...profileLines)
  }

  const projectLines: string[] = []
  for (const key of repos) {
    const entry = config.repos[key]
    if (entry === undefined) continue
    const setupCmd = entry.setupCmd.trim()
    const checks = parseCheckLines(entry.checks)
    if (setupCmd === '' && checks.length === 0) continue
    projectLines.push(`  ${yamlKey(key)}:`)
    if (setupCmd !== '') projectLines.push(`    setup: ${yamlValue(setupCmd)}`)
    if (checks.length > 0) {
      projectLines.push('    checks:', ...checks.map((cmd) => `      - ${yamlValue(cmd)}`))
    }
  }

  if (projectLines.length > 0) {
    lines.push('', 'projects:', ...projectLines)
  }

  lines.push(
    '',
    'limits:',
    `  cpu: ${cpu}`,
    `  memory_mib: ${memoryMiB}`,
    ...(pids === 256 ? [] : [`  pids: ${pids}`]),
  )
  return lines.join('\n')
}

export function buildBootstrapScript(
  node: Pick<NodeFleetEntry, 'id' | 'allowedWorkers'>,
  fleet: Pick<NodeFleet, 'workers'>,
  yaml: string,
  config: NodeSetupConfig,
  token: string | null,
  development = false,
): string {
  const nodeId = node.id.trim() || 'linux-1'
  const dirExpr = shellDoubleQuote(shellDirExpr(config.configDir))
  const tokenFile = config.tokenFile.trim() || `${nodeId}.token`
  const tokenPath = shellPathUnderNodeDir(tokenFile)

  const dirsToCreate = ['"$NODE_DIR"']
  const tokenSlash = tokenFile.lastIndexOf('/')
  if (tokenSlash > 0) {
    const tokenParent = `"${shellPathUnderNodeDir(tokenFile.slice(0, tokenSlash))}"`
    if (!dirsToCreate.includes(tokenParent)) dirsToCreate.push(tokenParent)
  }
  const workerDefs = resolveNodeWorkers(node, fleet)
  for (const profile of resolveNodeProfiles(workerDefs)) {
    if (profile.kind !== 'codex' && profile.kind !== 'claude') continue
    const defaults = defaultProfileSetup(profile.kind)
    const loginDir = (config.profiles[profile.name]?.loginDir ?? defaults.loginDir).trim()
    if (loginDir !== '' && loginDir !== defaults.loginDir) {
      const loginPath = `"${shellPathUnderNodeDir(loginDir)}"`
      if (!dirsToCreate.includes(loginPath)) dirsToCreate.push(loginPath)
    }
  }

  const tokenStep =
    token !== null
      ? `(umask 077 && printf '%s\\n' '${token.replace(/'/g, "'\\''")}' > "${tokenPath}")`
      : `# Write the node token to "${tokenPath}" (chmod 600)`

  return [
    `NODE_DIR="${dirExpr}"`,
    `install -d -m 700 ${dirsToCreate.join(' ')}`,
    tokenStep,
    `cat <<'EOF' > "$NODE_DIR/${shellDoubleQuote(nodeId)}.yaml"`,
    yaml,
    'EOF',
    development
      ? `just node-start "$NODE_DIR/${shellDoubleQuote(nodeId)}.yaml"`
      : `amagi node start --config "$NODE_DIR/${shellDoubleQuote(nodeId)}.yaml"`,
  ].join('\n')
}
