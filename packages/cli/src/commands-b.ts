import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import {
  addRegistryEntry,
  BeadsTracker,
  findRegistryEntryByPath,
  isTerminal,
  killDescendantsSync,
  loadConfig,
  loadGlobalConfig,
  loadRegistry,
  makeHarness,
  makeNotifiers,
  makeTracker,
  operatorSessionPath,
  RunService,
  relTime,
  repoRoot,
  requestTimingsPath,
  reviewWaitingSeatForEvents,
  type TaskState,
  Triage,
  Workspaces,
} from '@amagi/core'
import { loadNodeConfig } from '@amagi/core/node-config'
import { makeNodeExecutor } from '@amagi/core/node-executor'
import { NodeRegistry } from '@amagi/core/node-registry'
import { runNodeService } from '@amagi/core/node-service'
import { portInUse, serve } from '@amagi/server'
import { configuredIssueFilingTarget, WorkflowValues } from '@amagi/server/workflow-automation'
import { isCancel, select, text } from '@clack/prompts'
import { defineCommand } from 'citty'
import { draftTask } from './draft.ts'
import { bold, dim, green, printBlock, red, table, yellow } from './format.ts'
import { interactive, picker } from './picker.ts'
import { currentRepo } from './repo.ts'
import { listModelsFor } from './run-task.ts'
import { pickRunSelection } from './select-run.ts'

export const newCommand = defineCommand({
  meta: {
    name: 'new',
    description: 'Draft a Beads issue with an agent, then file it or queue it',
  },
  args: {
    harness: {
      type: 'string',
      description: 'Harness kind to use (claude/codex/opencode/omp)',
    },
    model: { type: 'string', description: 'Model to pass to the harness' },
  },
  async run({ args }) {
    if (!interactive()) throw new Error('amagi new needs a terminal')

    const root = repoRoot()
    const { config } = loadConfig(root)
    const flags = { harness: args.harness, model: args.model }
    const selection = await pickRunSelection(config, flags, picker, listModelsFor)
    console.log(
      dim(
        `harness: ${selection.harness.kind}${
          selection.harness.model ? ` (model ${selection.harness.model})` : ''
        }`,
      ),
    )

    const idea = await picker.input('What do you want done?')
    if (idea === null) return

    const draft = await draftTask(
      makeHarness(selection.harness),
      selection.harness,
      idea,
      picker,
      root,
    )
    console.log(bold(stripVTControlCharacters(draft.title)))
    console.log(stripVTControlCharacters(draft.description))
    const entry = findRegistryEntryByPath(root)
    const target = entry?.workers ? configuredIssueFilingTarget(entry.key) : null
    const action = await select({
      message: 'File this draft?',
      initialValue: 'file',
      options: [
        { value: 'file', label: 'File issue' },
        ...(target
          ? [
              {
                value: 'queue',
                label: `File and queue (${stripVTControlCharacters(target.workflowName)})`,
              },
            ]
          : []),
        { value: 'cancel', label: 'Cancel' },
      ],
    })
    if (isCancel(action) || action === 'cancel') return
    const inputs: Record<string, string> = {}
    let label: string | undefined
    if (action === 'queue' && target && entry) {
      for (const name of target.inputs) {
        const value = await text({
          message: `Workflow input ${name}`,
          validate: (value) => {
            if (!value) return 'Enter a value'
            const result = WorkflowValues.safeParse({ [name]: value })
            if (!result.success) return result.error.issues[0]?.message
          },
        })
        if (isCancel(value)) return
        inputs[name] = value
      }
      const current = configuredIssueFilingTarget(entry.key)
      if (
        current?.workflowId !== target.workflowId ||
        current.label !== target.label ||
        current.inputs.length !== Object.keys(inputs).length ||
        current.inputs.some((name) => !Object.hasOwn(inputs, name))
      ) {
        throw new Error('The ready issue trigger changed. No issue was filed.')
      }
      label = current.label
    }
    const { id } = await new BeadsTracker({ cwd: root }).createTask({
      ...draft,
      acceptanceCriteria: null,
      priority: null,
      labels: label === undefined ? [] : [label],
      dependencies: [],
      parent: null,
      ...(Object.keys(inputs).length > 0 ? { workflowInputs: inputs } : {}),
    })
    console.log(bold(label === undefined ? `filed ${id}` : `filed and queued ${id}`))
  },
})

const idArg = { type: 'positional', description: 'Node ID', required: true } as const

