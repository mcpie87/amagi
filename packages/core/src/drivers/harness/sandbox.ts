import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { cacheHome, configHome, expandTilde, hostStateHome, stateHome } from '../../paths.ts'
import { type ServiceForward, startServices } from '../../services.ts'
import { stripHarnessCredentials } from './env.ts'
import {
  assertNoLocalGitCredentials,
  configuredCredentialCachePaths,
  configuredCredentialStorePaths,
  configuredHelperPaths,
  configuredHttpCredentialPaths,
  defaultCredentialCachePaths,
  environmentCredentialPaths,
  gitScopeConfigPaths,
  sensitiveEnvironmentNames,
  withoutGitConfigOverrides,
} from './sandbox-credentials.ts'

export function projectCommandEnv(inheritedEnv: NodeJS.ProcessEnv = process.env) {
  const env = Object.fromEntries(Object.entries(inheritedEnv)) as Record<string, string>
  const secretVariables = Object.keys(env).filter((name) =>
    /^(GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN|GITLAB_(ACCESS_)?TOKEN|FORGEJO_TOKEN|GITEA_SERVER_(TOKEN|USER|PASSWORD|OTP)|TEA_TOKEN|DBUS_SESSION_BUS_ADDRESS|GPG_AGENT_INFO)$/.test(
      name,
    ),
  )
  stripHarnessCredentials(env)
  for (const name of secretVariables) env[name] = ''
  env.SSH_AUTH_SOCK = ''
  return env
}

/**
 * Setup or check command for a worktree, sandboxed in a private network on
 * Linux. Starts the repository's services first and forwards their ports in;
 * `servicesLog` is what that start printed, for the command's output.
 */
export async function sandboxProjectCommand(
  command: string,
  cwd: string,
  inheritedEnv: NodeJS.ProcessEnv = process.env,
) {
  const services = await startServices(cwd)
  const env = projectCommandEnv(inheritedEnv)
  // uvx needs a writable tool dir; the default one under the read-only data
  // dir holds executables the host runs, so it must not become writable.
  env.UV_TOOL_DIR ??= join(
    env.XDG_CACHE_HOME && isAbsolute(env.XDG_CACHE_HOME)
      ? env.XDG_CACHE_HOME
      : join(env.HOME ?? homedir(), '.cache'),
    'uv',
    'check-tools',
  )
  return {
    command: sandboxArgv(['sh', '-c', command], undefined, cwd, env, {
      workspaceOnly: true,
      ...(process.platform === 'linux' ? { network: services.forwards } : {}),
    }),
    env,
    servicesLog: services.log,
  }
}

/**
 * Empty read-only file bound over hidden files on Linux. Lives under the
 * state dir, which is itself hidden, so the agent cannot rewrite it.
 */
export function emptyMaskPath(): string {
  return join(stateHome(), 'amagi', 'sandbox-empty')
}

/** Address inside a private network that pasta answers DNS on, relaying to the host resolver. */
const SANDBOX_DNS = '169.254.1.1'

/**
 * resolv.conf for a private network: the host's search and options lines,
 * with the nameserver swapped for the pasta relay, since a loopback resolver
 * such as systemd-resolved is unreachable from another network namespace.
 */
function sandboxResolvConf(): string | null {
  if (!existsSync('/etc/resolv.conf')) return null
  const kept = readFileSync('/etc/resolv.conf', 'utf8')
    .split('\n')
    .filter((line) => /^(search|domain|options)\s/.test(line))
  const content = [`nameserver ${SANDBOX_DNS}`, ...kept, ''].join('\n')
  const path = join(stateHome(), 'amagi', 'sandbox-resolv.conf')
  if (!existsSync(path) || readFileSync(path, 'utf8') !== content) {
    mkdirSync(dirname(path), { recursive: true })
    const staged = `${path}.${process.pid}`
    writeFileSync(staged, content, { mode: 0o444 })
    renameSync(staged, path)
  }
  return path
}

/**
 * Runs a bwrap argv that waits on fd 4 after reporting its pid on fd 3, attaches
 * pasta to its network namespace, then releases it. pasta gives the sandbox
 * outbound access and forwards each `port:hostPort` from its loopback to the
 * host's; every other host loopback port stays unreachable. Explicit `none`
 * specs matter: pasta's default `auto` mirrors every host listener inside.
 */
