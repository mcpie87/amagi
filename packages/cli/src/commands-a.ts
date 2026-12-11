import { resolve } from 'node:path'
import {
  cleanTerminalWorktrees,
  copyAttachment,
  ejectReviewPack,
  errMsg,
  fmtBytes,
  git,
  hasStaleMaxParallel,
  isTerminal,
  listAttachments,
  loadConfig,
  loadGlobalConfig,
  makePrDriver,
  type RegistryEntry,
  removeAttachment,
  repoRoot,
  Workspaces,
} from '@amagi/core'
import { TaskWorkflow } from '@amagi/core/workflow'
import { renderTui } from '@amagi/tui'
import { fetchOperatorSecret } from '@amagi/tui/answer'
import { defineCommand } from 'citty'
import { answerQuestion } from './answer.ts'
import { askQuestion, taskIdFromBranch } from './ask.ts'
import { bold, dim, green, red, table, yellow } from './format.ts'
import { GIT_REQUEST_VERBS, isGitRequestVerb, requestGitWrite } from './git-request.ts'
import { currentRepo } from './repo.ts'

export const addCommand = defineCommand({
  meta: { name: 'add', description: 'Register a repository with the workspace' },
  args: {
    path: {
      type: 'positional',
      description: 'Path to a directory inside the repository',
      required: true,
    },
    key: {
      type: 'string',
      description: 'Registry key, defaulting to the repo directory name',
      default: '',
    },
  },
  async run({ args }) {
    const workspaces = new Workspaces()
    let entry: RegistryEntry
    try {
      entry = workspaces.add(args.path, args.key || undefined)
    } catch (err) {
      console.log(red(`failed to register ${args.path}: ${errMsg(err)}`))
      process.exitCode = 1
      return
    }
    const ready = await workspaces.diagnose(entry)
    console.log(`${green('registered')} ${bold(entry.key)}  ${entry.path}`)
    for (const d of ready) {
      console.log(
        `  ${d.ok ? green('ok') : red('!!')}  ${d.name}${d.detail === undefined ? '' : dim(`  ${d.detail}`)}`,
      )
    }
    const ok = ready.every((d) => d.ok)
    if (!ok) console.log(dim('\nfix the flagged items and re-check with: amagi repos'))
  },
})

export const answerCommand = defineCommand({
  meta: { name: 'answer', description: 'Answer a waiting question' },
  args: {
    id: { type: 'positional', description: 'Question id', required: true },
    answer: { type: 'positional', description: 'Your answer', required: true },
  },
  async run({ args }) {
    const { config } = loadConfig(repoRoot())
    const { key, store } = currentRepo()
    try {
      const outcome = await answerQuestion(
        `http://${config.server.host}:${config.server.port}`,
        key,
        store,
        args.id,
        args.answer,
      )
      if (outcome.kind === 'error') throw new Error(outcome.message)
      console.log(green('answered'))
    } finally {
      store.close()
    }
  },
})

export const askCommand = defineCommand({
  meta: { name: 'ask', description: 'Ask the human a question and block for the answer' },
  args: {
    question: { type: 'positional', description: 'The question to ask', required: true },
    options: { type: 'string', description: 'Comma separated answer options', default: '' },
    task: {
      type: 'string',
      description: 'Task id, defaulting to the worktree branch',
      default: '',
    },
  },
  async run({ args }) {
    const token = process.env.AMAGI_TASK_TOKEN
    if (!token) throw new Error('AMAGI_TASK_TOKEN is not set; run this inside an amagi worktree')
    const config = loadGlobalConfig()
    const key = process.env.AMAGI_REPO_KEY ?? currentRepo().key
    const taskId = args.task || taskIdFromBranch(git(['rev-parse', '--abbrev-ref', 'HEAD']))
    if (!taskId) throw new Error('could not read the task id from the worktree branch')

    const outcome = await askQuestion({
      baseUrl: `http://${config.server.host}:${config.server.port}`,
      repo: key,
      taskId,
      token,
      question: args.question,
      options: args.options
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      deadlineMs: config.loop.questionTimeoutSec * 1000,
    })

    if (outcome.kind === 'answered') console.log(outcome.answer)
    else console.log('NO_ANSWER_YET')
  },
})

export const attachCommand = defineCommand({
  meta: {
    name: 'attach',
    description:
      "Attach reference files or directories to a task; runs copy them into the task's worktree but never commit them. With no paths, lists the attachments",
  },
  args: {
    task: { type: 'positional', description: 'Task id', required: true },
    remove: { type: 'string', description: 'Remove the attachment with this name' },
  },
  run({ args }) {
    const { root, store } = currentRepo()
    store.close()
    if (args.remove !== undefined && !removeAttachment(root, args.task, args.remove)) {
      throw new Error(`no attachment ${args.remove} on ${args.task}`)
    }
    for (const path of args._.slice(1)) copyAttachment(root, args.task, resolve(path))
    const attachments = listAttachments(root, args.task)
    if (attachments.length === 0) {
      console.log(dim(`${args.task} has no attachments`))
      return
    }
    for (const attachment of attachments) {
      console.log(
        `${bold(attachment.directory ? `${attachment.name}/` : attachment.name)}  ${dim(fmtBytes(attachment.bytes))}`,
      )
    }
  },
})

