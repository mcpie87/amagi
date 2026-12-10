import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { stringify } from 'smol-toml'
import { ClaudeTranslator } from './drivers/harness/claude.ts'
import { CodexTranslator } from './drivers/harness/codex.ts'
import { spawnAgent } from './drivers/harness/spawn.ts'
import type { AgentProcess } from './drivers/types.ts'
import { type ExecResult, exec } from './exec.ts'
import { HARDCODED_EFFORTS } from './models.ts'
import type { NativeNodeProfile, NodeConfig } from './node-config.ts'
import { type NodeSandbox, nodeSandboxOwner } from './node-sandbox.ts'
import {
  nodeAskTool,
  nodeGitTool,
  nodeToolCommand,
  nodeToolName,
  nodeToolServer,
  type RequestNodeInteraction,
  startNodeToolBridge,
} from './node-tool-bridge.ts'
import { acquireSeat } from './seat-lock.ts'
import type { WorkspaceAgentRequest } from './task-workspace.ts'

type Profile = NativeNodeProfile
type HarnessKind = Profile['kind']
class HarnessFailure extends Error {}
function podman(args: string[]): string[] {
  const search =
    process.env.PATH?.split(':')
      .filter((path) => path.startsWith('/'))
      .join(':') || '/usr/bin:/bin'
  const client = Bun.which('podman', { PATH: search, cwd: '/' })
  if (!client) throw new HarnessFailure('The node harness requires local Podman')
  const env = [
    'HOME',
    'XDG_RUNTIME_DIR',
    'DBUS_SESSION_BUS_ADDRESS',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
    'XDG_CACHE_HOME',
    'STORAGE_DRIVER',
  ].flatMap((key) => {
    const value = process.env[key]
    return value === undefined ? [] : [`${key}=${value}`]
  })
  return [
    '/usr/bin/env',
    '-i',
    `PATH=${search}`,
    'CONTAINERS_CONF=/dev/null',
    ...env,
    client,
    '--remote=false',
    '--default-mounts-file=/dev/null',
    '--hooks-dir=/proc/self/fd',
    ...args,
  ]
}
const homeDir = '/amagi-home'
const cwd = '/amagi-cwd'
const inputDir = '/amagi-input'
const providerPath = '/usr/local/bin:/usr/bin:/bin'
const timeoutMs = 30_000
const maxAuthBytes = 128 * 1024
const codexDisabled = [
  'shell_tool',
  'shell_snapshot',
  'shell_snapshot_v2',
  'unified_exec',
  'apply_patch_freeform',
  'view_image',
  'hooks',
  'plugins',
  'apps',
  'enable_mcp_apps',
  'code_mode',
  'code_mode_host',
  'multi_agent',
  'multi_agent_v2',
  'memories',
  'request_permissions_tool',
  'remote_control',
  'skill_mcp_dependency_install',
  'skill_env_var_dependency_prompt',
]
const mcpServer = { command: nodeToolCommand[0], args: [...nodeToolCommand.slice(1)] }
const claudeMcp = JSON.stringify({
  mcpServers: { [nodeToolServer]: { type: 'stdio', ...mcpServer } },
})
const claudeSettings = JSON.stringify({
  autoMemoryEnabled: false,
  disableAllHooks: true,
  disableClaudeAiConnectors: true,
  forceLoginMethod: 'claudeai',
})
const claudeFlags = [
  '-p',
  '--restricted',
  '--tools',
  '',
  '--strict-mcp-config',
  '--setting-sources',
  '',
  '--no-chrome',
  '--disable-slash-commands',
  '--settings',
  claudeSettings,
  '--permission-mode',
  'dontAsk',
  '--allowedTools',
  ...[nodeToolName, nodeAskTool, nodeGitTool].map((name) => `mcp__${nodeToolServer}__${name}`),
  '--mcp-config',
  claudeMcp,
  '--output-format',
  'stream-json',
  '--verbose',
]
const claudeEnv = [
  `CLAUDE_CONFIG_DIR=${homeDir}`,
  'ENABLE_CLAUDEAI_MCP_SERVERS=false',
  'ENABLE_TOOL_SEARCH=false',
  'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1',
  'CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL=1',
  'CLAUDE_CODE_DISABLE_ATTACHMENTS=1',
  'CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1',
  'CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS=1',
  'DISABLE_UPDATES=1',
]

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function parseObject(value: string): Record<string, unknown> | undefined {
  try {
    return object(JSON.parse(value))
  } catch {
    return undefined
  }
}

