import { realpathSync } from 'node:fs'
import { type ExecOptions, type ExecResult, readText } from '@amagi/core'

const commonTools = [
  'awk',
  'cat',
  'cmp',
  'cp',
  'cut',
  'date',
  'diff',
  'env',
  'find',
  'grep',
  'head',
  'jq',
  'ls',
  'mkdir',
  'mv',
  'rm',
  'sed',
  'sleep',
  'sort',
  'tail',
  'touch',
  'tr',
  'wc',
]
const guestEnv = {
  HOME: '/home/lab',
  PATH: '/bin',
  TMPDIR: '/tmp',
  LANG: 'C',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
}

function toolMounts(): string[] {
  const mounts = ['/lib', '/lib64', '/usr/lib', '/usr/lib64', '/etc/ld.so.cache'].flatMap(
    (path) => ['--ro-bind-try', path, path],
  )
  const nixPackages = new Set<string>()
  for (const name of ['bash', 'git', ...commonTools]) {
    const found = Bun.which(name)
    if (found === null) {
      if (name === 'bash' || name === 'git') throw new Error(`Workflow lab requires ${name}`)
      continue
    }
    const path = realpathSync(found)
    const pkg = /^\/nix\/store\/[^/]+/.exec(path)?.[0]
    if (pkg === undefined) {
      mounts.push('--ro-bind', path, `/bin/${name}`)
    } else {
      nixPackages.add(pkg)
      mounts.push('--symlink', path, `/bin/${name}`)
    }
  }
  if (nixPackages.size > 0) {
    // Mount only tool dependencies: the rest of the store can contain local source snapshots.
    const nixStore = Bun.which('nix-store')
    if (nixStore === null) throw new Error('Workflow lab requires nix-store for Nix tools')
    const result = Bun.spawnSync([nixStore, '--query', '--requisites', ...nixPackages], {
      env: { HOME: '/nonexistent', NIX_CONF_DIR: '/nonexistent' },
    })
    if (!result.success) {
      throw new Error(`Workflow lab cannot resolve Nix tools: ${result.stderr.toString().trim()}`)
    }
    for (const path of result.stdout.toString().trim().split('\n')) {
      if (path.startsWith('/nix/store/')) mounts.push('--ro-bind', path, path)
    }
  }
  return mounts
}

export function createLabSandbox(repo: string, shutdown: AbortSignal) {
  const bwrap = Bun.which('bwrap')
  if (process.platform !== 'linux' || bwrap === null) {
    throw new Error('Workflow lab requires Linux with bubblewrap (bwrap) and user namespaces')
  }
  const sandbox = [
    bwrap,
    '--unshare-all',
    '--unshare-user',
    '--disable-userns',
    '--new-session',
    '--die-with-parent',
    '--clearenv',
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    '--tmpfs',
    '/tmp',
    '--dir',
    guestEnv.HOME,
    '--dir',
    '/bin',
    '--dir',
    '/usr/bin',
    '--bind',
    repo,
    '/repo',
    '--chdir',
    '/repo',
    ...toolMounts(),
    '--symlink',
    '/bin/bash',
    '/bin/sh',
    '--symlink',
    '/bin/env',
    '/usr/bin/env',
  ]
  async function run(args: string[], options: ExecOptions = {}): Promise<ExecResult> {
    const env = Object.entries({ ...guestEnv, ...options.env }).flatMap(([name, value]) => [
      '--setenv',
      name,
      value,
    ])
    const signal = options.signal ? AbortSignal.any([shutdown, options.signal]) : shutdown
    const proc = Bun.spawn([...sandbox, ...env, '--', ...args], {
      cwd: '/',
      env: {},
      stdin: options.stdin === undefined ? 'ignore' : new TextEncoder().encode(options.stdin),
      stdout: 'pipe',
      stderr: 'pipe',
      signal,
      timeout: options.timeoutMs ?? 60_000,
      killSignal: 'SIGKILL',
      maxBuffer: 8 * 1024 * 1024,
    })
    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      readText(proc.stdout, signal, options.onOutput),
      readText(proc.stderr, signal, options.onOutput),
    ])
    return { exitCode, stdout, stderr }
  }
  return {
    runCommand: (command: string, options: ExecOptions) =>
      run(['/bin/bash', '--noprofile', '--norc', '-c', command], options),
    git: (...args: string[]) => run(['/bin/git', '--no-pager', ...args]),
  }
}