export const cleanCommand = defineCommand({
  meta: {
    name: 'clean',
    description: 'Remove worktrees and branches for terminal tasks (dry run by default)',
  },
  args: {
    apply: {
      type: 'boolean',
      description: 'Remove worktrees and branches instead of only reporting them',
      default: false,
    },
  },
  async run({ args }) {
    const root = repoRoot()
    loadConfig(root)
    const { store } = currentRepo()

    const plans = await cleanTerminalWorktrees(store, { repoRoot: root, dryRun: !args.apply })

    if (plans.length === 0) {
      console.log(dim('nothing to clean'))
    } else {
      for (const p of plans) {
        const detail = p.branch ? `${p.path}  branch ${p.branch}` : p.path
        const flag = args.apply ? green('removed') : yellow('would remove')
        console.log(`${flag}  ${bold(p.taskId)}  ${dim(detail)}`)
      }
      if (!args.apply) console.log(dim('\nre-run with --apply to remove them'))
    }

    store.close()
  },
})

export const configCommand = defineCommand({
  meta: { name: 'config', description: 'Print the resolved configuration and where it came from' },
  args: {
    json: { type: 'boolean', description: 'Emit JSON only', default: false },
  },
  run({ args }) {
    const { config, sources } = loadConfig(repoRoot())
    if (hasStaleMaxParallel(repoRoot())) {
      console.error('notice: loop.maxParallel is ignored; configure workers in the global fleet')
    }
    if (args.json) {
      console.log(JSON.stringify(config, null, 2))
      return
    }
    console.log(
      dim(sources.length ? `sources: ${sources.join(', ')}` : 'sources: none (all defaults)'),
    )
    console.log(JSON.stringify(config, null, 2))
  },
})

export const gitRequestCommand = defineCommand({
  meta: {
    name: 'git-request',
    description: 'Request a sanctioned git write from the orchestrator',
  },
  args: {
    verb: {
      type: 'positional',
      description: `The git write to request: ${GIT_REQUEST_VERBS.join(', ')}`,
      required: true,
    },
    message: {
      type: 'string',
      description: 'Commit body, comment text or close reason',
    },
    task: {
      type: 'string',
      description: 'Task id, defaulting to the worktree branch',
      default: '',
    },
  },
  async run({ args }) {
    // The runner never parses prose: only the closed set is accepted, and the
    // verb is validated here so the server is not even asked about the rest.
    const verb = args.verb
    if (!isGitRequestVerb(verb)) throw new Error(`amagi git-request: unknown verb ${verb}`)
    const token = process.env.AMAGI_TASK_TOKEN
    if (!token) throw new Error('AMAGI_TASK_TOKEN is not set; run this inside an amagi worktree')
    const config = loadGlobalConfig()
    const key = process.env.AMAGI_REPO_KEY ?? currentRepo().key
    const taskId = args.task || taskIdFromBranch(git(['rev-parse', '--abbrev-ref', 'HEAD']))
    if (!taskId) throw new Error('could not read the task id from the worktree branch')

    const result = await requestGitWrite({
      baseUrl: `http://${config.server.host}:${config.server.port}`,
      repo: key,
      taskId,
      token,
      verb,
      ...(args.message === undefined ? {} : { message: args.message }),
    })
    console.log(result)
  },
})

export const mergeablePrsCommand = defineCommand({
  meta: {
    name: 'mergeable-prs',
    description: 'List open pull requests that are currently mergeable, for the configured forge',
  },
  async run() {
    const root = repoRoot()
    const { config } = loadConfig(root)
    const forge = makePrDriver(config.forge.kind, config.forge.remote)

    let prs: Awaited<ReturnType<typeof forge.listOpenPrs>>
    try {
      prs = await forge.listOpenPrs(root)
    } catch (err) {
      console.log(red(`failed to list PRs: ${errMsg(err)}`))
      process.exitCode = 1
      return
    }

    const mergeable = prs.filter(
      (p) => p.mergeable === 'MERGEABLE' || p.mergeStateStatus === 'CLEAN',
    )
    if (mergeable.length === 0) {
      console.log(dim('no mergeable pull requests'))
      return
    }

    const header = ['PR', 'BASE', 'HEAD', 'TITLE']
    const rows = mergeable.map((p) => [`#${p.number}`, p.baseRefName, p.headRefName, p.title])
    console.log(
      table([header, ...rows], (row, i) => {
        if (i === 0) return row.map(bold)
        return row.map((c, j) => (j === 0 ? green(c) : c))
      }),
    )
    for (const p of mergeable) console.log(dim(p.url))
  },
})