export function nativeNodeAuth(kind: HarnessKind, status: ExecResult): boolean {
  if (status.exitCode !== 0) return false
  if (kind === 'codex') {
    return `${status.stdout}\n${status.stderr}`.trim() === 'Logged in using ChatGPT'
  }
  const auth = parseObject(status.stdout)
  const subscription = auth?.subscriptionType
  return (
    auth?.loggedIn === true &&
    auth.authMethod === 'claude.ai' &&
    (auth.apiProvider === undefined || auth.apiProvider === 'firstParty') &&
    (subscription === undefined ||
      (typeof subscription === 'string' &&
        ['pro', 'max', 'ultra', 'team', 'enterprise'].includes(subscription.toLowerCase())))
  )
}

function nativeCredentials(kind: HarnessKind, text: string): string {
  const auth = parseObject(text)
  if (kind === 'claude') {
    const oauth = object(auth?.claudeAiOauth)
    if (
      typeof oauth?.accessToken === 'string' &&
      oauth.accessToken &&
      typeof oauth.refreshToken === 'string' &&
      oauth.refreshToken
    ) {
      return JSON.stringify({ claudeAiOauth: oauth })
    }
  } else {
    const tokens = object(auth?.tokens)
    if (
      (auth?.auth_mode === undefined || auth.auth_mode === 'chatgpt') &&
      auth?.OPENAI_API_KEY == null &&
      typeof tokens?.access_token === 'string' &&
      tokens.access_token &&
      typeof tokens.refresh_token === 'string' &&
      tokens.refresh_token
    ) {
      return JSON.stringify({
        auth_mode: 'chatgpt',
        OPENAI_API_KEY: null,
        tokens,
        last_refresh: auth?.last_refresh,
      })
    }
  }
  throw new HarnessFailure(`${kind} login file does not contain a native subscription login`)
}

function readPrivateAuth(path: string): string {
  let fd: number | undefined
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = fstatSync(fd)
    if (
      !stat.isFile() ||
      stat.uid !== process.getuid?.() ||
      stat.nlink !== 1 ||
      (stat.mode & 0o077) !== 0 ||
      stat.size > maxAuthBytes
    ) {
      throw new Error('insecure login file')
    }
    return readFileSync(fd, 'utf8')
  } catch {
    throw new HarnessFailure(
      'The native login file must be a private regular file owned by the node user',
    )
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function privateDir(path: string): string {
  mkdirSync(path, { mode: 0o700, recursive: true })
  const stat = lstatSync(path)
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
    throw new HarnessFailure(
      'Node harness state must be a private directory owned by the node user',
    )
  }
  return path
}

function atomicWrite(path: string, value: string): void {
  const temp = `${path}.${randomUUID()}`
  try {
    writeFileSync(temp, value, { flag: 'wx', mode: 0o600, flush: true })
    renameSync(temp, path)
  } finally {
    rmSync(temp, { force: true })
  }
}

const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const harnessRoot = (config: NodeConfig) =>
  join(config.stateDir, 'harness', digest(config.id).slice(0, 12))
const attemptHome = (config: NodeConfig, label: string) =>
  join(harnessRoot(config), `a-${digest(label).slice(0, 24)}`)