const registerCommand = defineCommand({
  meta: { name: 'register', description: 'Enroll a node and write its credential to a new file' },
  args: {
    id: idArg,
    repo: { type: 'string', description: 'Registered repository key', required: true },
    worker: { type: 'string', description: 'Global worker ID', required: true },
    'token-file': { type: 'string', description: 'New file for the node token', required: true },
  },
  run({ args }) {
    const { id, repo, worker, 'token-file': tokenFile } = args
    if (!new Workspaces().list().some((entry) => entry.key === repo)) {
      throw new Error(`Unknown repository: ${repo}`)
    }
    const config = loadGlobalConfig()
    if (!config.profiles.some((entry) => entry.profile_name === worker)) {
      throw new Error(`Unknown profile: ${worker}`)
    }

    const registry = new NodeRegistry()
    let created: { dev: bigint; ino: bigint } | undefined
    try {
      registry.register({ id, repos: [repo], workers: [worker] }, (token) => {
        const fd = openSync(tokenFile, 'wx', 0o600)
        try {
          created = fstatSync(fd, { bigint: true })
          fchmodSync(fd, 0o600)
          writeFileSync(fd, token)
        } finally {
          closeSync(fd)
        }
      })
    } catch (error) {
      if (created !== undefined) {
        const current = lstatSync(tokenFile, { bigint: true, throwIfNoEntry: false })
        if (current?.dev === created.dev && current.ino === created.ino) unlinkSync(tokenFile)
      }
      throw error
    } finally {
      registry.close()
    }
    console.log(`Registered node ${id}`)
  },
})

const revokeCommand = defineCommand({
  meta: { name: 'revoke', description: 'Revoke a node credential' },
  args: { id: idArg },
  run({ args }) {
    const registry = new NodeRegistry()
    try {
      if (!registry.revoke(args.id))
        throw new Error(`Node is unknown or already revoked: ${args.id}`)
    } finally {
      registry.close()
    }
    console.log(`Revoked node ${args.id}`)
  },
})

const startCommand = defineCommand({
  meta: { name: 'start', description: 'Run the Linux node service in the foreground' },
  args: {
    config: { type: 'string', description: 'Node-local YAML configuration', required: true },
  },
  async run({ args }) {
    const config = loadNodeConfig(args.config)
    console.log(`Starting node ${config.id} -> ${config.controller}`)
    const shutdown = new AbortController()
    const stop = () => shutdown.abort()
    process.on('SIGINT', stop)
    process.on('SIGTERM', stop)
    try {
      await runNodeService(config, makeNodeExecutor(config), shutdown.signal, (message) =>
        console.log(message),
      )
    } finally {
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
    }
  },
})

export const nodeCommand = defineCommand({
  meta: { name: 'node', description: 'Manage remote nodes' },
  subCommands: { register: registerCommand, revoke: revokeCommand, start: startCommand },
})

/**
 * Rebuilds the dashboard dist so the served UI always matches the current
 * source (transition rules, components). A stale dist is what blanked the
 * dashboard in the past when a merge added a new task transition.
 */
async function buildDashboard(dashboardDir: string): Promise<void> {
  const proc = Bun.spawn(['bun', 'run', 'build'], {
    cwd: dashboardDir,
    stdio: ['ignore', 'inherit', 'inherit'],
  })
  const exit = await proc.exited
  if (exit !== 0) {
    throw new Error(`dashboard build failed (exit ${exit}); refusing to serve a stale UI`)
  }
}