export const removeCommand = defineCommand({
  meta: { name: 'remove', description: 'Unregister a repository from the workspace' },
  args: {
    key: { type: 'positional', description: 'Registry key', required: true },
  },
  run({ args }) {
    const workspaces = new Workspaces()
    if (!workspaces.remove(args.key)) {
      console.log(red(`unknown repository ${args.key}`))
      process.exitCode = 1
      return
    }
    console.log(green(`removed ${args.key}`))
  },
})

export const reposCommand = defineCommand({
  meta: { name: 'repos', description: 'List registered repositories and their readiness' },
  args: {
    json: { type: 'boolean', description: 'Emit JSON only', default: false },
  },
  async run({ args }) {
    const workspaces = new Workspaces()
    const entries = workspaces.list()
    if (entries.length === 0) {
      console.log(dim('no repositories registered; add one with: amagi add <path>'))
      return
    }
    if (args.json) {
      const out = []
      for (const entry of entries) {
        out.push({ ...entry, ready: await workspaces.diagnose(entry) })
      }
      console.log(JSON.stringify(out, null, 2))
      return
    }
    const rows: string[][] = [['STATUS', 'KEY', 'PATH']]
    for (const entry of entries) {
      const ready = await workspaces.diagnose(entry)
      const ok = ready.every((d) => d.ok)
      rows.push([ok ? 'ready' : 'needs work', entry.key, entry.path])
    }
    console.log(
      table(rows, (row, i) => {
        if (i === 0) return row.map(bold)
        const paint = row[0] === 'ready' ? green : red
        return row.map((c, j) => (j === 0 ? paint(c) : c))
      }),
    )
  },
})

export const reviewCommand = defineCommand({
  meta: { name: 'review', description: 'Manage reviewer instructions' },
  subCommands: {
    eject: defineCommand({
      meta: { name: 'eject', description: 'Copy the built-in review pack for customization' },
      args: {
        repo: {
          type: 'boolean',
          description: 'Write to .amagi/review in the current repository',
          default: false,
        },
        force: {
          type: 'boolean',
          description: 'Overwrite existing built-in pack files',
          default: false,
        },
      },
      run({ args }) {
        const target = ejectReviewPack({
          repoRoot: repoRoot(),
          repo: Boolean(args.repo),
          force: Boolean(args.force),
        })
        console.log(`review pack copied to ${target}`)
      },
    }),
  },
})

export const runCommand = defineCommand({
  meta: {
    name: 'run',
    description: 'Queue a workflow for a named task on the amagi server; an execution node runs it',
  },
  args: {
    task: { type: 'positional', description: 'Task id to run', required: true },
    workflow: { type: 'string', description: 'Path to a task workflow JSON file', required: true },
  },
  async run({ args }) {
    const taskId = args.task.trim()
    if (taskId === '') throw new Error('A task id is required')
    const workflow = TaskWorkflow.parse(await Bun.file(args.workflow).json())
    const { config } = loadConfig(repoRoot())
    const { key, store } = currentRepo()
    store.close()
    const baseUrl = `http://${config.server.host}:${config.server.port}`
    const secret = await fetchOperatorSecret(baseUrl)
    if (!secret) throw new Error(`could not get the operator secret from amagi at ${baseUrl}`)
    const res = await fetch(`${baseUrl}/api/repos/${encodeURIComponent(key)}/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Amagi-Secret': secret },
      body: JSON.stringify({ taskId, workflow }),
    })
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null
      throw new Error(body?.error ?? `HTTP ${res.status}`)
    }
    console.log(`${bold(taskId)}  queued for an execution node`)
    console.log(dim('Follow it with amagi status or in the dashboard.'))
  },
})

export const stopCommand = defineCommand({
  meta: {
    name: 'stop',
    description:
      'Interrupt a running task: park it in cancelled so the runner kills its agent process',
  },
  args: {
    task: { type: 'positional', description: 'Task id to stop', required: true },
  },
  async run({ args }) {
    const { store } = currentRepo()
    try {
      const task = store.task(args.task)
      if (task === null) throw new Error(`unknown task ${args.task}`)
      if (isTerminal(task.state)) {
        throw new Error(`task ${args.task} is already in terminal state ${task.state}`)
      }
      store.append(args.task, {
        type: 'task.state',
        from: task.state,
        to: 'cancelled',
        reason: 'operator interrupt',
      })
      console.log(
        `${bold(args.task)}  ${red('cancelled')}  ${green('running agent will be stopped')}`,
      )
    } finally {
      store.close()
    }
  },
})

export const tuiCommand = defineCommand({
  meta: {
    name: 'tui',
    description: 'Terminal view of the queue, task detail, and pending questions',
  },
  async run() {
    const { config } = loadConfig(repoRoot())
    const { key } = currentRepo()
    const instance = renderTui({
      baseUrl: `http://${config.server.host}:${config.server.port}`,
      repo: key,
    })
    await instance.waitUntilExit()
  },
})
