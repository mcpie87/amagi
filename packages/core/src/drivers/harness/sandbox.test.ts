import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  emptyMaskPath,
  projectCommandEnv,
  sandboxArgv,
  sandboxExecProfile,
  sandboxProjectCommand,
} from './sandbox.ts'

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'amagi-sandbox-'))
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

const GENERIC = 'repository Git config contains credentials that cannot be isolated'
const argv = (repo: string = root, env: NodeJS.ProcessEnv = process.env): string[] =>
  sandboxArgv([process.execPath, '--version'], root, repo, env)
const gitRepo = (parent: string = root): string => {
  const repo = join(parent, 'repo')
  mkdirSync(repo, { recursive: true })
  expect(Bun.spawnSync(['git', 'init', '-q', repo]).exitCode).toBe(0)
  return repo
}
const messageOf = (fn: () => unknown): string => {
  try {
    fn()
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  return ''
}

test('worktree commands omit inherited credentials and desktop keyring sockets', () => {
  const env = projectCommandEnv({
    GH_TOKEN: 'forge-secret',
    SSH_AUTH_SOCK: '/run/user/1000/ssh-agent',
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
  })

  expect(env.GH_TOKEN).toBe('')
  expect(env.SSH_AUTH_SOCK).toBe('')
  expect(env.DBUS_SESSION_BUS_ADDRESS).toBe('')
})

test('builds one macOS deny rule per secret path and blocks Keychain lookup', () => {
  const profile = sandboxExecProfile(['/home/test/.aws', '/home/test/.netrc'])
  expect(profile).toContain('(deny mach-lookup (global-name "com.apple.securityd"))')
  expect(profile).toContain('(deny file-read* file-write* (subpath "/home/test/.aws"))')
  expect(profile).toContain('(deny file-read* file-write* (subpath "/home/test/.netrc"))')
  expect(profile).not.toContain('(subpath "/home/test/.aws") (subpath')
})

test('includes expected paths in macOS deny rules even before they exist', () => {
  const path = join(tmpdir(), 'amagi-future-secret')
  expect(existsSync(path)).toBe(false)
  expect(sandboxExecProfile([path])).toContain(`(subpath ${JSON.stringify(path)})`)
})

test.skipIf(process.platform !== 'darwin')(
  'denies macOS access to sensitive paths created after sandbox setup',
  () => {
    const secret = join(root, 'future-secret')
    const visible = join(root, 'visible')
    const env = { ...process.env, AMAGI_DB: secret }
    const args = sandboxArgv(
      [
        process.execPath,
        '-e',
        `
          const fs = require('node:fs');
          try { fs.readFileSync(${JSON.stringify(secret)}); process.exit(1); }
          catch (error) { if (!['EACCES', 'EPERM'].includes(error.code)) throw error; }
          if (fs.readFileSync(${JSON.stringify(visible)}, 'utf8') !== 'ok') process.exit(2);
          if (process.env.AMAGI_DB !== undefined) process.exit(3);
        `,
      ],
      root,
      root,
      env,
    )

    writeFileSync(secret, 'private')
    writeFileSync(visible, 'ok')
    const result = Bun.spawnSync(args, { env, stderr: 'pipe' })
    expect(result.exitCode).toBe(0)
    expect(result.stderr.toString()).toBe('')
  },
)

test('masks Amagi database and registry overrides and unsets them in the sandbox', () => {
  const database = join(root, 'custom.db')
  const registry = join(root, 'custom-registry.json')
  writeFileSync(database, 'private database')
  writeFileSync(registry, 'private registry')
  const env = { ...process.env, AMAGI_DB: database, AMAGI_REGISTRY: registry }
  const args = argv(root, env)
  const joined = args.join('\0')
  expect(joined).toContain(database)
  expect(joined).toContain(registry)
  if (process.platform === 'linux') {
    expect(joined).toContain('--unsetenv\0AMAGI_DB')
    expect(joined).toContain('--unsetenv\0AMAGI_REGISTRY')
  } else if (process.platform === 'darwin') {
    expect(joined).toContain('-u\0AMAGI_DB')
    expect(joined).toContain('-u\0AMAGI_REGISTRY')
  }
})

test('masks Amagi state paths selected by the child environment', () => {
  const xdgState = join(root, 'xdg-state')
  const devState = join(root, 'dev-home', 'state')
  mkdirSync(join(xdgState, 'amagi'), { recursive: true })
  mkdirSync(join(devState, 'amagi'), { recursive: true })
  const env = {
    ...process.env,
    HOME: root,
    XDG_STATE_HOME: xdgState,
    AMAGI_DEV_HOME: join(root, 'dev-home'),
  }
  const args = argv(root, env)
  const joined = args.join('\0')
  expect(joined).toContain(join(xdgState, 'amagi'))
  expect(joined).toContain(join(devState, 'amagi'))
})

test.skipIf(process.platform !== 'linux' || !existsSync(`/run/user/${process.getuid?.()}`))(
  'masks the conventional user runtime directory without XDG_RUNTIME_DIR',
  () => {
    const runtime = `/run/user/${process.getuid?.()}`
    const env = { ...process.env }
    delete env.XDG_RUNTIME_DIR
    const args = sandboxArgv([process.execPath, '--version'], undefined, process.cwd(), env)
    expect(args.join('\0')).toContain(`--tmpfs\0${runtime}`)
  },
)

test('masks the host SSH agent path even when the child environment removed it', () => {
  const socket = join(root, 'agent.sock')
  writeFileSync(socket, 'socket stand-in')
  const previous = process.env.SSH_AUTH_SOCK
  process.env.SSH_AUTH_SOCK = socket
  const env = { ...process.env }
  delete env.SSH_AUTH_SOCK
  try {
    const args = argv(root, env)
    expect(args.join('\0')).toContain(socket)
  } finally {
    if (previous === undefined) delete process.env.SSH_AUTH_SOCK
    else process.env.SSH_AUTH_SOCK = previous
  }
})

test.skipIf(process.platform !== 'linux' || Bun.which('bwrap') === null)(
  'limits project checks to a writable worktree and temporary files',
  () => {
    const cwdRoot = mkdtempSync(join(process.cwd(), '.amagi-check-sandbox-'))
    const worktree = join(cwdRoot, 'worktree')
    const outside = join(cwdRoot, 'outside')
    mkdirSync(worktree)
    writeFileSync(outside, 'unchanged')
    const sandbox = sandboxArgv(
      [
        process.execPath,
        '-e',
        `
        const fs = require('node:fs');
        try { fs.writeFileSync(${JSON.stringify(outside)}, 'changed'); process.exit(1); }
        catch (error) { if (!['EROFS', 'EACCES'].includes(error.code)) throw error; }
        fs.writeFileSync(${JSON.stringify(join(worktree, 'result'))}, 'ok');
      `,
      ],
      cwdRoot,
      worktree,
      {},
      { workspaceOnly: true },
    )
    try {
      const result = Bun.spawnSync(sandbox, { stderr: 'pipe' })
      expect(result.exitCode).toBe(0)
      expect(readFileSync(outside, 'utf8')).toBe('unchanged')
      expect(readFileSync(join(worktree, 'result'), 'utf8')).toBe('ok')
    } finally {
      rmSync(cwdRoot, { recursive: true, force: true })
    }
  },
)

test.skipIf(process.platform !== 'linux' || Bun.which('bwrap') === null)(
  'never runs a project command whose network pasta failed to attach',
  async () => {
    const bin = join(root, 'bin')
    const worktree = join(root, 'worktree')
    mkdirSync(bin)
    mkdirSync(worktree)
    writeFileSync(join(bin, 'pasta'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` }
    const result = Bun.spawnSync(
      sandboxArgv(['sh', '-c', `sleep 0.3; touch ${join(worktree, 'ran')}`], root, worktree, env, {
        workspaceOnly: true,
        network: [],
      }),
      { env, stderr: 'pipe' },
    )
    await Bun.sleep(600)
    expect(result.exitCode).not.toBe(0)
    expect(existsSync(join(worktree, 'ran'))).toBe(false)
  },
)

test.skipIf(
  process.platform !== 'linux' || Bun.which('bwrap') === null || Bun.which('pasta') === null,
)('gives project checks a private network that reaches only forwarded ports', async () => {
  const listen = (reply: string) =>
    Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        open: (socket) => {
          socket.end(reply)
        },
        data() {},
      },
    })
  const service = listen('service')
  const host = listen('host')
  const cwdRoot = mkdtempSync(join(process.cwd(), '.amagi-check-network-'))
  try {
    const probe = `
      const net = require('node:net');
      const probe = (port) => new Promise((done) => {
        const socket = net.connect(port, '127.0.0.1');
        socket.on('data', (data) => done(data.toString()));
        socket.on('error', () => done('refused'));
      });
      (async () => console.log(JSON.stringify([await probe(5432), await probe(${host.port})])))();
    `
    const proc = Bun.spawn(
      sandboxArgv([process.execPath, '-e', probe], cwdRoot, cwdRoot, process.env, {
        workspaceOnly: true,
        network: [{ port: 5432, hostPort: service.port }],
      }),
      { stdout: 'pipe', stderr: 'pipe' },
    )
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    expect(stderr).toBe('')
    expect(exitCode).toBe(0)
    expect(JSON.parse(stdout)).toEqual(['service', 'refused'])
  } finally {
    service.stop(true)
    host.stop(true)
    rmSync(cwdRoot, { recursive: true, force: true })
  }
})

test.skipIf(process.platform !== 'linux' || Bun.which('bwrap') === null)(
  'gives project checks a writable cache and readable empty masked files',
  () => {
    const home = join(root, 'home')
    const cache = join(root, 'cache')
    const worktree = join(cache, 'amagi', 'worktrees', 'task')
    const other = join(cache, 'amagi', 'worktrees', 'other')
    mkdirSync(home)
    mkdirSync(worktree, { recursive: true })
    mkdirSync(other)
    writeFileSync(join(home, '.gitconfig'), '[user]\n  name = host\n')
    const sandbox = sandboxArgv(
      [
        process.execPath,
        '-e',
        `
        const fs = require('node:fs');
        if (fs.readFileSync(${JSON.stringify(join(home, '.gitconfig'))}, 'utf8') !== '') process.exit(1);
        if (fs.existsSync(${JSON.stringify(other)})) process.exit(2);
        fs.mkdirSync(${JSON.stringify(join(cache, 'nix'))});
      `,
      ],
      home,
      worktree,
      { HOME: home, XDG_CACHE_HOME: cache },
      { workspaceOnly: true },
    )
    const result = Bun.spawnSync(sandbox, { stderr: 'pipe' })
    expect(result.stderr.toString()).toBe('')
    expect(result.exitCode).toBe(0)
    expect(existsSync(join(cache, 'nix'))).toBe(true)
  },
)

test('points uv tools of project commands into the writable cache', async () => {
  expect((await sandboxProjectCommand('true', root, { HOME: root })).env.UV_TOOL_DIR).toBe(
    join(root, '.cache', 'uv', 'check-tools'),
  )
  expect(
    (await sandboxProjectCommand('true', root, { HOME: root, UV_TOOL_DIR: '/opt/tools' })).env
      .UV_TOOL_DIR,
  ).toBe('/opt/tools')
})

test('rejects credential values in repository Git config and included files', () => {
  const repo = join(root, 'repo')
  const config = join(root, 'included')
  mkdirSync(repo)
  const init = Bun.spawnSync(['git', 'init', '-q', repo], { stderr: 'pipe' })
  expect(init.exitCode).toBe(0)
  for (const [kind, value] of [
    ['credential', 'synthetic-password'],
    ['include', 'Authorization: Bearer synthetic-token'],
    ['includeIf', 'Authorization: Bearer synthetic-token'],
  ]) {
    if (kind === 'include' || kind === 'includeIf') {
      const include =
        kind === 'include' ? '[include]\n' : `[includeIf "gitdir/i:${join(repo, '.git')}"]\n`
      writeFileSync(config, `[http]\n  extraHeader = ${value}\n`)
      writeFileSync(join(repo, '.git', 'config'), `${include}  path = ${config}\n`)
    } else {
      writeFileSync(join(repo, '.git', 'config'), `[credential]\n  password = ${value}\n`)
    }
    expect(() => argv(repo)).toThrow(GENERIC)
  }
})

test('allows ordinary repository and linked-worktree Git config', () => {
  const repo = gitRepo()
  writeFileSync(
    join(repo, '.git', 'config'),
    `[core]\n  worktree = ${repo}\n[branch "main"]\n  remote = origin\n[remote "origin"]\n  url = https://example.test/repo.git\n[credential]\n  helper = store\n`,
  )
  expect(() => argv(repo)).not.toThrow()
})

test.skipIf(process.platform !== 'linux')(
  'rejects repository Git config using Linux keyring helpers',
  () => {
    const repo = gitRepo()

    for (const helper of ['libsecret', 'manager', 'manager-core']) {
      writeFileSync(
        join(repo, '.git', 'config'),
        `[credential]\n  helper = ${helper}\n  credentialStore = secretservice\n`,
      )
      expect(() => argv(repo)).toThrow(GENERIC)
    }
  },
)

test.skipIf(process.platform !== 'linux')(
  'masks HTTP cookie, client key, and certificate paths from Git config scopes',
  () => {
    const repo = join(root, 'repo')
    const globalConfig = join(root, 'global-config')
    const includedConfig = join(root, 'included-config')
    const cookieFile = join(root, 'cookies')
    const sslKey = join(root, 'client.key')
    const sslCert = join(root, 'client.pem')
    const sslCertTarget = join(root, 'client.pem.real')
    mkdirSync(repo)
    expect(Bun.spawnSync(['git', 'init', '-q', repo]).exitCode).toBe(0)
    writeFileSync(cookieFile, 'session=synthetic-secret')
    writeFileSync(sslKey, 'private key')
    writeFileSync(sslCertTarget, 'certificate and possible private key')
    symlinkSync(sslCertTarget, sslCert)
    writeFileSync(globalConfig, `[http]\n  cookieFile = ${cookieFile}\n`)
    writeFileSync(includedConfig, `[http]\n  sslCert = ${sslCert}\n`)
    writeFileSync(
      join(repo, '.git', 'config'),
      `[include]\n  path = ${includedConfig}\n[http]\n  sslKey = ${sslKey}\n  lowSpeedLimit = 10\n`,
    )

    const args = argv(repo, {
      ...process.env,
      HOME: root,
      GIT_CONFIG_GLOBAL: globalConfig,
      GIT_CONFIG_NOSYSTEM: '1',
    })
    for (const path of [cookieFile, sslKey, sslCert, sslCertTarget])
      expect(args.join('\0')).toContain(`--ro-bind\0${emptyMaskPath()}\0${path}`)
  },
)

test('rejects credential-bearing remote URLs and included custom helpers without exposing values', () => {
  const repo = join(root, 'repo')
  const included = join(root, 'included')
  mkdirSync(repo)
  const init = Bun.spawnSync(['git', 'init', '-q', repo], { stderr: 'pipe' })
  expect(init.exitCode).toBe(0)
  const configPath = join(repo, '.git', 'config')
  const genericError = GENERIC
  for (const config of [
    '[remote "origin"]\n  url = https://user:synthetic-token@example.test/repo.git\n',
    `[include]\n  path = ${included}\n`,
  ]) {
    if (config.startsWith('[include]')) {
      writeFileSync(included, '[credential]\n  helper = !custom-helper --token=synthetic-token\n')
      writeFileSync(configPath, config)
    } else {
      writeFileSync(configPath, config)
    }
    const message = messageOf(() => argv(repo))
    expect(message).toBe(genericError)
    expect(message).not.toContain('synthetic-token')
  }
})

test('rejects local SSH commands without exposing external key paths', () => {
  const repo = join(root, 'repo')
  const key = join(root, 'external-private-key')
  mkdirSync(repo)
  expect(Bun.spawnSync(['git', 'init', '-q', repo]).exitCode).toBe(0)
  writeFileSync(key, 'private key')
  writeFileSync(
    join(repo, '.git', 'config'),
    `[core]\n  sshCommand = ssh -i ${key} -o IdentitiesOnly=yes\n`,
  )
  const message = messageOf(() => argv(repo))
  expect(message).toBe(GENERIC)
  expect(message).not.toContain(key)
})

test('rejects local askpass commands without exposing helper paths', () => {
  const repo = join(root, 'repo')
  const helper = join(root, 'external-askpass-helper')
  const included = join(root, 'included')
  mkdirSync(repo)
  expect(Bun.spawnSync(['git', 'init', '-q', repo]).exitCode).toBe(0)
  writeFileSync(helper, '#!/bin/sh\nprintf secret\n', { mode: 0o700 })
  writeFileSync(included, `[core]\n  askPass = ${helper}\n`)
  writeFileSync(join(repo, '.git', 'config'), `[include]\n  path = ${included}\n`)
  const message = messageOf(() => argv(repo))
  expect(message).toBe(GENERIC)
  expect(message).not.toContain(helper)
})

test('rejects credential-bearing HTTP proxies and URL rewrites, including nested includes', () => {
  const repo = join(root, 'repo')
  const include = join(root, 'included')
  const nestedInclude = join(root, 'nested-included')
  mkdirSync(repo)
  const init = Bun.spawnSync(['git', 'init', '-q', repo], { stderr: 'pipe' })
  expect(init.exitCode).toBe(0)
  const configPath = join(repo, '.git', 'config')
  const genericError = GENERIC
  for (const config of [
    '[http]\n  proxy = https://user:proxy-secret@proxy.example.test\n',
    '[url "https://user:rewrite-secret@mirror.example.test/"]\n  insteadOf = https://example.test/\n',
    `[include]\n  path = ${include}\n`,
  ]) {
    if (config.startsWith('[include]')) {
      writeFileSync(include, `[include]\n  path = ${nestedInclude}\n`)
      writeFileSync(
        nestedInclude,
        '[url "https://user:nested-secret@mirror.example.test/"]\n  insteadOf = https://example.test/\n',
      )
      writeFileSync(configPath, config)
    } else {
      writeFileSync(configPath, config)
    }
    const message = messageOf(() => argv(repo))
    expect(message).toBe(genericError)
    expect(message).not.toContain('proxy-secret')
    expect(message).not.toContain('rewrite-secret')
    expect(message).not.toContain('nested-secret')
  }
})

test.skipIf(process.platform !== 'linux' || Bun.which('bwrap') === null)(
  'hides state and exposes only the shim, agent config and current run',
  () => {
    const previous = process.env.XDG_STATE_HOME
    const previousHome = process.env.HOME
    process.env.XDG_STATE_HOME = root
    process.env.HOME = root
    const state = join(root, 'amagi')
    const runtime = join(root, 'amagi-agent')
    const run = join(runtime, 'runs', 'task-1')
    for (const path of [
      join(runtime, 'shim'),
      join(runtime, 'env'),
      run,
      join(state, 'repos'),
      join(root, '.ssh'),
      join(root, '.config', 'tea'),
    ]) {
      mkdirSync(path, { recursive: true })
    }
    writeFileSync(join(state, 'repos', 'secret'), 'private')
    writeFileSync(join(state, 'operator-session.json'), 'private')
    writeFileSync(join(root, '.ssh', 'id'), 'private')
    writeFileSync(join(root, '.git-credentials'), 'private')
    writeFileSync(join(root, '.config', 'tea', 'config.yml'), 'private')
    writeFileSync(join(runtime, 'shim', 'shim'), 'available')
    const sandbox = sandboxArgv(
      [
        process.execPath,
        '-e',
        `
        const fs = require('node:fs');
        if (fs.existsSync(${JSON.stringify(join(state, 'repos', 'secret'))})) process.exit(1);
        if (fs.existsSync(${JSON.stringify(join(state, 'operator-session.json'))})) process.exit(2);
        if (fs.existsSync(${JSON.stringify(join(root, '.ssh', 'id'))})) process.exit(4);
        try {
          if (fs.readFileSync(${JSON.stringify(join(root, '.git-credentials'))}, 'utf8') !== '') process.exit(5);
        } catch (error) {
          if (error.code !== 'EACCES') throw error;
        }
        if (fs.existsSync(${JSON.stringify(join(root, '.config', 'tea', 'config.yml'))})) process.exit(6);
        if (fs.readdirSync('/proc').filter((name) => /^\\d+$/.test(name)).length > 2) process.exit(7);
        const nested = Bun.spawnSync(['bwrap', '--bind', '/', '/', '--dev-bind', '/dev', '/dev',
          '--unshare-user', '--unshare-pid', '--proc', '/proc', '--', process.execPath, '-e',
          ${JSON.stringify(`if (require('node:fs').existsSync(${JSON.stringify(join(state, 'repos', 'secret'))})) process.exit(8)`)}]);
        if (nested.exitCode !== 0) process.exit(8);
        if (fs.readFileSync(${JSON.stringify(join(runtime, 'shim', 'shim'))}, 'utf8') !== 'available') process.exit(3);
        fs.writeFileSync(${JSON.stringify(join(run, 'rejected'))}, 'ok');
      `,
      ],
      root,
    )
    try {
      const result = Bun.spawnSync(sandbox, { stderr: 'pipe' })
      expect(result.stderr.toString()).toBe('')
      expect(result.exitCode).toBe(0)
      expect(readFileSync(join(run, 'rejected'), 'utf8')).toBe('ok')
    } finally {
      if (previous === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = previous
      if (previousHome === undefined) delete process.env.HOME
      else process.env.HOME = previousHome
    }
  },
)

test.skipIf(process.platform !== 'linux' || Bun.which('bwrap') === null)(
  'masks a configured custom credential helper, including direct and explicit Git calls',
  () => {
    const oldGlobal = process.env.GIT_CONFIG_GLOBAL
    const helper = join(root, 'helper')
    const config = join(root, 'gitconfig')
    writeFileSync(helper, '#!/bin/sh\nprintf "username=test\\npassword=synthetic-secret\\n"\n', {
      mode: 0o700,
    })
    writeFileSync(config, `[credential]\n  helper = ${helper}\n`)
    process.env.GIT_CONFIG_GLOBAL = config
    try {
      const input = 'protocol=https\nhost=example.test\n\n'
      const before = Bun.spawnSync(['git', 'credential', 'fill'], {
        stdin: new TextEncoder().encode(input),
        env: process.env,
      })
      expect({
        status: before.exitCode,
        out: before.stdout.toString(),
        err: before.stderr.toString(),
      }).toMatchObject({ status: 0, out: expect.stringContaining('synthetic-secret') })
      const command = `
        const input = new TextEncoder().encode(${JSON.stringify(input)});
        for (const args of [
          ['git', 'credential', 'fill'],
          ['git', '-c', 'credential.helper=', '-c', ${JSON.stringify(`credential.helper=${helper}`)}, 'credential', 'fill'],
          [${JSON.stringify(helper)}, 'get'],
        ]) {
          try {
            const result = Bun.spawnSync(args, {
              stdin: input,
              stderr: 'pipe',
              env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
            });
            if (result.stdout.toString().includes('synthetic-secret')) process.exit(1);
            if (result.exitCode === 0) process.exit(2);
          } catch (error) {
            if (error.code !== 'EACCES') throw error;
          }
        }
        const git = Bun.spawnSync(['git', '--version']);
        if (git.exitCode !== 0) process.exit(3);
      `
      const result = Bun.spawnSync(sandboxArgv([process.execPath, '-e', command], root, root), {
        stderr: 'pipe',
        env: process.env,
      })
      expect(result.stderr.toString()).toBe('')
      expect(result.exitCode).toBe(0)
    } finally {
      if (oldGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL
      else process.env.GIT_CONFIG_GLOBAL = oldGlobal
    }
  },
)

test.skipIf(process.platform !== 'linux')(
  'inspects the harness environment override for helpers',
  () => {
    const helper = join(root, 'helper')
    const config = join(root, 'gitconfig')
    writeFileSync(helper, '#!/bin/sh\nexit 0\n', { mode: 0o700 })
    writeFileSync(config, `[credential]\n  helper = python3 ${helper}\n`)
    const args = argv(root, {
      ...process.env,
      GIT_CONFIG_GLOBAL: config,
      GIT_SSH: '/private/ssh-wrapper',
      GIT_SSH_COMMAND: 'ssh -i /private/key',
    })
    expect(args.join('\0')).toContain(`--ro-bind\0${emptyMaskPath()}\0${helper}`)
    expect(args.join('\0')).toContain('--unsetenv\0GIT_CONFIG_GLOBAL')
    expect(args.join('\0')).toContain('--unsetenv\0GIT_SSH')
    expect(args.join('\0')).toContain('--unsetenv\0GIT_SSH_COMMAND')
  },
)

test.skipIf(process.platform !== 'linux')(
  'resolves named, shell and env-wrapped credential helpers using the supplied PATH',
  () => {
    const bin = join(root, 'bin')
    mkdirSync(bin)
    const config = join(root, 'gitconfig')
    const cases: Array<[string, string]> = [
      ['custom', 'git-credential-custom'],
      ['!custom-helper', 'custom-helper'],
      ['!env custom-helper', 'custom-helper'],
      ['!env FOO=bar custom-helper', 'custom-helper'],
      ['!env -- custom-helper', 'custom-helper'],
      ["!env sh -c 'custom-helper'", 'custom-helper'],
      ["!env FOO=bar sh -c 'env BAZ=qux sh -c custom-helper'", 'custom-helper'],
    ]
    for (const [value, file] of cases) {
      const helper = join(bin, file)
      writeFileSync(helper, '#!/bin/sh\nexit 0\n', { mode: 0o700 })
      writeFileSync(config, `[credential]\n  helper = ${value}\n`)
      const args = argv(root, { ...process.env, GIT_CONFIG_GLOBAL: config, PATH: bin })
      expect(args.join('\0')).toContain(`--ro-bind\0${emptyMaskPath()}\0${helper}`)
    }
  },
)

test.skipIf(process.platform !== 'linux')(
  'fails closed when a credential helper is missing from PATH',
  () => {
    for (const helper of ['!env FOO=bar missing-custom', '!missing-custom', 'missing-custom']) {
      const config = join(root, 'gitconfig')
      writeFileSync(config, `[credential]\n  helper = ${helper}\n`)
      expect(() => argv(root, { ...process.env, GIT_CONFIG_GLOBAL: config, PATH: '' })).toThrow(
        'configured Git credential helper is not resolvable: missing-custom',
      )
    }
  },
)

test.skipIf(process.platform !== 'linux')(
  'masks credential paths referenced by environment variables before unsetting them',
  () => {
    const aws = join(root, 'aws')
    const docker = join(root, 'docker')
    const kube1 = join(root, 'kube-one')
    const kube2 = join(root, 'kube-two')
    const google = join(root, 'google.json')
    mkdirSync(aws)
    mkdirSync(docker)
    const gcloud = join(root, 'gcloud')
    const azure = join(root, 'azure')
    mkdirSync(gcloud)
    mkdirSync(azure)
    for (const file of [join(aws, 'credentials'), join(aws, 'config'), kube1, kube2, google])
      writeFileSync(file, 'secret')
    const args = argv(root, {
      ...process.env,
      AWS_SHARED_CREDENTIALS_FILE: join(aws, 'credentials'),
      AWS_CONFIG_FILE: join(aws, 'config'),
      CLOUDSDK_CONFIG: join(root, 'gcloud'),
      AZURE_CONFIG_DIR: join(root, 'azure'),
      DOCKER_CONFIG: docker,
      KUBECONFIG: `${kube1}:${kube2}`,
      GOOGLE_APPLICATION_CREDENTIALS: google,
    })
    const joined = args.join('\0')
    expect(joined).toContain(`--ro-bind\0${emptyMaskPath()}\0${join(aws, 'credentials')}`)
    expect(joined).toContain(`--ro-bind\0${emptyMaskPath()}\0${join(aws, 'config')}`)
    expect(joined).toContain(`--tmpfs\0${docker}`)
    expect(joined).toContain(`--tmpfs\0${gcloud}`)
    expect(joined).toContain(`--tmpfs\0${azure}`)
    expect(joined).toContain(`--ro-bind\0${emptyMaskPath()}\0${kube1}`)
    expect(joined).toContain(`--ro-bind\0${emptyMaskPath()}\0${kube2}`)
    expect(joined).toContain(`--ro-bind\0${emptyMaskPath()}\0${google}`)
    for (const name of [
      'AWS_SHARED_CREDENTIALS_FILE',
      'AWS_CONFIG_FILE',
      'CLOUDSDK_CONFIG',
      'AZURE_CONFIG_DIR',
      'DOCKER_CONFIG',
      'KUBECONFIG',
      'GOOGLE_APPLICATION_CREDENTIALS',
    ]) {
      expect(joined).toContain(`--unsetenv\0${name}`)
    }
  },
)

test.skipIf(process.platform !== 'linux' || Bun.which('bwrap') === null)(
  'masks custom credential stores even when they live inside the worktree',
  () => {
    const store = join(root, 'credential-store')
    const config = join(root, 'gitconfig')
    writeFileSync(store, 'https://user:store-secret@example.test\n')
    writeFileSync(config, `[credential]\n  helper = store --file=${store}\n`)
    const command = `
      const fs = require('node:fs');
      try {
        if (fs.readFileSync(${JSON.stringify(store)}, 'utf8') !== '') process.exit(1);
      } catch (error) {
        if (error.code !== 'EACCES') throw error;
      }
      if (process.env.GIT_CONFIG_GLOBAL) process.exit(2);
    `
    const result = Bun.spawnSync(
      sandboxArgv(
        [process.execPath, '-e', command],
        root,
        root,
        {
          ...process.env,
          GIT_CONFIG_GLOBAL: config,
        },
        { workspaceOnly: true },
      ),
      { stderr: 'pipe', env: { ...process.env, GIT_CONFIG_GLOBAL: config } },
    )
    expect(result.stderr.toString()).toBe('')
    expect(result.exitCode).toBe(0)
  },
)

test.skipIf(process.platform !== 'linux' || Bun.which('bwrap') === null)(
  'masks Git config files referenced by environment variables inside the worktree',
  () => {
    const globalConfig = join(root, 'global.gitconfig')
    const systemConfig = join(root, 'system.gitconfig')
    writeFileSync(globalConfig, '[http]\n  extraHeader = Authorization: Basic inline-secret\n')
    writeFileSync(
      systemConfig,
      '[credential]\n  username = inline-user\n  password = inline-secret\n',
    )
    const env = {
      ...process.env,
      GIT_CONFIG_GLOBAL: globalConfig,
      GIT_CONFIG_SYSTEM: systemConfig,
    }
    const command = `
      const fs = require('node:fs');
      for (const name of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM']) {
        if (process.env[name] !== undefined) process.exit(1);
      }
      for (const path of [${JSON.stringify(globalConfig)}, ${JSON.stringify(systemConfig)}]) {
        try {
          if (fs.readFileSync(path, 'utf8') !== '') process.exit(2);
        } catch (error) {
          if (error.code !== 'EACCES') throw error;
        }
      }
    `
    const args = sandboxArgv([process.execPath, '-e', command], root, root, env, {
      workspaceOnly: true,
    })
    const joined = args.join('\0')
    for (const [name, path] of [
      ['GIT_CONFIG_GLOBAL', globalConfig],
      ['GIT_CONFIG_SYSTEM', systemConfig],
    ]) {
      expect(joined).toContain(`--ro-bind\0${emptyMaskPath()}\0${path}`)
      expect(joined).toContain(`--unsetenv\0${name}`)
    }
    const result = Bun.spawnSync(args, { stderr: 'pipe', env })
    expect(result.stderr.toString()).toBe('')
    expect(result.exitCode).toBe(0)
  },
)

test.skipIf(process.platform !== 'linux')(
  'masks default and XDG Git configs, including the agent config symlink target',
  () => {
    const hostXdg = join(root, 'host-xdg')
    const agentXdg = join(root, 'agent-xdg')
    const hostGitConfig = join(hostXdg, 'git', 'config')
    const agentGitDir = join(agentXdg, 'git')
    const defaultConfig = join(root, '.gitconfig')
    const previousXdg = process.env.XDG_CONFIG_HOME
    const previousHome = process.env.HOME
    mkdirSync(join(hostXdg, 'git'), { recursive: true })
    mkdirSync(agentGitDir, { recursive: true })
    writeFileSync(hostGitConfig, '[credential]\n  username = inline-user\n')
    writeFileSync(defaultConfig, '[credential]\n  username = inline-user\n')
    symlinkSync(hostGitConfig, join(agentGitDir, 'config'))
    try {
      process.env.XDG_CONFIG_HOME = hostXdg
      process.env.HOME = root
      const args = argv(root, {
        ...process.env,
        HOME: root,
        XDG_CONFIG_HOME: agentXdg,
      })
      const joined = args.join('\0')
      for (const path of [defaultConfig, hostGitConfig])
        expect(joined).toContain(`--ro-bind\0${emptyMaskPath()}\0${path}`)
      expect(joined).not.toContain(`--ro-bind\0${emptyMaskPath()}\0${join(agentGitDir, 'config')}`)
    } finally {
      if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME
      else process.env.XDG_CONFIG_HOME = previousXdg
      if (previousHome === undefined) delete process.env.HOME
      else process.env.HOME = previousHome
    }
  },
)

test.skipIf(process.platform !== 'linux')(
  'masks included files from explicit and default global Git configs',
  () => {
    const childHome = join(root, 'home')
    const explicitGlobal = join(root, 'explicit.gitconfig')
    const defaultGlobal = join(childHome, '.gitconfig')
    const included = join(root, 'included.gitconfig')
    const includedTarget = join(root, 'included-target.gitconfig')
    mkdirSync(childHome)
    writeFileSync(includedTarget, '[credential]\n  password = hidden-value\n')
    symlinkSync(includedTarget, included)
    const globalContents = `[include]\n  path = ${included}\n`
    writeFileSync(explicitGlobal, globalContents)
    writeFileSync(defaultGlobal, globalContents)
    const explicitEnv = { ...process.env, GIT_CONFIG_GLOBAL: explicitGlobal }
    const defaultEnv: NodeJS.ProcessEnv = { ...process.env, HOME: childHome }
    delete defaultEnv.GIT_CONFIG_GLOBAL
    for (const env of [explicitEnv, defaultEnv]) {
      const args = sandboxArgv([process.execPath, '--version'], childHome, childHome, env)
      const joined = args.join('\0')
      expect(joined).toContain(`--ro-bind\0${emptyMaskPath()}\0${included}`)
      expect(joined).toContain(`--ro-bind\0${emptyMaskPath()}\0${includedTarget}`)
      expect(joined).not.toContain('hidden-value')
    }
  },
)

test.skipIf(process.platform !== 'linux')(
  'masks default global includes when GIT_CONFIG_GLOBAL selects another config',
  () => {
    const childHome = join(root, 'home')
    const overrideGlobal = join(root, 'override.gitconfig')
    const defaultGlobal = join(childHome, '.gitconfig')
    const overrideInclude = join(root, 'override-included.gitconfig')
    const defaultInclude = join(root, 'default-included.gitconfig')
    mkdirSync(childHome)
    for (const path of [overrideInclude, defaultInclude])
      writeFileSync(path, '[credential]\n  password = hidden-value\n')
    writeFileSync(overrideGlobal, `[include]\n  path = ${overrideInclude}\n`)
    writeFileSync(defaultGlobal, `[include]\n  path = ${defaultInclude}\n`)
    const args = sandboxArgv([process.execPath, '--version'], childHome, childHome, {
      ...process.env,
      HOME: childHome,
      GIT_CONFIG_GLOBAL: overrideGlobal,
    })
    const joined = args.join('\0')
    for (const path of [overrideGlobal, overrideInclude, defaultGlobal, defaultInclude])
      expect(joined).toContain(`--ro-bind\0${emptyMaskPath()}\0${path}`)
    expect(joined).not.toContain('hidden-value')
  },
)

test.skipIf(process.platform !== 'linux')(
  'masks the active system Git config symlink target without exposing its contents',
  () => {
    const config = join(root, 'system-config')
    const target = join(root, 'system-config-target')
    writeFileSync(target, '[credential]\n  password = inline-secret\n')
    symlinkSync(target, config)
    const args = argv(root, {
      ...process.env,
      GIT_CONFIG_SYSTEM: config,
    })
    const joined = args.join('\0')
    expect(joined).toContain(`--ro-bind\0${emptyMaskPath()}\0${target}`)
    expect(joined).not.toContain('inline-secret')
  },
)

test.skipIf(process.platform !== 'linux')(
  'masks explicitly referenced system Git config even when GIT_CONFIG_NOSYSTEM is set',
  () => {
    const systemConfig = join(root, 'system-config')
    writeFileSync(systemConfig, '[credential]\n  password = inline-secret\n')
    const args = argv(root, {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_SYSTEM: systemConfig,
    })
    const joined = args.join('\0')
    expect(joined).toContain(`--ro-bind\0${emptyMaskPath()}\0${systemConfig}`)
    expect(joined).toContain('--unsetenv\0GIT_CONFIG_NOSYSTEM')
    expect(joined).toContain('--unsetenv\0GIT_CONFIG_SYSTEM')
    expect(joined).not.toContain('inline-secret')
  },
)

test.skipIf(process.platform !== 'linux')(
  'masks included files from the system Git config, including symlink targets',
  () => {
    const systemConfig = join(root, 'system-config')
    const included = join(root, 'included.gitconfig')
    const includedTarget = join(root, 'included-target.gitconfig')
    writeFileSync(includedTarget, '[credential]\n  password = hidden-value\n')
    symlinkSync(includedTarget, included)
    writeFileSync(systemConfig, `[include]\n  path = ${included}\n`)
    const args = argv(root, {
      ...process.env,
      GIT_CONFIG_SYSTEM: systemConfig,
    })
    const joined = args.join('\0')
    expect(joined).toContain(`--ro-bind\0${emptyMaskPath()}\0${included}`)
    expect(joined).toContain(`--ro-bind\0${emptyMaskPath()}\0${includedTarget}`)
    expect(joined).not.toContain('hidden-value')
  },
)

test.skipIf(process.platform !== 'linux')(
  'expands HOME and XDG_CONFIG_HOME in credential store file paths',
  () => {
    const xdg = join(root, 'xdg')
    const homeStore = join(root, 'home-store')
    const xdgStore = join(xdg, 'credential-store')
    const config = join(root, 'gitconfig')
    writeFileSync(homeStore, 'https://user:secret@example.test\n')
    mkdirSync(xdg)
    writeFileSync(xdgStore, 'https://user:secret@example.test\n')
    writeFileSync(
      config,
      `[credential "home"]\n  helper = store --file=\${HOME}/home-store\n[credential "xdg"]\n  helper = store --file=$XDG_CONFIG_HOME/credential-store\n`,
    )
    const args = argv(root, {
      ...process.env,
      HOME: root,
      GIT_CONFIG_GLOBAL: config,
      XDG_CONFIG_HOME: xdg,
    })
    const joined = args.join('\0')
    expect(joined).toContain(`--ro-bind\0${emptyMaskPath()}\0${homeStore}`)
    expect(joined).toContain(`--ro-bind\0${emptyMaskPath()}\0${xdgStore}`)
  },
)

test.skipIf(process.platform !== 'linux')('masks credential stores wrapped by env and Git', () => {
  const bin = join(root, 'bin')
  const envStore = join(root, 'env-store')
  const gitStore = join(root, 'git-store')
  const config = join(root, 'gitconfig')
  mkdirSync(bin)
  writeFileSync(join(bin, 'store'), '#!/bin/sh\nexit 0\n', { mode: 0o700 })
  writeFileSync(envStore, 'https://user:secret@example.test\n')
  writeFileSync(gitStore, 'https://user:secret@example.test\n')
  writeFileSync(
    config,
    '[credential "env"]\n  helper = !env store --file=$HOME/env-store\n' +
      '[credential "git"]\n  helper = !env git credential-store --file=$HOME/git-store\n',
  )
  const args = argv(root, {
    ...process.env,
    HOME: root,
    PATH: `${bin}:${process.env.PATH}`,
    GIT_CONFIG_GLOBAL: config,
  })
  const joined = args.join('\0')
  expect(joined).toContain(`--ro-bind\0${emptyMaskPath()}\0${envStore}`)
  expect(joined).toContain(`--ro-bind\0${emptyMaskPath()}\0${gitStore}`)
})

test.skipIf(process.platform !== 'linux')(
  'masks default Git credential cache directories for host and child environments',
  () => {
    const hostHome = join(root, 'host-home')
    const childHome = join(root, 'child-home')
    const hostCache = join(root, 'host-cache')
    const childCache = join(root, 'child-cache')
    const previousHome = process.env.HOME
    const previousCache = process.env.XDG_CACHE_HOME
    for (const path of [
      join(hostHome, '.git-credential-cache'),
      join(childHome, '.git-credential-cache'),
      join(hostCache, 'git', 'credential'),
      join(childCache, 'git', 'credential'),
    ])
      mkdirSync(path, { recursive: true })
    try {
      process.env.HOME = hostHome
      process.env.XDG_CACHE_HOME = hostCache
      const args = argv(root, {
        ...process.env,
        HOME: childHome,
        XDG_CACHE_HOME: childCache,
      })
      const joined = args.join('\0')
      for (const path of [
        join(hostHome, '.git-credential-cache'),
        join(childHome, '.git-credential-cache'),
        join(hostCache, 'git', 'credential'),
        join(childCache, 'git', 'credential'),
      ])
        expect(joined).toContain(`--tmpfs\0${path}`)
    } finally {
      if (previousHome === undefined) delete process.env.HOME
      else process.env.HOME = previousHome
      if (previousCache === undefined) delete process.env.XDG_CACHE_HOME
      else process.env.XDG_CACHE_HOME = previousCache
    }
  },
)

test.skipIf(process.platform !== 'linux')(
  'masks custom Git credential cache sockets from direct and shell helpers',
  () => {
    const directSocket = join(root, 'direct.sock')
    const wrappedSocket = join(root, 'wrapped.sock')
    const config = join(root, 'gitconfig')
    writeFileSync(directSocket, '')
    writeFileSync(wrappedSocket, '')
    writeFileSync(
      config,
      `[credential "direct"]\n  helper = cache --socket=${directSocket}\n` +
        `[credential "wrapped"]\n  helper = !git credential-cache --socket=$HOME/wrapped.sock get\n`,
    )
    const args = argv(root, {
      ...process.env,
      HOME: root,
      GIT_CONFIG_GLOBAL: config,
    })
    const joined = args.join('\0')
    for (const path of [directSocket, wrappedSocket])
      expect(joined).toContain(`--ro-bind\0${emptyMaskPath()}\0${path}`)
  },
)

test.skipIf(process.platform !== 'linux')(
  'masks the parent directory of a fresh custom Git credential cache socket',
  () => {
    const socket = join(root, 'fresh.sock')
    const config = join(root, 'gitconfig')
    writeFileSync(config, `[credential]\n  helper = !git credential-cache --socket=${socket} get\n`)
    const args = argv(root, {
      ...process.env,
      GIT_CONFIG_GLOBAL: config,
    })
    expect(args.join('\0')).toContain(`--tmpfs\0${root}`)
  },
)

test.skipIf(process.platform !== 'linux')(
  'does not mask a shared temporary directory for a missing cache socket',
  () => {
    const socket = join(tmpdir(), 'amagi-missing-cache.sock')
    const config = join(root, 'gitconfig')
    writeFileSync(config, `[credential]\n  helper = !git credential-cache --socket=${socket} get\n`)
    const args = argv(root, {
      ...process.env,
      GIT_CONFIG_GLOBAL: config,
    })
    expect(args.join('\0')).not.toContain(`--tmpfs\0${tmpdir()}\0`)
  },
)

test.skipIf(process.platform !== 'linux')(
  'does not mask broad home or cache roots for missing sockets',
  () => {
    const home = join(root, 'home')
    const cache = join(root, 'cache')
    const config = join(root, 'gitconfig')
    mkdirSync(home)
    mkdirSync(cache)
    writeFileSync(
      config,
      `[credential "home"]\n  helper = cache --socket=${join(home, 'fresh.sock')}\n` +
        `[credential "xdg"]\n  helper = cache --socket=${join(cache, 'fresh.sock')}\n`,
    )
    const args = argv(root, {
      ...process.env,
      HOME: home,
      XDG_CACHE_HOME: cache,
      GIT_CONFIG_GLOBAL: config,
    })
    const joined = args.join('\0')
    expect(joined).not.toContain(`--tmpfs\0${home}`)
    expect(joined).not.toContain(`--tmpfs\0${cache}`)
  },
)

test.skipIf(process.platform !== 'linux')(
  'uses the child HOME for credential paths and masks its home credentials',
  () => {
    const childHome = join(root, 'child-home')
    const helper = join(childHome, 'bin', 'custom-helper')
    const store = join(childHome, 'credential-store')
    const config = join(root, 'gitconfig')
    mkdirSync(join(childHome, 'bin'), { recursive: true })
    mkdirSync(join(childHome, '.ssh'), { recursive: true })
    mkdirSync(join(childHome, '.config', 'tea'), { recursive: true })
    writeFileSync(helper, '#!/bin/sh\nexit 0\n', { mode: 0o700 })
    writeFileSync(store, 'https://user:secret@example.test\n')
    writeFileSync(join(childHome, '.gitconfig'), '[credential]\n  username = secret\n')
    writeFileSync(join(childHome, '.ssh', 'id'), 'secret')
    writeFileSync(join(childHome, '.git-credentials'), 'https://user:secret@example.test\n')
    writeFileSync(join(childHome, '.config', 'tea', 'config.yml'), 'secret')
    writeFileSync(
      config,
      `[credential]\n  helper = store --file=$HOME/credential-store\n  helper = !~/bin/custom-helper\n`,
    )
    const args = argv(root, {
      ...process.env,
      HOME: childHome,
      GIT_CONFIG_GLOBAL: config,
    })
    const joined = args.join('\0')
    for (const path of [
      store,
      helper,
      join(childHome, '.gitconfig'),
      join(childHome, '.ssh'),
      join(childHome, '.git-credentials'),
      join(childHome, '.config', 'tea'),
    ]) {
      expect(joined).toContain(path)
    }
  },
)

test.skipIf(process.platform !== 'linux')(
  'resolves nested shell credential executables through PATH',
  () => {
    const bin = join(root, 'bin')
    mkdirSync(bin)
    const helper = join(bin, 'custom-helper')
    const config = join(root, 'gitconfig')
    writeFileSync(helper, '#!/bin/sh\nexit 0\n', { mode: 0o700 })
    writeFileSync(config, "[credential]\n  helper = !sh -c 'custom-helper'\n")
    const args = argv(root, {
      ...process.env,
      GIT_CONFIG_GLOBAL: config,
      PATH: bin,
    })
    expect(args.join('\0')).toContain(`--ro-bind\0${emptyMaskPath()}\0${helper}`)
  },
)

test.skipIf(process.platform !== 'linux')(
  'fails closed on compound nested shell credential commands',
  () => {
    const config = join(root, 'gitconfig')
    writeFileSync(config, "[credential]\n  helper = !sh -c 'custom-helper; another-helper'\n")
    expect(() =>
      argv(root, {
        ...process.env,
        GIT_CONFIG_GLOBAL: config,
        PATH: '',
      }),
    ).toThrow('configured Git credential helper is not resolvable:')
  },
)