export function removeNodeHarnessState(config: NodeConfig, attemptLabel?: string): void {
  rmSync(attemptLabel === undefined ? harnessRoot(config) : attemptHome(config, attemptLabel), {
    recursive: true,
    force: true,
  })
}

function storeInput(path: string, name: string, value: string): void {
  writeFileSync(join(path, name), value, { flag: 'wx', mode: 0o600 })
}

function codexConfig(instructions: string): string {
  return stringify({
    cli_auth_credentials_store: 'file',
    forced_login_method: 'chatgpt',
    approval_policy: 'never',
    allow_login_shell: false,
    project_doc_max_bytes: 0,
    web_search: 'disabled',
    default_permissions: 'amagi',
    developer_instructions: instructions,
    analytics: { enabled: false },
    agents: { enabled: false },
    features: Object.fromEntries(codexDisabled.map((feature) => [feature, false])),
    shell_environment_policy: { inherit: 'none', set: { PATH: providerPath } },
    permissions: {
      amagi: {
        filesystem: {
          ':minimal': 'read',
          [homeDir]: 'deny',
          [inputDir]: 'deny',
          '/proc': 'deny',
        },
        network: { enabled: false },
      },
    },
    mcp_servers: { [nodeToolServer]: { ...mcpServer, required: true, tool_timeout_sec: 900 } },
  })
}

function validateAgentInput(
  kind: HarnessKind,
  request: WorkspaceAgentRequest,
  sessionId: string | null,
): void {
  if (sessionId !== null && !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(sessionId)) {
    throw new Error('Node agent resume requires a provider session UUID')
  }
  if (request.model !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(request.model)) {
    throw new Error('Node agent model must be a bare model identifier')
  }
  if (request.effort !== undefined && !HARDCODED_EFFORTS[kind].includes(request.effort)) {
    throw new Error(`Unsupported node agent effort for ${kind}`)
  }
}

function schemaJson(schema: object): string {
  const { $schema: _meta, ...body } = schema as Record<string, unknown>
  const remaining: object[] = [body]
  while (remaining.length) {
    const value = remaining.pop()
    if (value === undefined) break
    for (const [key, child] of Object.entries(value)) {
      if (
        ['$ref', '$dynamicRef', '$recursiveRef', '$id'].includes(key) &&
        !(typeof child === 'string' && child.startsWith('#'))
      ) {
        throw new Error('Node agent output schema cannot reference external resources')
      }
      if (child !== null && typeof child === 'object') remaining.push(child)
    }
  }
  const json = JSON.stringify(body)
  if (Buffer.byteLength(json) > 64 * 1024) throw new Error('Node agent output schema is too large')
  return json
}

function providerArgv(
  kind: HarnessKind,
  input: string,
  request: WorkspaceAgentRequest,
  sessionId: string | null,
): string[] {
  const instructions = `The task checkout is available only through the workspace MCP tools. Run all task commands with the run tool in /workspace. The provider process directory is not the task checkout. Use ask for a blocking question to the operator during implementation and git_request for merge-base or an authorized local checkpoint. Never write directly to Git metadata.\n\n${request.systemPrompt ?? ''}`
  const schema = request.outputSchema === undefined ? undefined : schemaJson(request.outputSchema)
  if (kind === 'codex') {
    storeInput(input, 'config.toml', codexConfig(instructions))
    if (schema) storeInput(input, 'schema.json', schema)
    return [
      'codex',
      'exec',
      '--json',
      '--strict-config',
      '--ignore-rules',
      '--skip-git-repo-check',
      ...(request.model ? ['--model', request.model] : []),
      ...(request.effort ? ['-c', `model_reasoning_effort=${request.effort}`] : []),
      ...(schema ? ['--output-schema', `${inputDir}/schema.json`] : []),
      ...(sessionId ? ['resume', sessionId] : []),
      '-',
    ]
  }
  storeInput(input, 'instructions.txt', instructions)
  return [
    'claude',
    ...claudeFlags,
    '--append-system-prompt-file',
    `${inputDir}/instructions.txt`,
    ...(request.model ? ['--model', request.model] : []),
    ...(request.effort ? ['--effort', request.effort] : []),
    ...(schema ? ['--json-schema', schema] : []),
    ...(sessionId ? ['--resume', sessionId] : []),
  ]
}