export const serveCommand = defineCommand({
  meta: {
    name: 'serve',
    description: 'Serve the API and dashboard for every registered repository',
  },
  async run() {
    // Out of the box, register the repo the operator is standing in so the
    // dashboard has a workspace on first run.
    if (loadRegistry().length === 0) {
      try {
        addRegistryEntry(repoRoot())
      } catch {
        // not inside a repo; the dashboard can onboard one
      }
    }
    const config = loadGlobalConfig()
    // Checked before the dashboard build so a second `amagi serve` fails in a
    // second instead of rebuilding the UI and only then dying on the bind.
    if (portInUse(config.server.host, config.server.port)) {
      console.error(
        `${bold('amagi')} cannot bind ${config.server.host}:${config.server.port} - it is already in use.`,
      )
      console.error(
        dim(
          'Another `amagi serve` is probably running; stop it, or set server.port in the global config.',
        ),
      )
      process.exit(1)
    }
    const dashboardDir = join(import.meta.dir, '..', '..', 'dashboard')
    await buildDashboard(dashboardDir)
    const workspaces = new Workspaces()
    const nodes = new NodeRegistry()
    const secret = randomBytes(32).toString('hex')
    const loginToken = randomBytes(32).toString('hex')
    const server = serve({
      secret,
      loginToken,
      workspaces,
      nodes,
      host: config.server.host,
      port: config.server.port,
      staticDir: join(dashboardDir, 'dist'),
      workflowTriggers: true,
      timingsPath: requestTimingsPath(),
      onRunnerUnavailable: (repo, detail) => {
        // No repo config loads here, so the global channels carry the alert.
        for (const notifier of makeNotifiers(config)) {
          notifier
            .notify(`${repo} cannot run work`, detail)
            .catch((err: unknown) => console.warn(`notify ${notifier.kind}: ${String(err)}`))
        }
      },
      runnerFactory: (ws) => {
        return new RunService({
          store: ws.store,
          tracker: ws.tracker,
          config: ws.config,
          repoRoot: ws.root,
          repoName: ws.name,
          repoKey: ws.key,
          nodes,
          seats: nodes.seats,
          onTaskFinished: async ({ task }) => {
            if (task.state !== 'pr_open' || task.prUrl === null) return
            const title = `${task.id} PR opened`
            const body = `${task.title}\n${task.prUrl}`
            for (const notifier of makeNotifiers(ws.config)) {
              try {
                await notifier.notify(title, body)
              } catch (err) {
                console.warn(`notify ${notifier.kind}: ${String(err)}`)
              }
              ws.store.append(null, { type: 'notify.sent', channel: notifier.kind, title })
            }
          },
          ...(ws.forge === null ? {} : { forge: ws.forge }),
        })
      },
    })
    const statePath = operatorSessionPath()
    mkdirSync(dirname(statePath), { recursive: true, mode: 0o700 })
    writeFileSync(
      statePath,
      JSON.stringify({ secret, port: server.port, host: config.server.host }),
      { mode: 0o600 },
    )
    chmodSync(statePath, 0o600)
    console.log(`${bold('amagi')} dashboard + api: ${server.url}`)
    console.log(
      `${bold('amagi')} login (single use, expires in 10 minutes): ${server.url}api/login?token=${loginToken}`,
    )
    const devDashboardUrl = process.env.AMAGI_DEV_DASHBOARD_URL
    if (devDashboardUrl !== undefined) {
      console.log(dim(`  dev dashboard: ${devDashboardUrl}api/login?token=${loginToken}`))
    }
    for (const entry of workspaces.list()) {
      console.log(dim(`  repo ${entry.key}: ${entry.path}`))
    }
    console.log(dim('ctrl-c to stop'))
    let stopping = false
    const stop = () => {
      if (stopping) return
      stopping = true
      killDescendantsSync(process.pid)
      void server.stop(true).finally(() => {
        try {
          nodes.close()
        } finally {
          process.exit(0)
        }
      })
    }
    process.on('SIGINT', stop)
    process.on('SIGTERM', stop)
  },
})

const STATE_COLOR: Partial<Record<TaskState, (s: string) => string>> = {
  awaiting_answer: yellow,
  retrying: yellow,
  reviewing: yellow,
  fixing: yellow,
  needs_human: red,
  no_pr: red,
  done: green,
}

