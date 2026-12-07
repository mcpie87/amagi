import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import {
  type ExecOptions,
  type ExecResult,
  errMsg,
  exec,
  hostStateHome,
  type PullRequest,
  type StartResult,
} from '@amagi/core'
import { HUMAN_ONLY_LABEL, PROPOSED_LABEL } from '@amagi/core/beads-labels'
import {
  issueWorkflowSteps,
  type TaskWorkflow,
  type WorkflowCustomStep,
  workflowDemoStep,
  workflowRouteTarget,
} from '@amagi/core/workflow'
import { WorkflowSandbox } from '@amagi/core/workflow-sandbox'
import { HTTPException } from 'hono/http-exception'
import * as z from 'zod'
import {
  readWorkflowLibrary,
  readWorkflowState,
  type SavedWorkflow,
  workflowLibraryPath,
  writeWorkflowState,
} from './workflow-library.ts'

export const WorkflowValues = z.record(
  z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/),
  z
    .string()
    .max(8192)
    .refine((value) => !value.includes('\0'), 'Inputs must not contain NUL'),
)
export const MockWorkflowIssue = z.strictObject({
  title: z.string().trim().min(1).max(200),
  inputs: WorkflowValues,
  label: z.string().trim().max(100).default(''),
})
export const TriggerSelection = z.strictObject({
  workflowId: z.uuid(),
  label: z
    .string()
    .trim()
    .max(100)
    .refine(
      (label) => label !== '' && !/[\s,]/.test(label) && !label.includes('\0'),
      'Enter one label without spaces or commas',
    )
    .refine(
      (label) => label !== HUMAN_ONLY_LABEL && label !== PROPOSED_LABEL,
      'That label keeps issues out of the ready queue',
    ),
})

export type WorkflowIssue = {
  id: string
  title: string
  description: string
  labels: string[]
  inputs: Record<string, string>
}
export type WorkflowRepository = {
  key: string
  name: string
  ready(): Promise<WorkflowIssue[]>
  claim(id: string): Promise<WorkflowIssue | null>
  release(id: string): Promise<void>
  runCommand(command: string, options: ExecOptions): Promise<ExecResult>
  openMergeRequest(issue: WorkflowIssue, branch: string): Promise<PullRequest>
  closeIssue(issue: WorkflowIssue, mergeRequestUrl?: string): Promise<void>
  startTask?(
    id: string,
    workflow: TaskWorkflow,
    name: string,
    canStart: () => boolean,
  ): Promise<StartResult>
  enqueue?(input: z.infer<typeof MockWorkflowIssue>): string
}

const Trigger = TriggerSelection.partial({ label: true }).extend({ repo: z.string() })
const Run = z.object({
  id: z.uuid(),
  repo: z.string(),
  workflowId: z.uuid(),
  issueId: z.string(),
  status: z.enum(['running', 'started', 'succeeded', 'failed']),
  stdout: z.string(),
  stderr: z.string(),
  exitCode: z.number().optional(),
  error: z.string().optional(),
  mergeRequestUrl: z.string().optional(),
  issueClosed: z.boolean().optional(),
})
const State = z.object({ triggers: z.array(Trigger), runs: z.array(Run) })
type WorkflowRun = z.infer<typeof Run>
type WorkflowTrigger = z.infer<typeof Trigger>
type WorkflowTriggerSelection = z.infer<typeof TriggerSelection>
type MockIssueInput = z.infer<typeof MockWorkflowIssue>
type IssueFilingTarget = WorkflowTriggerSelection & { workflowName: string; inputs: string[] }

export const workflowTriggerPath = () => join(hostStateHome(), 'amagi', 'workflow-triggers.json')

function filingTarget(
  trigger: WorkflowTrigger | undefined,
  workflowPath: string,
): IssueFilingTarget | null {
  if (trigger?.label === undefined) return null
  const saved = readWorkflowLibrary(workflowPath).find(({ id }) => id === trigger.workflowId)
  return saved === undefined
    ? null
    : {
        workflowId: saved.id,
        label: trigger.label,
        workflowName: saved.name,
        inputs: saved.workflow.inputs ?? [],
      }
}

export function configuredIssueFilingTarget(repo: string): IssueFilingTarget | null {
  const { triggers } = readWorkflowState(workflowTriggerPath(), State, { triggers: [], runs: [] })
  const trigger = triggers.find((entry) => entry.repo === repo)
  return filingTarget(trigger, workflowLibraryPath())
}