function statePaths(profile: Profile, config: NodeConfig, label: string): Paths {
  privateDir(join(config.stateDir, 'harness'))
  privateDir(harnessRoot(config))
  const attempt = privateDir(attemptHome(config, label))
  const home = privateDir(join(attempt, `${profile.kind}-${digest(profile.loginDir).slice(0, 16)}`))
  const input = mkdtempSync(join(attempt, 'i-'))
  const socket = join(input, 'mcp')
  if (Buffer.byteLength(socket) >= 108) {
    rmSync(input, { recursive: true, force: true })
    throw new HarnessFailure('Node state_dir is too long for its private MCP Unix socket')
  }
  if (profile.kind === 'codex') {
    // Recent Codex releases only honor this opt-out as a managed requirement.
    storeInput(input, 'requirements.toml', '[features]\nunified_exec = false\n')
  }
  return { home, input, socket }
}

type Paths = { home: string; input: string; socket: string }

async function podmanLocalImage(profile: Profile, signal: AbortSignal): Promise<string> {
  const opts = { timeoutMs, signal }
  const info = await exec(podman(['info', '--format', '{{.Host.Security.Rootless}}']), opts)
  if (info.exitCode !== 0 || info.stdout.trim() !== 'true') {
    throw new HarnessFailure(
      'Node harness requires local rootless Podman with default host mounts disabled',
    )
  }
  const result = await exec(
    podman(['image', 'inspect', '--format', '{{.Id}}', '--', profile.image]),
    opts,
  )
  const id = result.stdout.trim()
  if (result.exitCode !== 0 || !/^(?:sha256:)?[0-9a-f]{64}$/.test(id)) {
    throw new HarnessFailure('Node harness profile image is not installed locally')
  }
  return id
}

function containerCommand(
  profile: Profile,
  config: NodeConfig,
  paths: Paths,
  label: string,
  name: string,
  image: string,
  argv: string[],
  offline: boolean,
): string[] {
  if (Object.values(paths).some((path) => /[:\r\n]/.test(path))) {
    throw new Error('Node harness state directory path is not a valid Podman bind path')
  }
  return podman([
    'create',
    '--interactive',
    '--pull=never',
    '--image-volume=ignore',
    '--http-proxy=false',
    '--env-host=false',
    '--unsetenv-all',
    '--log-driver=none',
    '--read-only',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--userns=keep-id',
    '--pid=private',
    '--ipc=private',
    '--systemd=false',
    '--no-hosts',
    '--workdir',
    cwd,
    `--network=${offline ? 'none' : 'pasta:--no-map-gw,-t,none,-u,none,-T,none,-U,none'}`,
    `--cpus=${config.limits.cpu}`,
    `--memory=${config.limits.memoryMiB}m`,
    `--pids-limit=${config.limits.pids}`,
    '--tmpfs',
    `${cwd}:ro,nodev,nosuid,noexec`,
    '--tmpfs',
    `/etc/${profile.kind === 'codex' ? 'codex' : 'claude-code'}:ro,nodev,nosuid,noexec`,
    '--volume',
    `${paths.home}:${homeDir}:rw,Z`,
    '--volume',
    `${paths.input}:${inputDir}:ro,Z`,
    ...(profile.kind === 'codex'
      ? [
          '--volume',
          `${paths.input}/config.toml:${homeDir}/config.toml:ro,Z`,
          '--volume',
          `${paths.input}/requirements.toml:/etc/codex/requirements.toml:ro,Z`,
        ]
      : []),
    ...Object.entries(nodeSandboxOwner(config)).flatMap(([key, value]) => [
      '--label',
      `${key}=${value}`,
    ]),
    '--label',
    `io.amagi.attempt=${label}`,
    '--name',
    name,
    '--entrypoint',
    '/usr/bin/env',
    '--',
    image,
    '-i',
    `PATH=${providerPath}`,
    `HOME=${homeDir}`,
    'LANG=C.UTF-8',
    ...(profile.kind === 'codex' ? [`CODEX_HOME=${homeDir}`] : claudeEnv),
    ...argv,
  ])
}