const NETNS_LAUNCHER = `set -eu
if ! command -v pasta >/dev/null 2>&1; then
  echo 'amagi: pasta (from passt) is not on PATH; setup and checks need it for their private network' >&2
  exit 127
fi
forwards=$1
shift
dir=$(mktemp -d)
sandbox=
child=
# Exiting closes the block fifo and EOF releases the sandbox, network or not.
# Kill its pid namespace init directly: killing the outer bwrap leaves it running.
trap 'if [ -n "$child" ]; then kill -KILL "$child" 2>/dev/null || true; fi; if [ -n "$sandbox" ]; then kill "$sandbox" 2>/dev/null || true; fi; rm -rf "$dir"' EXIT
mkfifo "$dir/info" "$dir/block"
"$@" 3>"$dir/info" 4<"$dir/block" &
sandbox=$!
exec 5<"$dir/info" 6>"$dir/block"
child=$(sed -n 's/.*"child-pid": *\\([0-9]*\\).*/\\1/p' <&5 | head -n1)
set --
for forward in $forwards; do set -- "$@" -T "$forward"; done
if [ $# -eq 0 ]; then set -- -T none; fi
pasta --config-net --quiet --no-map-gw -t none -u none -U none --dns-forward ${SANDBOX_DNS} "$@" "$child"
printf x >&6
exec 5<&- 6>&-
status=0
wait "$sandbox" || status=$?
sandbox=
child=
exit "$status"
`