export type WorkflowAutomation = {
  tick(): Promise<void>
  holdsClaim(repo: string, issueId: string): boolean
  runStandaloneCommand?: WorkflowRepository['runCommand'] | undefined
  start(intervalMs?: number): () => Promise<void>
  state(): {
    lab: boolean
    repositories: { key: string; name: string }[]
    triggers: (WorkflowTrigger & { error?: string | undefined })[]
    runs: WorkflowRun[]
  }
  enable(repo: string, selection: WorkflowTriggerSelection): void
  disable(repo: string): void
  filingTarget(repo: string): IssueFilingTarget | null
  allowsEdit(workflowId: string, workflow: TaskWorkflow): void
  uses(workflowId: string): boolean
  enqueue(repo: string, input: MockIssueInput): string
}
const historySize = 30

export const runWorkflowCommand: WorkflowRepository['runCommand'] = (command, options) =>
  exec(['bash', '--noprofile', '--norc', '-p', '-c', command], options)

export function workflowEnvironment(workflow: TaskWorkflow, values: Record<string, string>) {
  const env: Record<string, string> = {}
  for (const name of workflow.inputs ?? []) {
    if (!Object.hasOwn(values, name)) return `Missing input ${name}`
    const value = values[name]
    if (value === undefined || value.length > 8192 || value.includes('\0'))
      return `Invalid input ${name}`
    env[name] = value
  }
  return env
}

type WorkflowObserver = {
  start(step: WorkflowCustomStep): void
  output(text: string): void
  finish(ok: boolean, message?: string): void
}

export async function executeWorkflow(
  workflow: TaskWorkflow,
  steps: ReadonlyMap<string, WorkflowCustomStep>,
  values: Record<string, string>,
  signal: AbortSignal,
  command: WorkflowRepository['runCommand'] = runWorkflowCommand,
  issueRun?: {
    issue: WorkflowIssue
    repository: WorkflowRepository
    recordMergeRequest: (pr: PullRequest) => void
    recordIssueClosed: () => void
  },
  observer?: WorkflowObserver,
): Promise<ExecResult> {
  const env = workflowEnvironment(workflow, values)
  if (typeof env === 'string') throw new HTTPException(422, { message: env })
  await using sandbox = new WorkflowSandbox(exec)
  const limit = new AbortController()
  const commandSignal = AbortSignal.any([signal, limit.signal])
  const deadline = performance.now() + 30_000
  let outputBytes = 0
  let stdout = ''
  let stderr = ''
  let exitCode = 0
  let mergeRequestUrl: string | undefined
  const hasMergeRequestStep = [...steps.values()].some(({ kind }) => kind === 'openMergeRequest')
  let step = steps.get(workflowRouteTarget(workflow.graph, 'start'))
  while (step !== undefined) {
    signal.throwIfAborted()
    if (step.sandboxImage === undefined) {
      const closing = sandbox.close()
      if (closing) await closing
    }
    observer?.start(step)
    let message: string | undefined
    if (step.kind === 'terminal' && step.command !== undefined) {
      observer?.output(`$ ${step.command}\n`)
      const timeoutMs = Math.ceil(deadline - performance.now())
      if (timeoutMs <= 0)
        throw new HTTPException(422, { message: 'Workflow timed out after 30 seconds' })
      const options: ExecOptions = {
        env,
        timeoutMs,
        signal: commandSignal,
        onOutput: (text) => {
          outputBytes += Buffer.byteLength(text)
          if (outputBytes > 64 * 1024) limit.abort()
          else observer?.output(text)
        },
      }
      const { title } = step
      const result =
        step.sandboxImage === undefined
          ? await command(step.command, options)
          : await sandbox.run(step.sandboxImage, step.command, options).catch((error: unknown) => {
              signal.throwIfAborted()
              throw new HTTPException(422, {
                message: `Sandbox for ${title}: ${errMsg(error)}`,
              })
            })
      if (limit.signal.aborted)
        throw new HTTPException(422, { message: 'Workflow output exceeded 64 KiB' })
      signal.throwIfAborted()
      if (result.exitCode !== 0) message = `Command exited ${result.exitCode}`
      stdout += result.stdout
      stderr += result.stderr
      exitCode = result.exitCode
    } else if (issueRun !== undefined) {
      const { issue, repository, recordMergeRequest, recordIssueClosed } = issueRun
      try {
        if (step.kind === 'openMergeRequest') {
          if (!env.BRANCH) throw new Error('BRANCH must name a branch with changes')
          if (mergeRequestUrl !== undefined)
            throw new Error('This run already opened a merge request')
          const pr = await repository.openMergeRequest(issue, env.BRANCH)
          if (pr.url.trim() === '') throw new Error('The forge returned an empty merge request URL')
          recordMergeRequest(pr)
          mergeRequestUrl = pr.url
          observer?.output(`Opened ${pr.url}\n`)
        } else if (step.kind === 'closeIssue') {
          if (hasMergeRequestStep && mergeRequestUrl === undefined) {
            throw new Error('Issue left unclosed because no merge request was opened')
          }
          await repository.closeIssue(issue, mergeRequestUrl)
          recordIssueClosed()
          observer?.output(`Closed ${issue.id}\n`)
        }
        exitCode = 0
      } catch (error) {
        message = errMsg(error)
        stderr += `${step.title}: ${message}\n`
        exitCode = 1
      }
    }
    observer?.finish(exitCode === 0, message)
    const next = exitCode === 0 ? step.next : step.failed
    step = next === undefined ? undefined : steps.get(next)
  }
  return { stdout, stderr, exitCode }
}