async function createContainer(argv: string[], signal: AbortSignal): Promise<void> {
  const result = await exec(argv, { timeoutMs, signal })
  if (result.exitCode !== 0 || !/^[0-9a-f]{64}$/.test(result.stdout.trim())) {
    throw new HarnessFailure(
      'Could not create the isolated node harness container from the local profile image',
    )
  }
}

async function removeContainer(name: string): Promise<void> {
  const result = await exec(podman(['rm', '--force', '--ignore', '--time=0', name]), { timeoutMs })
  if (result.exitCode !== 0)
    throw new HarnessFailure('Could not remove the owned node harness container')
}

function startArgv(name: string): string[] {
  return podman(['start', '--attach', '--interactive', name])
}

async function preflight(
  profile: Profile,
  config: NodeConfig,
  paths: Paths,
  label: string,
  image: string,
  credential: string,
  signal: AbortSignal,
): Promise<void> {
  const name = `amagi-auth-check-${randomUUID()}`
  // The probe uses no network, prompts, model requests, or credential output beyond auth status.
  const script = `
ver=$("$1" --version) || exit 51
printf '%s\\n' "$ver"
if [ "$1" = codex ]; then
  codex exec --help >/tmp/amagi-help || exit 52
  for flag in --strict-config --ignore-rules --output-schema --skip-git-repo-check; do
    grep -Fq -- "$flag" /tmp/amagi-help || exit 52
  done
  codex features list >/tmp/amagi-features || exit 52
  for feature in ${codexDisabled.join(' ')}; do
    grep -Eq "^$feature[[:space:]].*[[:space:]]false$" /tmp/amagi-features || exit 52
  done
  test -r ${homeDir}/auth.json && test -r /proc/self/environ || exit 53
  sandbox_subcommand=
  if codex sandbox --help | grep -Eq '^[[:space:]]+linux[[:space:]]'; then
    sandbox_subcommand=linux
  fi
  result=$(codex sandbox $sandbox_subcommand -- /bin/sh -eu -c 'test ! -r ${homeDir}/auth.json; test ! -r /proc/self/environ; test ! -w ${inputDir}; printf amagi-confined') || exit 53
  test "$result" = amagi-confined || exit 53
else
  "$@" --init-only >/dev/null 2>&1 || exit 52
fi
printf '%s\\n' '{"jsonrpc":"2.0","id":1,"method":"ping"}' | ${nodeToolCommand.join(' ')} | grep -Fxq '{"jsonrpc":"2.0","id":1,"result":{}}' || exit 54
"$1" login status 2>&1 || exit 55
`
  const cli = profile.kind === 'codex' ? ['codex'] : ['claude', ...claudeFlags]
  const code =
    profile.kind === 'codex' ? script : script.replace('"$1" login status 2>&1', '"$1" auth status')
  try {
    await createContainer(
      containerCommand(
        profile,
        config,
        paths,
        label,
        name,
        image,
        ['/bin/sh', '-c', code, 'amagi', ...cli],
        true,
      ),
      signal,
    )
    const result = await exec(startArgv(name), { timeoutMs, signal })
    const failures: Record<number, string> = {
      51: 'The local image does not have the requested native provider CLI',
      52: 'The native provider CLI does not support the required tool isolation settings',
      53: 'Codex Linux sandbox did not enforce the credential and proc deny rules',
      54: 'The local image could not reach the private MCP socket with /usr/bin/socat',
      55: 'The profile is not signed in to a local native subscription',
    }
    if (result.exitCode !== 0) {
      throw new HarnessFailure(
        failures[result.exitCode] ?? 'The offline node harness readiness probe failed',
      )
    }
    const newline = result.stdout.indexOf('\n')
    const versionLine = result.stdout.slice(0, newline).trim()
    const stdout = result.stdout.slice(newline + 1)
    if (profile.kind === 'claude') {
      const version = /^(\d+)\.(\d+)\.(\d+) \(Claude Code\)$/.exec(versionLine)
      if (
        !version ||
        Number(version[1]) !== 2 ||
        Number(version[2]) !== 1 ||
        Number(version[3]) < 285
      ) {
        throw new HarnessFailure(
          'Claude Code 2.1.285 or a later 2.1 release is required for isolated native sessions',
        )
      }
    } else if (!/^codex-cli \d+\.\d+\.\d+$/.test(versionLine)) {
      throw new HarnessFailure('The image did not report a supported native Codex CLI version')
    }
    if (!nativeNodeAuth(profile.kind, { exitCode: 0, stdout, stderr: '' })) {
      throw new HarnessFailure(
        profile.kind === 'codex'
          ? 'Codex must be signed in using ChatGPT'
          : 'Claude must use native claude.ai subscription authentication',
      )
    }
    if (profile.kind === 'claude') {
      const auth = parseObject(stdout)
      const fallback = object(parseObject(credential)?.claudeAiOauth)?.subscriptionType
      const subscription = auth?.subscriptionType ?? fallback
      // Teams and Enterprise can auto-load overriding remote hooks, env and MCP servers.
      if (
        typeof subscription !== 'string' ||
        !['pro', 'max', 'ultra'].includes(subscription.toLowerCase())
      ) {
        throw new HarnessFailure(
          'Claude requires a personal Pro, Max, or Ultra login; managed or unidentified plans cannot be isolated',
        )
      }
    }
  } finally {
    await removeContainer(name)
  }
}

