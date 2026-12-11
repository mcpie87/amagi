import { existsSync, realpathSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

function runGitConfig(
  args: string[],
  cwd: string | undefined,
  env: NodeJS.ProcessEnv,
): { exitCode: number; stdout: string } | null {
  const git = Bun.which('git')
  if (git === null || !existsSync(git)) return null
  try {
    const r = Bun.spawnSync([git, 'config', ...args], {
      ...(cwd === undefined ? {} : { cwd }),
      env,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    return { exitCode: r.exitCode, stdout: r.stdout?.toString() ?? '' }
  } catch {
    return null
  }
}

/** Values of credential.*.helper entries, trimmed, in config order. */
function credentialHelperItems(cwd: string | undefined, env: NodeJS.ProcessEnv): string[] {
  const r = runGitConfig(['--null', '--get-regexp', '^credential\\..*helper$'], cwd, env)
  if (r === null || r.exitCode !== 0) return []
  return r.stdout.split('\0').flatMap((item) => {
    const newline = item.indexOf('\n')
    return newline < 0 ? [] : [item.slice(newline + 1).trim()]
  })
}

/** `--null --show-origin` records as [key, value] pairs; null when a record is malformed. */
function configRecords(stdout: string): [string, string][] | null {
  const records = stdout.split('\0')
  const pairs: [string, string][] = []
  for (let i = 0; i + 1 < records.length; i += 2) {
    const record = records[i + 1] ?? ''
    const sep = record.indexOf('\n')
    if (sep < 0) return null
    pairs.push([record.slice(0, sep), record.slice(sep + 1)])
  }
  return pairs
}

export function gitScopeConfigPaths(
  scope: 'global' | 'system',
  cwd: string | undefined,
  env: NodeJS.ProcessEnv,
): string[] {
  const r = runGitConfig(
    [`--${scope}`, '--includes', '--show-origin', '--name-only', '--list', '--null'],
    cwd,
    env,
  )
  if (r === null || r.exitCode !== 0) return []
  return r.stdout
    .split('\0')
    .flatMap((record, index) =>
      index % 2 === 0 && record.startsWith('file:') ? [record.slice('file:'.length)] : [],
    )
}

export function configuredHelperPaths(
  cwd?: string,
  env: NodeJS.ProcessEnv = process.env,
  home = env.HOME ?? homedir(),
): string[] {
  const git = Bun.which('git')
  if (git === null || !existsSync(git)) return []
  const paths: string[] = []
  for (const raw of credentialHelperItems(cwd, env)) {
    let command = raw
    const shellCommand = command.startsWith('!')
    if (shellCommand) command = command.slice(1).trimStart()
    const commands = shellCommand ? nestedShellCommands(command) : [command]
    const candidates = commands.flatMap((nested) => helperPathReferences(nested, cwd, home))
    for (const nested of commands) {
      const words = helperWords(nested)
      const commandIndex = helperCommandIndex(words)
      const first = words[commandIndex] ?? ''
      const executableName = first.startsWith('~/') ? join(home, first.slice(2)) : first
      if (shellCommand && first && !shellBuiltins.has(first) && !isAbsolute(executableName)) {
        if (['sh', 'bash', 'zsh', 'dash'].includes(first)) continue
        const pathEnv = { PATH: env.PATH ?? process.env.PATH ?? '' }
        const executable = Bun.which(executableName, pathEnv)
        if (executable === null)
          throw new Error(`configured Git credential helper is not resolvable: ${first}`)
        candidates.push(executable)
      }
      if (!shellCommand && !isAbsolute(first) && /^[A-Za-z0-9._-]+$/.test(first)) {
        if (
          first !== 'store' &&
          first !== 'git-credential-store' &&
          first !== 'cache' &&
          first !== 'git-credential-cache'
        ) {
          const pathEnv = { PATH: env.PATH ?? process.env.PATH ?? '' }
          const named = Bun.which(`git-credential-${first}`, pathEnv)
          const executable = Bun.which(first, pathEnv)
          if (named !== null) candidates.push(named)
          else if (executable !== null) candidates.push(executable)
          else throw new Error(`configured Git credential helper is not resolvable: ${first}`)
        }
      }
    }
    for (const path of candidates) {
      if (!existsSync(path)) continue
      const real = realpathSync(path)
      if (
        real === realpathSync(git) ||
        ['sh', 'bash', 'zsh', 'env', 'node', 'bun', 'python', 'python3'].includes(basename(real))
      )
        continue
      const systemPath = ['/usr/', '/bin/', '/sbin/', '/nix/store/'].some((prefix) =>
        real.startsWith(prefix),
      )
      if (systemPath && !basename(real).startsWith('git-credential-')) continue
      if (statSync(real).isFile()) paths.push(path)
    }
  }
  return paths
}

function nestedShellCommands(command: string): string[] {
  const commands = [command]
  for (let i = 0; i < commands.length; i++) {
    const words = helperWords(commands[i] ?? '')
    const shellIndex = helperCommandIndex(words)
    const shell = basename(words[shellIndex] ?? '')
    if (!['sh', 'bash', 'zsh', 'dash'].includes(shell)) continue
    const cFlag = words.indexOf('-c', shellIndex + 1)
    const nested = cFlag < 0 ? undefined : words[cFlag + 1]
    if (cFlag >= 0 && !nested)
      throw new Error('configured Git credential helper shell command cannot be resolved')
    if (nested) {
      if (/[;&|\n`]|\$\(/.test(nested))
        throw new Error('configured Git credential helper shell command cannot be resolved')
      commands.push(nested)
    }
  }
  return commands
}

function helperCommandIndex(words: string[]): number {
  let index = words[0] === 'command' || words[0] === 'exec' ? 1 : 0
  if (words[index] !== 'env') return index
  index++
  const noArg = new Set(['-i', '--ignore-environment'])
  const withArg = new Set(['-u', '--unset', '-C', '--chdir'])
  while (index < words.length) {
    const option = words[index] ?? ''
    if (option === '--') return index + 1
    if (/^[A-Za-z_][A-Za-z0-9_]*=.*/.test(option) || noArg.has(option)) index++
    else if (withArg.has(option)) index += 2
    else if (option.startsWith('--unset=') || option.startsWith('--chdir=')) index++
    else break
  }
  return index
}

const shellBuiltins = new Set(
  ': . alias bg break cd command continue echo eval exec exit export false fc fg getopts hash jobs kill printf pwd read readonly return set shift test times trap true type ulimit umask unalias unset'.split(
    ' ',
  ),
)

function helperWords(command: string): string[] {
  const pattern = /(?:"((?:\\.|[^"\\])*)"|'([^']*)'|([^\s]+))/g
  return [...command.matchAll(pattern)].map((m) =>
    (m[1] ?? m[2] ?? m[3] ?? '').replace(/\\(.)/g, '$1'),
  )
}

function helperPathReferences(command: string, cwd?: string, home = homedir()): string[] {
  return helperWords(command).flatMap((word) => {
    const candidate = word.replace(/[;,|&)}]+$/, '')
    if (!candidate || candidate.startsWith('-')) return []
    const expanded = candidate.startsWith('~/') ? join(home, candidate.slice(2)) : candidate
    if (isAbsolute(expanded)) return [expanded]
    if (expanded.startsWith('./') || expanded.startsWith('../'))
      return [resolve(cwd ?? process.cwd(), expanded)]
    return []
  })
}

function expandCredentialPath(path: string, env: NodeJS.ProcessEnv, home: string): string {
  const xdg = env.XDG_CONFIG_HOME ?? join(home, '.config')
  const xdgCache = env.XDG_CACHE_HOME ?? join(home, '.cache')
  const expanded = path
    .replace(/\$\{HOME\}|\$HOME/g, home)
    .replace(/\$\{XDG_CONFIG_HOME\}|\$XDG_CONFIG_HOME/g, xdg)
    .replace(/\$\{XDG_CACHE_HOME\}|\$XDG_CACHE_HOME/g, xdgCache)
  return expanded === '~'
    ? home
    : expanded.startsWith('~/')
      ? join(home, expanded.slice(2))
      : expanded
}

function helperWordLists(cwd: string | undefined, env: NodeJS.ProcessEnv): string[][] {
  const lists: string[][] = []
  for (const raw of credentialHelperItems(cwd, env)) {
    const command = raw.startsWith('!') ? raw.slice(1).trimStart() : raw
    for (const nested of nestedShellCommands(command)) lists.push(helperWords(nested))
  }
  return lists
}

function resolveCredentialPath(
  value: string,
  cwd: string | undefined,
  env: NodeJS.ProcessEnv,
  home: string,
): string {
  const expanded = expandCredentialPath(value, env, home)
  return isAbsolute(expanded) ? expanded : resolve(cwd ?? process.cwd(), expanded)
}

/**
 * Values of `flag` (both `--flag=x` and `--flag x`) in credential helpers whose
 * executable matches `matches`; `onValue` receives each raw value, and an
 * empty or missing value throws only when `throwOnEmpty` is set.
 */
function credentialFlagValues(
  cwd: string | undefined,
  env: NodeJS.ProcessEnv,
  flag: string,
  matches: (words: string[]) => number,
  throwOnEmpty: boolean,
  onValue: (value: string) => void,
): void {
  for (const words of helperWordLists(cwd, env)) {
    const start = matches(words)
    if (start < 0) continue
    for (let i = start + 1; i < words.length; i++) {
      const word = words[i] ?? ''
      const eq = `${flag}=`
      const value = word.startsWith(eq)
        ? word.slice(eq.length)
        : word === flag
          ? words[++i]
          : undefined
      if (value === undefined) continue
      if (value === '') {
        if (throwOnEmpty)
          throw new Error('configured Git credential cache socket cannot be resolved')
        continue
      }
      onValue(value)
    }
  }
}

const afterGitSub =
  (sub: string) =>
  (words: string[]): number => {
    const idx = helperCommandIndex(words)
    return basename(words[idx] ?? '') === 'git' && words[idx + 1] === sub ? idx + 1 : idx
  }

export function configuredCredentialStorePaths(
  cwd?: string,
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): string[] {
  const paths: string[] = []
  const atStore = afterGitSub('credential-store')
  credentialFlagValues(
    cwd,
    env,
    '--file',
    (words) => {
      const idx = atStore(words)
      const name = basename(words[idx] ?? '')
      return name === 'store' ||
        name === 'git-credential-store' ||
        (name === 'credential-store' && words[idx - 1] === 'git')
        ? idx
        : -1
    },
    false,
    (value) => paths.push(resolveCredentialPath(value, cwd, env, home)),
  )
  return paths
}

export function configuredCredentialCachePaths(
  cwd: string | undefined,
  env: NodeJS.ProcessEnv,
  home: string,
): string[] {
  const paths: string[] = []
  const atCache = afterGitSub('credential-cache')
  const sharedParents = new Set([
    '/tmp',
    '/var/tmp',
    '/private/tmp',
    '/run',
    '/var/run',
    tmpdir(),
    home,
    env.XDG_CACHE_HOME ?? join(home, '.cache'),
  ])
  credentialFlagValues(
    cwd,
    env,
    '--socket',
    (words) => {
      const idx = atCache(words)
      return ['cache', 'git-credential-cache', 'credential-cache'].includes(
        basename(words[idx] ?? ''),
      )
        ? idx
        : -1
    },
    true,
    (value) => {
      const path = resolveCredentialPath(value, cwd, env, home)
      if (existsSync(path)) {
        paths.push(path)
        return
      }
      const parent = dirname(path)
      if (
        !sharedParents.has(resolve(parent)) &&
        existsSync(parent) &&
        statSync(parent).isDirectory()
      )
        paths.push(parent)
    },
  )
  return paths
}

export function defaultCredentialCachePaths(env: NodeJS.ProcessEnv, homes: string[]): string[] {
  return [
    ...homes.flatMap((home) => [
      join(home, '.git-credential-cache'),
      join(home, '.cache', 'git', 'credential'),
    ]),
    ...(env.XDG_CACHE_HOME ? [join(env.XDG_CACHE_HOME, 'git', 'credential')] : []),
  ]
}

export function configuredHttpCredentialPaths(
  cwd: string | undefined,
  env: NodeJS.ProcessEnv,
  home: string,
): string[] {
  if (Bun.which('git') === null || !existsSync(Bun.which('git') as string)) return []
  function fail(): never {
    throw new Error('Git HTTP credential paths cannot be isolated')
  }
  const r = runGitConfig(
    ['--includes', '--path', '--show-origin', '--null', '--get-regexp', '^http\\..*'],
    cwd !== undefined && existsSync(cwd) ? cwd : undefined,
    env,
  )
  if (r === null) fail()
  if (r.exitCode === 1) return []
  if (r.exitCode !== 0) fail()
  const records = configRecords(r.stdout)
  if (records === null) fail()
  const paths: string[] = []
  for (const [key, value] of records) {
    if (!/^http\.(?:.*\.)?(cookiefile|sslkey|sslcert)$/.test(key) || !value.trim()) continue
    paths.push(resolveCredentialPath(value.trim(), cwd, env, home))
  }
  return paths
}

export function withoutGitConfigOverrides(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith('GIT_CONFIG_')))
}

export function assertNoLocalGitCredentials(cwd: string | undefined, env: NodeJS.ProcessEnv): void {
  if (cwd === undefined) return
  const git = Bun.which('git')
  if (git === null || !existsSync(git)) return
  function fail(): never {
    throw new Error('repository Git config contains credentials that cannot be isolated')
  }
  let repository: ReturnType<typeof Bun.spawnSync>
  try {
    repository = Bun.spawnSync([git, 'rev-parse', '--git-dir'], {
      cwd,
      env,
      stdout: 'pipe',
      stderr: 'pipe',
    })
  } catch {
    return
  }
  if (repository.exitCode !== 0) return
  const r = runGitConfig(
    [
      '--local',
      '--includes',
      '--null',
      '--show-origin',
      '--get-regexp',
      '^(credential\\.password|credential\\..*\\.password|credential(\\..*)?\\.helper|core\\.(sshcommand|askpass)|http\\..*(extraheader|proxy)|remote\\..*\\.(url|pushurl)|url\\..*\\.insteadof)$',
    ],
    cwd,
    env,
  )
  if (r === null) fail()
  if (r.exitCode === 1) return
  if (r.exitCode !== 0) fail()
  const records = configRecords(r.stdout)
  if (records === null) fail()
  for (const [key, value] of records) {
    if (
      key === 'credential.password' ||
      /^credential\..*\.password$/.test(key) ||
      /^http\..*extraheader$/.test(key)
    ) {
      if (value) fail()
      continue
    }
    if (/^credential(\..*)?\.helper$/.test(key)) {
      if (
        value &&
        (!safeCredentialHelpers.has(value.trim()) ||
          (process.platform === 'linux' &&
            ['libsecret', 'manager', 'manager-core'].includes(value.trim())))
      )
        fail()
      continue
    }
    if (/^(http\..*proxy|remote\..*\.(url|pushurl))$/.test(key) && hasHttpUserinfo(value)) fail()
    if ((key === 'core.sshcommand' || key === 'core.askpass') && value.trim()) fail()
    const rewriteBase = /^url\.(.*)\.insteadof$/.exec(key)?.[1]
    if (rewriteBase !== undefined && (hasHttpUserinfo(rewriteBase) || hasHttpUserinfo(value)))
      fail()
  }
}

const safeCredentialHelpers = new Set([
  'cache',
  'libsecret',
  'manager',
  'manager-core',
  'osxkeychain',
  'store',
  'wincred',
])

function hasHttpUserinfo(value: string): boolean {
  try {
    const url = new URL(value)
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      Boolean(url.username || url.password)
    )
  } catch {
    return false
  }
}

export function sensitiveEnvironmentNames(env: NodeJS.ProcessEnv): string[] {
  return Object.keys(env).filter((name) =>
    /^(?:AMAGI_(?:DB|REGISTRY)|AWS_(?:ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN|SECURITY_TOKEN|PROFILE|WEB_IDENTITY_TOKEN_FILE|SHARED_CREDENTIALS_FILE|CONFIG_FILE|CONTAINER_CREDENTIALS_.*)|GOOGLE_APPLICATION_CREDENTIALS|CLOUDSDK_(?:CONFIG|AUTH_CREDENTIAL_FILE_OVERRIDE)|AZURE_(?:CONFIG_DIR|CLIENT_SECRET|CLIENT_CERTIFICATE_PATH|ACCESS_TOKEN|IDENTITY_TOKEN)|DOCKER_CONFIG|KUBECONFIG|GIT_ASKPASS|GIT_SSH(?:_COMMAND)?|SSH_ASKPASS|GIT_CONFIG_.*)$/.test(
      name,
    ),
  )
}

export function environmentCredentialPaths(
  env: NodeJS.ProcessEnv,
  cwd: string | undefined,
  home: string,
): string[] {
  const singlePaths = [
    'AWS_SHARED_CREDENTIALS_FILE',
    'AWS_CONFIG_FILE',
    'AWS_WEB_IDENTITY_TOKEN_FILE',
    'CLOUDSDK_CONFIG',
    'CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE',
    'AZURE_CONFIG_DIR',
    'AZURE_CLIENT_CERTIFICATE_PATH',
    'DOCKER_CONFIG',
    'GOOGLE_APPLICATION_CREDENTIALS',
    'GIT_CONFIG_GLOBAL',
    'GIT_CONFIG_SYSTEM',
  ]
  const values = singlePaths.flatMap((name) => (env[name] ? [env[name] as string] : []))
  if (env.KUBECONFIG) values.push(...env.KUBECONFIG.split(':').filter(Boolean))
  return values.map((value) => {
    const expanded =
      value === '~' ? home : value.startsWith('~/') ? join(home, value.slice(2)) : value
    return resolve(cwd ?? process.cwd(), expanded)
  })
}