export function createWorkflowAutomation({
  path,
  workflowPath,
  repositories,
  lab = false,
  runStandaloneCommand,
}: {
  path: string
  workflowPath: string
  repositories: () => WorkflowRepository[]
  lab?: boolean
  runStandaloneCommand?: WorkflowRepository['runCommand']
}): WorkflowAutomation {
  let stored: z.infer<typeof State> | undefined
  const errors = new Map<string, string>()
  const stop = new AbortController()
  let ticking: Promise<void> | undefined
  const put = (state: z.infer<typeof State>) => {
    writeWorkflowState(path, state)
    stored = state
  }
  const load = () => {
    if (stored !== undefined) return stored
    const state = readWorkflowState(path, State, { triggers: [], runs: [] })
    if (state.runs.some(({ status }) => status === 'running')) {
      put({
        ...state,
        runs: state.runs.map((run) =>
          run.status === 'running'
            ? { ...run, status: 'failed', error: 'Server stopped while this run was active' }
            : run,
        ),
      })
    }
    stored ??= state
    return stored
  }
  const record = (run: WorkflowRun) => {
    const state = load()
    const index = state.runs.findIndex(({ id }) => id === run.id)
    const runs = [...state.runs]
    if (index >= 0) runs[index] = run
    else {
      runs.unshift(run)
      const old = runs[historySize]
      if (old !== undefined) runs[historySize] = { ...old, stdout: '', stderr: '' }
    }
    put({ ...state, runs })
  }
  const holdsClaim = (repo: string, id: string) =>
    load().runs.some(
      (run) =>
        run.repo === repo &&
        run.issueId === id &&
        (run.status === 'running' || (!run.issueClosed && run.mergeRequestUrl !== undefined)),
    )
  const repositoryFor = (repo: string) => repositories().find(({ key }) => key === repo)
  const assertSupported = (repository: WorkflowRepository, workflow: TaskWorkflow) => {
    if (workflowDemoStep(workflow.graph)) {
      throw new HTTPException(409, { message: 'Demo recordings cannot use ready issue triggers' })
    }
    const steps = issueWorkflowSteps(workflow.graph)
    if (steps !== undefined) {
      if (lab && [...steps.values()].some(({ sandboxImage }) => sandboxImage !== undefined)) {
        throw new HTTPException(409, { message: 'Podman sandboxes cannot run in the workflow lab' })
      }
      return
    }
    if (workflow.graph.customOnly) {
      throw new HTTPException(409, {
        message: 'Connect terminal or issue steps before enabling a trigger',
      })
    }
    if (repository.startTask === undefined) {
      throw new HTTPException(409, {
        message: 'This source supports only terminal and issue actions',
      })
    }
  }
  const tickRepository = async (
    trigger: WorkflowTrigger,
    repository: WorkflowRepository | undefined,
    library: SavedWorkflow[],
  ) => {
    const { repo, workflowId, label } = trigger
    if (label === undefined) return
    const canStart = () => !stop.signal.aborted && load().triggers.includes(trigger)
    try {
      if (repository === undefined)
        throw new Error('Beads repository unavailable or workers disabled')
      const saved = library.find(({ id }) => id === workflowId)
      if (saved === undefined) throw new Error('Saved workflow not found')
      assertSupported(repository, saved.workflow)
      const ready = await repository.ready()
      if (!canStart()) return
      const handled = new Set(
        load()
          .runs.filter((run) => run.repo === repo)
          .map((run) => run.issueId),
      )
      errors.delete(repo)
      const issue = ready.find(({ id, labels, inputs }) => {
        if (handled.has(id) || !labels.includes(label)) return false
        const env = workflowEnvironment(saved.workflow, inputs)
        if (typeof env !== 'string') return true
        if (!errors.has(repo)) errors.set(repo, `Issue ${id} is waiting: ${env}`)
        return false
      })
      if (issue === undefined) return
      let run: WorkflowRun = {
        id: randomUUID(),
        repo,
        workflowId,
        issueId: issue.id,
        status: 'running',
        stdout: '',
        stderr: '',
      }
      const steps = issueWorkflowSteps(saved.workflow.graph)
      if (steps === undefined) {
        const result = await repository.startTask?.(issue.id, saved.workflow, saved.name, canStart)
        if (result?.ok) record({ ...run, status: 'started' })
        else if (result && canStart()) errors.set(repo, result.error)
        return
      }
      const claimed = await repository.claim(issue.id)
      if (claimed === null) return
      try {
        if (!canStart()) return
        record(run)
        const result = await executeWorkflow(
          saved.workflow,
          steps,
          claimed.inputs,
          stop.signal,
          repository.runCommand,
          {
            issue: claimed,
            repository,
            recordMergeRequest: ({ url }) => {
              run = { ...run, mergeRequestUrl: url }
              record(run)
            },
            recordIssueClosed: () => {
              run = { ...run, issueClosed: true }
            },
          },
        )
        record({ ...run, ...result, status: result.exitCode === 0 ? 'succeeded' : 'failed' })
      } catch (error) {
        record({ ...run, status: 'failed', error: errMsg(error) })
      } finally {
        if (!run.issueClosed && run.mergeRequestUrl === undefined) {
          await repository.release(claimed.id)
        }
      }
    } catch (error) {
      errors.set(repo, errMsg(error))
    }
  }
  const tick = () => {
    if (ticking !== undefined) return ticking
    const { triggers } = load()
    if (stop.signal.aborted || triggers.length === 0) return Promise.resolve()
    const sources = repositories()
    const library = readWorkflowLibrary(workflowPath)
    ticking = Promise.all(
      triggers.map((trigger) =>
        tickRepository(
          trigger,
          sources.find(({ key }) => key === trigger.repo),
          library,
        ),
      ),
    )
      .then(() => {})
      .finally(() => {
        ticking = undefined
      })
    return ticking
  }
  return {
    tick,
    holdsClaim,
    runStandaloneCommand,
    start(intervalMs = 5000) {
      const check = () =>
        void Promise.resolve()
          .then(tick)
          .catch((error: unknown) => {
            console.warn(`workflow triggers: ${errMsg(error)}`)
          })
      const timer = setInterval(check, intervalMs)
      check()
      return async () => {
        clearInterval(timer)
        stop.abort(new Error('Workflow worker stopped'))
        await ticking
      }
    },
    state() {
      const { triggers, runs } = load()
      return {
        lab,
        repositories: repositories().map(({ key, name }) => ({ key, name })),
        triggers: triggers.map((trigger) => ({ ...trigger, error: errors.get(trigger.repo) })),
        runs: runs.slice(0, historySize),
      }
    },
    enable(repo: string, selection: WorkflowTriggerSelection) {
      const repository = repositoryFor(repo)
      if (repository === undefined)
        throw new HTTPException(404, { message: 'Beads source not found or workers disabled' })
      const saved = readWorkflowLibrary(workflowPath).find(({ id }) => id === selection.workflowId)
      if (saved === undefined) throw new HTTPException(404, { message: 'Workflow not found' })
      assertSupported(repository, saved.workflow)
      const state = load()
      put({
        ...state,
        triggers: [
          ...state.triggers.filter((trigger) => trigger.repo !== repo),
          { repo, ...selection },
        ],
      })
      errors.delete(repo)
    },
    disable(repo: string) {
      const state = load()
      put({ ...state, triggers: state.triggers.filter((trigger) => trigger.repo !== repo) })
      errors.delete(repo)
    },
    filingTarget(repo: string) {
      if (lab || repositoryFor(repo) === undefined) return null
      const trigger = load().triggers.find((entry) => entry.repo === repo)
      return filingTarget(trigger, workflowPath)
    },
    allowsEdit(workflowId: string, workflow: TaskWorkflow) {
      for (const { repo, workflowId: selectedId } of load().triggers) {
        if (selectedId !== workflowId) continue
        const repository = repositoryFor(repo)
        if (repository !== undefined) assertSupported(repository, workflow)
      }
    },
    uses(workflowId: string) {
      return load().triggers.some((trigger) => trigger.workflowId === workflowId)
    },
    enqueue(repo: string, input: MockIssueInput) {
      if (!lab) throw new HTTPException(404)
      const repository = repositoryFor(repo)
      if (!repository?.enqueue)
        throw new HTTPException(404, { message: 'Mock Beads source not found' })
      if (
        !load().triggers.some((trigger) => trigger.repo === repo && trigger.label !== undefined)
      ) {
        throw new HTTPException(409, { message: 'Enable a labeled trigger for this source first' })
      }
      return repository.enqueue(input)
    },
  }
}