const credentialName = (profile: Profile) =>
  profile.kind === 'codex' ? 'auth.json' : '.credentials.json'

export async function nodeHarnessStatus(
  profile: Profile,
  config: NodeConfig,
): Promise<{ ready: boolean; reason?: string }> {
  const label = `probe-${randomUUID()}`
  const controller = new AbortController()
  let stopBridge: (() => Promise<void>) | undefined
  try {
    try {
      const paths = statePaths(profile, config, label)
      const source = join(profile.loginDir, credentialName(profile))
      const credential = nativeCredentials(profile.kind, readPrivateAuth(source))
      atomicWrite(join(paths.home, credentialName(profile)), credential)
      if (profile.kind === 'codex') storeInput(paths.input, 'config.toml', codexConfig(''))
      const image = await podmanLocalImage(profile, controller.signal)
      stopBridge = await startNodeToolBridge(paths.socket, null, true, controller.signal)
      await preflight(profile, config, paths, label, image, credential, controller.signal)
      return { ready: true }
    } finally {
      controller.abort()
      try {
        await stopBridge?.()
      } finally {
        removeNodeHarnessState(config, label)
      }
    }
  } catch (error) {
    return {
      ready: false,
      reason:
        error instanceof HarnessFailure
          ? error.message
          : 'Could not verify the native harness image, private login file, or MCP bridge',
    }
  }
}