/** Prevent the harness from reading the operator's state or forge credentials. */
export function sandboxArgv(
  argv: string[],
  home = homedir(),
  cwd?: string,
  env: NodeJS.ProcessEnv = process.env,
  options: { workspaceOnly?: boolean; network?: readonly ServiceForward[] } = {},
): string[] {
  if (options.workspaceOnly && cwd === undefined)
    throw new Error('workspace sandbox requires a working directory')
  assertNoLocalGitCredentials(cwd, env)
  const effectiveHome = env.HOME ?? home
  const defaultGitEnv = withoutGitConfigOverrides(env)
  const helperDiscoveryEnv = {
    ...defaultGitEnv,
    PATH: [defaultGitEnv.PATH, process.env.PATH].filter(Boolean).join(delimiter),
  }
  const homes = [...new Set([homedir(), home, effectiveHome])]
  const credentialEnvs = [process.env, defaultGitEnv, env]
  const cacheHomes = [
    ...new Set([
      ...homes,
      ...credentialEnvs
        .map((entry) => entry.HOME)
        .filter((path): path is string => path !== undefined),
    ]),
  ]
  const agent = argv[0] === undefined ? null : Bun.which(argv[0])
  const agentReal = agent === null ? null : realpathSync(agent)
  const helpers = [
    ...configuredHelperPaths(cwd),
    ...configuredHelperPaths(cwd, helperDiscoveryEnv, effectiveHome),
    ...configuredHelperPaths(cwd, env, effectiveHome),
  ].filter((path) => realpathSync(path) !== agentReal)
  const hidden = [
    ...helpers,
    ...environmentCredentialPaths(env, cwd, effectiveHome),
    ...homes.map((path) => join(path, '.gitconfig')),
    ...new Set(
      [
        join(
          process.env.XDG_CONFIG_HOME ?? join(process.env.HOME ?? homedir(), '.config'),
          'git',
          'config',
        ),
        join(env.XDG_CONFIG_HOME ?? join(effectiveHome, '.config'), 'git', 'config'),
      ].flatMap((path) => {
        if (!existsSync(path)) return []
        const real = realpathSync(path)
        return [real === path ? path : real]
      }),
    ),
    ...configuredCredentialStorePaths(cwd, process.env, process.env.HOME ?? homedir()),
    ...configuredCredentialStorePaths(cwd, defaultGitEnv, effectiveHome),
    ...configuredCredentialStorePaths(cwd, env, effectiveHome),
    ...credentialEnvs.flatMap((entry) =>
      configuredHttpCredentialPaths(cwd, entry, entry.HOME ?? effectiveHome),
    ),
    ...credentialEnvs.flatMap((entry) =>
      configuredCredentialCachePaths(cwd, entry, entry.HOME ?? effectiveHome),
    ),
    ...credentialEnvs.flatMap((entry) =>
      ['AMAGI_DB', 'AMAGI_REGISTRY'].flatMap((name) => {
        const path = entry[name]
        return path ? [resolve(expandTilde(path))] : []
      }),
    ),
    ...credentialEnvs.flatMap((entry) => defaultCredentialCachePaths(entry, cacheHomes)),
    ...gitScopeConfigPaths('global', cwd, withoutGitConfigOverrides(process.env)),
    ...gitScopeConfigPaths('global', cwd, defaultGitEnv),
    ...gitScopeConfigPaths('global', cwd, env),
    ...gitScopeConfigPaths('system', cwd, withoutGitConfigOverrides(process.env)),
    ...gitScopeConfigPaths('system', cwd, defaultGitEnv),
    ...gitScopeConfigPaths('system', cwd, env),
    ...[stateHome(), hostStateHome()].map((state) => join(state, 'amagi')),
    ...credentialEnvs.flatMap((entry) => {
      const entryHome = entry.HOME ?? effectiveHome
      const xdgState =
        entry.XDG_STATE_HOME && isAbsolute(entry.XDG_STATE_HOME)
          ? entry.XDG_STATE_HOME
          : join(entryHome, '.local', 'state')
      const devState =
        entry.AMAGI_DEV_HOME && isAbsolute(entry.AMAGI_DEV_HOME)
          ? [join(entry.AMAGI_DEV_HOME, 'state', 'amagi')]
          : []
      return [join(xdgState, 'amagi'), ...devState]
    }),
    ...homes.flatMap((path) => [
      join(path, '.ssh'),
      join(path, '.git-credentials'),
      join(path, '.netrc'),
      ...['.aws', '.azure', '.docker', '.kube'].map((name) => join(path, name)),
      join(path, '.config', 'gcloud'),
      join(path, '.config', 'containers', 'auth.json'),
      join(path, 'Library', 'Keychains'),
      join(path, '.gnupg'),
    ]),
    ...credentialEnvs.flatMap((entry) =>
      ['SSH_AUTH_SOCK', 'GH_CONFIG_DIR', 'GLAB_CONFIG_DIR']
        .map((name) => entry[name])
        .filter((path): path is string => path !== undefined && isAbsolute(path)),
    ),
    ...['XDG_RUNTIME_DIR', 'GNUPGHOME']
      .map((name) => env[name])
      .filter((path): path is string => path !== undefined && isAbsolute(path)),
    ...[...homes.map((path) => join(path, '.config')), configHome()].flatMap((base) =>
      ['gh', 'glab-cli', 'tea'].map((name) => join(base, name)),
    ),
    ...(process.platform === 'linux' && typeof process.getuid === 'function'
      ? [join('/run/user', String(process.getuid()))]
      : []),
  ]
  const paths = [
    ...new Set(
      hidden.flatMap((path) => (existsSync(path) ? [path, realpathSync(path)] : [resolve(path)])),
    ),
  ]
  if (process.platform === 'linux') {
    const root = options.workspaceOnly
      ? ['--ro-bind', '/', '/', ...(existsSync('/tmp') ? ['--bind', '/tmp', '/tmp'] : [])]
      : ['--bind', '/', '/']
    const mask = emptyMaskPath()
    if (!existsSync(mask)) {
      mkdirSync(dirname(mask), { recursive: true })
      writeFileSync(mask, '', { mode: 0o444 })
    }
    // Not /dev/null: bwrap binds are nodev, so a masked file would fail with
    // EACCES and libgit2 (nix flakes) refuses to open a repo over an
    // unreadable ~/.gitconfig.
    const mounts = paths
      .filter(existsSync)
      .flatMap((path) =>
        statSync(path).isDirectory() ? ['--tmpfs', path] : ['--ro-bind', mask, path],
      )
    const cache =
      env.XDG_CACHE_HOME && isAbsolute(env.XDG_CACHE_HOME)
        ? env.XDG_CACHE_HOME
        : join(effectiveHome, '.cache')
    // nix and package managers fail on a read-only cache; amagi's own cache
    // holds the other tasks' worktrees, so it stays hidden.
    const workspace = options.workspaceOnly
      ? [
          ...(existsSync(cache) ? ['--bind', cache, cache] : []),
          ...[join(cacheHome(), 'amagi'), join(cache, 'amagi')].flatMap((path) =>
            existsSync(path) ? ['--tmpfs', path] : [],
          ),
          '--bind',
          cwd as string,
          cwd as string,
        ]
      : []
    const unset = sensitiveEnvironmentNames(env).flatMap((name) => ['--unsetenv', name])
    const resolv = options.network === undefined ? null : sandboxResolvConf()
    const network =
      options.network === undefined
        ? []
        : [
            '--unshare-net',
            '--die-with-parent',
            '--info-fd',
            '3',
            '--block-fd',
            '4',
            // bwrap cannot mount over a symlink, and /etc/resolv.conf usually is one.
            ...(resolv === null ? [] : ['--ro-bind', resolv, realpathSync('/etc/resolv.conf')]),
          ]
    const bwrap = [
      'bwrap',
      ...root,
      '--dev-bind',
      '/dev',
      '/dev',
      '--unshare-pid',
      '--unshare-user',
      ...network,
      '--proc',
      '/proc',
      ...workspace,
      ...mounts,
      ...unset,
      '--',
      ...argv,
    ]
    if (options.network === undefined) return bwrap
    const forwards = options.network.map(({ port, hostPort }) => `${port}:${hostPort}`).join(' ')
    return ['sh', '-c', NETNS_LAUNCHER, 'amagi-netns', forwards, ...bwrap]
  }
  if (process.platform === 'darwin') {
    const unset = sensitiveEnvironmentNames(env).flatMap((name) => ['-u', name])
    return [
      'sandbox-exec',
      '-p',
      sandboxExecProfile(paths),
      '/usr/bin/env',
      ...unset,
      '--',
      ...argv,
    ]
  }
  throw new Error(`agent sandbox is unsupported on ${process.platform}`)
}

export function sandboxExecProfile(paths: string[]): string {
  return `(version 1) (allow default) (deny mach-lookup (global-name "com.apple.securityd")) ${paths
    .map((path) => `(deny file-read* file-write* (subpath ${JSON.stringify(path)}))`)
    .join(' ')}`
}
