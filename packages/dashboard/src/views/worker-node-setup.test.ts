import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadNodeConfig } from '@amagi/core/node-config'
import {
  buildBootstrapScript,
  buildNodeYaml,
  defaultNodeSetupConfig,
  validateNodeSetup,
} from './worker-node-setup.ts'

const baseFleet = {
  workers: [
    {
      id: 'codex-1',
      name: 'Codex 1',
      kind: 'codex',
      model: 'gpt-5-codex',
      effort: 'high',
      seat: '',
      repos: ['amagi', 'docs'],
    },
    {
      id: 'claude-1',
      name: 'Claude 1',
      kind: 'claude',
      model: 'sonnet 5.5',
      effort: 'high',
      seat: '',
      repos: ['amagi'],
    },
    {
      id: 'agy-1',
      name: 'Agy 1',
      kind: 'agy',
      model: 'gemini-3-pro',
      effort: 'medium',
      seat: '',
      repos: ['amagi'],
    },
  ],
}

function parseGenerated(yaml: string) {
  const dir = mkdtempSync(join(tmpdir(), 'amagi-node-setup-test-'))
  const file = join(dir, 'linux-1.yaml')
  try {
    writeFileSync(file, yaml, 'utf8')
    return { dir, config: loadNodeConfig(file) }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('worker-node-setup', () => {
  test('generates valid node.yaml accepted by loadNodeConfig with defaults', () => {
    const node = { id: 'linux-1', allowedRepos: ['amagi'], allowedWorkers: ['codex-1'] }
    const setup = defaultNodeSetupConfig(node, baseFleet, 'http://127.0.0.1:7777')
    const yaml = buildNodeYaml(node, baseFleet, setup, 'http://127.0.0.1:7777')

    expect(validateNodeSetup(node, baseFleet, setup)).toEqual([])
    expect(yaml).toContain(
      'profiles:\n  codex:\n    - name: codex-1\n      model: gpt-5-codex\n      effort: high',
    )
    expect(yaml).not.toContain('workers:')
    expect(yaml).not.toContain('native-')
    expect(yaml).not.toContain('projects:')
    expect(yaml).not.toContain('allow_http')
    expect(yaml).toContain('state_dir: state-linux-1')
    expect(yaml).not.toContain('image:')
    expect(yaml).not.toContain('login_dir')
    expect(yaml).not.toContain('pids:')

    const { dir, config } = parseGenerated(yaml)
    expect(config.id).toBe('linux-1')
    expect(config.controller).toBe('http://127.0.0.1:7777')
    expect(config.tokenFile).toBe(join(dir, 'linux-1.token'))
    expect(config.stateDir).toBe(join(dir, 'state-linux-1'))
    expect(config.image).toBe('localhost/amagi-project-tools:1')
    expect(config.slots).toBe(1)
    expect(config.repos).toEqual({ amagi: join(dir, 'amagi.git') })
    expect(config.workers).toEqual({ 'codex-1': 'native-codex' })
    expect(config.profiles).toEqual({
      'native-codex': {
        kind: 'codex',
        image: 'localhost/amagi-codex:1',
        loginDir: join(dir, 'login-codex'),
      },
    })
    expect(config.projects).toEqual({})
    expect(config.limits).toEqual({ cpu: 2, memoryMiB: 2048, pids: 256 })
  })

  test('applies customized paths, HTTPS-only, project checks, and claude/agy profiles', () => {
    const node = {
      id: 'edge-2',
      allowedRepos: ['amagi', 'docs'],
      allowedWorkers: ['codex-1', 'claude-1', 'agy-1'],
    }
    const setup = defaultNodeSetupConfig(node, baseFleet, 'https://amagi.example.org')
    setup.allowHttp = false
    setup.tokenFile = '/run/secrets/edge-2.token'
    setup.stateDir = '/var/lib/amagi/state'
    setup.image = 'registry.local/tools:2'
    setup.slots = 3
    setup.cpu = 4
    setup.memoryMiB = 8192
    setup.pids = 512
    setup.repos.amagi = {
      mirrorPath: '/srv/git/amagi.git',
      setupCmd: 'bun install --frozen-lockfile',
      checks: 'just lint\n\njust typecheck\n',
    }
    setup.repos.docs = { mirrorPath: 'mirrors/docs.git', setupCmd: '', checks: '' }
    setup.profiles['native-claude'] = {
      image: 'registry.local/claude:2.1',
      loginDir: '/var/lib/amagi/login-claude',
    }

    expect(validateNodeSetup(node, baseFleet, setup)).toEqual([])
    const yaml = buildNodeYaml(node, baseFleet, setup, 'https://amagi.example.org')
    expect(yaml).toContain('allow_http: false')
    expect(yaml).toContain(
      '  claude:\n    - name: claude-1\n      model: sonnet 5.5\n      effort: high',
    )
    expect(yaml).toContain('  agy:\n    - name: agy-1')
    expect(yaml).toContain('  native-claude:')
    expect(yaml).not.toContain('  docs:\n')

    const { dir, config } = parseGenerated(yaml)
    expect(config.controller).toBe('https://amagi.example.org')
    expect(config.tokenFile).toBe('/run/secrets/edge-2.token')
    expect(config.stateDir).toBe('/var/lib/amagi/state')
    expect(config.image).toBe('registry.local/tools:2')
    expect(config.slots).toBe(3)
    expect(config.repos).toEqual({
      amagi: '/srv/git/amagi.git',
      docs: join(dir, 'mirrors/docs.git'),
    })
    expect(config.profiles['native-claude']).toEqual({
      kind: 'claude',
      image: 'registry.local/claude:2.1',
      loginDir: '/var/lib/amagi/login-claude',
    })
    expect(config.profiles['native-agy']).toEqual({ kind: 'agy' })
    expect(config.projects).toEqual({
      amagi: {
        setup: 'bun install --frozen-lockfile',
        checks: ['just lint', 'just typecheck'],
        services: {},
      },
    })
    expect(config.limits).toEqual({ cpu: 4, memoryMiB: 8192, pids: 512 })
  })

  test('validates controller URL, HTTP restriction, images, and limits', () => {
    const node = { id: 'linux-1', allowedRepos: ['amagi'], allowedWorkers: ['codex-1'] }
    const setup = defaultNodeSetupConfig(node, baseFleet, 'http://127.0.0.1:7777')
    setup.allowHttp = false
    setup.image = 'bad image with spaces'
    setup.slots = 0
    setup.repos.amagi = { mirrorPath: '   ', setupCmd: '', checks: '' }

    const issues = validateNodeSetup(node, baseFleet, setup)
    expect(issues).toEqual([
      'Controller URL must use https:// when plain HTTP is disabled.',
      'Project tools image must be a valid container image reference.',
      'Slots must be a whole number between 1 and 128.',
      'Repository "amagi" needs a bare Git mirror path.',
    ])
  })

  test('builds bootstrap script using configured directories and token path', () => {
    const node = { id: 'linux-1', allowedRepos: ['amagi'], allowedWorkers: ['codex-1'] }
    const setup = defaultNodeSetupConfig(node, baseFleet, 'http://127.0.0.1:7777')
    setup.configDir = '~/amagi-worker'
    setup.tokenFile = 'secrets/node.token'
    setup.profiles['native-codex'] = { image: 'localhost/amagi-codex:1', loginDir: 'login/codex' }

    const yaml = buildNodeYaml(node, baseFleet, setup, 'http://127.0.0.1:7777')
    const script = buildBootstrapScript(node, baseFleet, yaml, setup, 'tok-secret', true)

    expect(script).toContain('NODE_DIR="$HOME/amagi-worker"')
    expect(script).toContain(
      'install -d -m 700 "$NODE_DIR" "$NODE_DIR/secrets" "$NODE_DIR/login/codex"',
    )
    expect(script).toContain(
      `(umask 077 && printf '%s\\n' 'tok-secret' > "$NODE_DIR/secrets/node.token")`,
    )
    expect(script).toContain('just node-start "$NODE_DIR/linux-1.yaml"')
    expect(buildBootstrapScript(node, baseFleet, yaml, setup, 'tok-secret')).toContain(
      'amagi node start --config "$NODE_DIR/linux-1.yaml"',
    )
  })

  test('omits repos, workers, and profiles when a node has none allowed yet', () => {
    const node = { id: 'amber-fox', allowedRepos: [], allowedWorkers: [] }
    const setup = defaultNodeSetupConfig(node, baseFleet, 'http://127.0.0.1:7777')
    const yaml = buildNodeYaml(node, baseFleet, setup, 'http://127.0.0.1:7777')

    expect(yaml).not.toContain('repos:')
    expect(yaml).not.toContain('workers:')
    expect(yaml).not.toContain('profiles:')
    expect(yaml).toContain('state_dir: state-amber-fox')
    expect(yaml).not.toContain('image:')
    expect(yaml).not.toContain('pids:')

    const { config } = parseGenerated(yaml)
    expect(config.repos).toEqual({})
    expect(config.workers).toEqual({})
    expect(config.profiles).toEqual({})
    expect(config.limits).toEqual({ cpu: 2, memoryMiB: 2048, pids: 256 })
  })
})