export async function startNodeAgent(
  profile: Profile,
  config: NodeConfig,
  sandbox: NodeSandbox,
  request: WorkspaceAgentRequest,
  sessionId: string | null,
  signal: AbortSignal,
  interact?: RequestNodeInteraction,
): Promise<AgentProcess> {
  validateAgentInput(profile.kind, request, sessionId)
  const loginDir = realpathSync(profile.loginDir)
  const source = join(loginDir, credentialName(profile))
  const seat = await acquireSeat(`amagi:node-native:${digest(source)}`, { signal, maxWaitMs: null })
  const controller = new AbortController()
  const lifetime = AbortSignal.any([signal, controller.signal])
  const name = `amagi-harness-${randomUUID()}`
  let stopBridge: (() => Promise<void>) | undefined
  let paths: Paths | undefined
  let authPath: string | undefined
  let original: string | undefined
  let started = false
  let finished = false
  let creating = false
  let removal: Promise<void> | undefined
  const remove = () => {
    if (!creating) return undefined
    removal ??= removeContainer(name)
    return removal
  }
  const cleanup = async () => {
    try {
      controller.abort()
      await Promise.all([remove(), stopBridge?.()])
      if (started && authPath && original !== undefined) {
        const updated = nativeCredentials(profile.kind, readPrivateAuth(authPath))
        if (
          updated !== nativeCredentials(profile.kind, original) &&
          readPrivateAuth(source) === original
        ) {
          atomicWrite(source, JSON.stringify({ ...parseObject(original), ...parseObject(updated) }))
        }
      }
    } finally {
      try {
        if (authPath) rmSync(authPath, { force: true })
        if (paths) rmSync(paths.input, { recursive: true, force: true })
      } finally {
        seat.release()
      }
    }
  }
  try {
    lifetime.throwIfAborted()
    paths = statePaths({ ...profile, loginDir }, config, sandbox.label)
    authPath = join(paths.home, credentialName(profile))
    original = readPrivateAuth(source)
    const credential = nativeCredentials(profile.kind, original)
    atomicWrite(authPath, credential)
    const argv = providerArgv(profile.kind, paths.input, request, sessionId)
    const image = await podmanLocalImage(profile, lifetime)
    stopBridge = await startNodeToolBridge(
      paths.socket,
      sandbox,
      request.permissions === 'read-only',
      lifetime,
      interact,
    )
    await preflight(profile, config, paths, sandbox.label, image, credential, lifetime)
    creating = true
    await createContainer(
      containerCommand(profile, config, paths, sandbox.label, name, image, argv, false),
      lifetime,
    )
    lifetime.throwIfAborted()
    const translator = profile.kind === 'codex' ? new CodexTranslator() : new NodeClaudeTranslator()
    const agent = spawnAgent(startArgv(name), { cwd: '/', prompt: request.prompt }, translator, {
      podman: true,
      seat: null,
      effort: request.effort ?? null,
      model: () =>
        translator instanceof ClaudeTranslator ? translator.model : (request.model ?? null),
      stdin: request.prompt,
    })
    started = true
    const kill = async () => {
      controller.abort()
      await Promise.all([finished ? undefined : agent.kill(), remove()])
    }
    const onAbort = () => {
      void kill().catch(() => {})
    }
    const done = agent.done
      .then((outcome) => ({
        ...outcome,
        stderr: outcome.exitCode === 0 ? '' : 'The isolated native harness exited unsuccessfully',
      }))
      .finally(async () => {
        finished = true
        signal.removeEventListener('abort', onAbort)
        await cleanup()
      })
    void done.catch(() => {})
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
    return {
      get pid() {
        return agent.pid
      },
      get model() {
        return agent.model
      },
      get sessionId() {
        return agent.sessionId ?? null
      },
      effort: agent.effort,
      events: agent.events,
      done,
      kill: async () => {
        await kill()
        await done
      },
    }
  } catch (error) {
    await cleanup()
    throw error
  }
}

class NodeClaudeTranslator extends ClaudeTranslator {
  override push(raw: unknown) {
    const message = object(raw)
    return super.push(
      message?.type === 'result' && message.is_error !== true && 'structured_output' in message
        ? { ...message, result: JSON.stringify(message.structured_output) }
        : raw,
    )
  }
}