export const statusCommand = defineCommand({
  meta: { name: 'status', description: 'Show the run queue and any open questions' },
  args: {
    all: { type: 'boolean', description: 'Include finished and abandoned tasks', default: false },
    json: { type: 'boolean', description: 'Emit JSON instead of a table', default: false },
  },
  run({ args }) {
    const root = repoRoot()
    const { config, sources } = loadConfig(root)
    const { key, store } = currentRepo()

    const tasks = store.tasks().filter((t) => args.all || !isTerminal(t.state))
    const waitingSeats = new Map(
      tasks
        .filter((task) => task.state === 'reviewing')
        .map((task) => [
          task.id,
          reviewWaitingSeatForEvents(store.events({ taskId: task.id, limit: 1_000_000 }), task.id),
        ]),
    )
    const questions = store.openQuestions()

    if (args.json) {
      console.log(JSON.stringify({ tasks, questions, config, sources }, null, 2))
      store.close()
      return
    }

    if (tasks.length === 0) {
      console.log(dim(args.all ? 'no tasks recorded' : 'no active tasks'))
    } else {
      const header = ['TASK', 'STATE', 'BRANCH', 'UPDATED', 'TITLE']
      const rows = tasks.map((t) => [
        t.id,
        waitingSeats.get(t.id) == null
          ? t.state
          : `${t.state} (waiting for seat ${waitingSeats.get(t.id)})`,
        t.branch ?? '',
        relTime(t.updatedAt),
        t.title,
      ])
      console.log(
        table([header, ...rows], (row, i) => {
          if (i === 0) return row.map(bold)
          const state = row[1]?.split(' ', 1)[0] as TaskState | undefined
          const paint = state === undefined ? undefined : STATE_COLOR[state]
          return paint ? row.map((c, j) => (j === 1 ? paint(c) : c)) : row
        }),
      )
    }
    console.log(dim(`repo: ${key}`))

    if (questions.length > 0) {
      console.log(`\n${bold(yellow(`${questions.length} question(s) waiting on you`))}`)
      for (const q of questions) {
        const opts = q.options.length ? dim(` [${q.options.join(' | ')}]`) : ''
        console.log(`  ${q.id}  ${dim(q.taskId)}  ${q.question}${opts}`)
      }
      console.log(dim('  answer with: amagi answer <id> "<text>"'))
    }

    console.log(
      dim(
        `\ntracker=${config.tracker.kind} forge=${config.forge.kind} ` +
          `implement=${config.harness.implement.kind} ` +
          `profiles=${config.profiles.length}`,
      ),
    )
    store.close()
  },
})

export const triageCommand = defineCommand({
  meta: {
    name: 'triage',
    description:
      'Pick an unclaimed task the runner skips (epics, blocked, orphaned) and decide what to do with it',
  },
  args: {
    once: { type: 'boolean', description: 'Triage a single task and exit', default: true },
    harness: {
      type: 'string',
      description: 'Harness kind to use (claude/codex/opencode/omp)',
    },
    model: { type: 'string', description: 'Model to pass to the harness' },
    effort: { type: 'string', description: 'Reasoning effort to pass to the harness' },
  },
  async run({ args }) {
    const root = repoRoot()
    const { config } = loadConfig(root)
    const { key, store } = currentRepo()

    const flags = {
      ...config.harness.triage,
      ...(args.harness === undefined
        ? {}
        : { kind: args.harness as 'claude' | 'codex' | 'opencode' | 'omp' }),
      ...(args.model === undefined ? {} : { model: args.model }),
      ...(args.effort === undefined ? {} : { effort: args.effort }),
    }

    const triage = new Triage({
      store,
      tracker: makeTracker(config, root),
      harness: makeHarness(flags),
      config,
      confirmClose: async (task, reason) => {
        if (!interactive() || process.stdout.isTTY !== true) return false
        printBlock(`Triage recommends closing ${task.id} (${task.title}): ${reason}`)
        return (await picker.input('Type Close to confirm.')) === 'Close'
      },
    })

    const unsubscribe = store.subscribe((event) => {
      switch (event.type) {
        case 'agent.started':
          console.log(
            dim(`  triage agent: ${event.harness}${event.model ? ` (${event.model})` : ''}`),
          )
          break
        case 'agent.stream':
          if (event.event.kind === 'tool_use') console.log(dim(`  ${event.event.name}`))
          if (event.event.kind === 'text' && event.event.text.trim()) {
            printBlock(event.event.text)
          }
          break
        case 'triage.decision':
          console.log(
            `${bold(event.action)}  ${event.reason}${
              event.question ? `\n  question: ${event.question}` : ''
            }`,
          )
          break
        case 'question.asked':
          console.log(`\n${bold(yellow('  AWAITING YOUR ANSWER'))}`)
          printBlock(yellow(event.question))
          if (event.options.length > 0) printBlock(dim(`options: ${event.options.join(' | ')}`))
          break
        case 'error':
          console.log(red(`  ${event.message}`))
          break
      }
    })

    try {
      console.log(dim(`triaging unclaimed tasks in ${key}...`))
      const result = await triage.triageOnce()
      if (result === null) {
        console.log(dim('nothing unclaimed to triage'))
        return
      }
      const { task, action, result: detail } = result
      console.log(`\n${bold(task.id)}  ${yellow(action)}  ${task.title}`)
      if (detail.trim() !== '') printBlock(detail)
    } finally {
      unsubscribe()
      store.close()
    }
  },
})
