import { mkdirSync } from 'node:fs'
import {
  type AgentStartOptions,
  type ChatConversation,
  errMsg,
  exec,
  HARDCODED_EFFORTS,
  type Harness,
  holdTaskForChat,
  listModelsCached,
  makeHarness,
  readCachedModels,
  resolveHarnessKind,
  runStateDir,
  taskChatSystemPrompt,
  type Workspace,
  type Workspaces,
} from '@amagi/core'
import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import * as z from 'zod'
import { capabilityError, resolveWorkspace, valid } from './route-utils.ts'
import {
  ChatConversationBody,
  ChatPageBody,
  IssueCreateBody,
  RepoChatIdParam,
  RepoHarnessParam,
  RepoParam,
} from './schemas.ts'
import { readWorkflowLibrary, workflowLibraryPath } from './workflow-library.ts'

const SYSTEM_PROMPT =
  'You are a helpful assistant chatting about the selected repository. You may inspect its files, but do not modify files or run commands that change repository state. Answer directly and use Markdown when it helps.'

const TaskDraftBody = z.strictObject({ workflowId: z.uuid() })
const IssueDraft = IssueCreateBody.pick({ title: true }).extend({
  description: z.string().trim().min(1),
})
const PLAN_PROMPT = `Help the operator turn their idea into a task for the issue tracker. Inspect the repository as needed and ask focused questions when scope or acceptance is unclear. Do not file an issue or implement the task. When the draft is ready or revised, end your reply with a fenced \`json\` block containing only {"title":"Short task title","description":"Markdown task spec with acceptance criteria"}.`

function planDraft(reply: string): z.infer<typeof IssueDraft> | null {
  const text = reply.trimEnd()
  const start = text.lastIndexOf('\n```json') + 1
  const block = text.slice(start).match(/^```json[ \t]*\r?\n([\s\S]*)\r?\n```$/)
  if (!block?.[1]) return null
  try {
    const parsed = IssueDraft.safeParse(JSON.parse(block[1]))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

type ChatHarnessConfig = Parameters<typeof makeHarness>[0]
const HARNESS_KINDS = ['claude', 'codex', 'opencode', 'omp'] as const

export type ChatRouteDeps = {
  workspaces: Workspaces
  harnessFor?: (ws: Workspace, config: ChatHarnessConfig) => Harness
  busy?: Set<string>
  workflowPath?: string
  /** Kill switches for chat agents running in a task worktree, keyed by taskChatKey. */
  liveTaskChats: Map<string, () => Promise<void>>
}

export const taskChatKey = (ws: Workspace, taskId: string): string => `${ws.key}/task/${taskId}`

function transcript(history: { role: 'user' | 'assistant'; content: string }[], message: string) {
  if (history.length === 0) return message
  return `Conversation history as JSON data:\n${JSON.stringify(history)}\n\nCurrent user message:\n${message}`
}

function chatTitle(message: string): string {
  const title = message.replace(/\s+/g, ' ').trim()
  return title.length > 48 ? `${title.slice(0, 48)}…` : title || 'New chat'
}

function chatModels(config: ChatHarnessConfig, listed: string[]): string[] {
  return [
    ...new Set([...listed, config.model].filter((model): model is string => model !== undefined)),
  ]
}

function chatEfforts(config: ChatHarnessConfig): string[] {
  return [
    ...new Set(
      [...(HARDCODED_EFFORTS[config.kind] ?? []), config.effort].filter(
        (effort): effort is string => effort !== undefined,
      ),
    ),
  ]
}

export function createChatRoutes({
  workspaces,
  harnessFor,
  busy = new Set<string>(),
  liveTaskChats,
  workflowPath = workflowLibraryPath(),
}: ChatRouteDeps) {
  return new Hono()
    .post(
      '/api/repos/:repo/chat/plan',
      valid('param', RepoParam),
      valid('json', TaskDraftBody),
      (c) => {
        const ws = resolveWorkspace(workspaces, c.req.valid('param').repo)
        const { workflowId } = c.req.valid('json')
        const saved = readWorkflowLibrary(workflowPath).find(({ id }) => id === workflowId)
        if (saved === undefined) return c.json({ error: 'Saved workflow not found' }, 404)
        if (saved.category !== 'task') {
          return c.json({ error: 'Only Task workflows can start drafts' }, 409)
        }
        const capability = capabilityError(ws.tracker, 'create')
        if (capability !== null) return c.json({ error: capability }, 501)
        const { kind, model, effort } = ws.config.harness.implement
        const conversation = ws.store.createChatConversation({
          id: crypto.randomUUID(),
          title: saved.name,
          harness: kind,
          model: model ?? '',
          effort: effort ?? '',
          messages: [],
          plan: { prompt: '', tracker: ws.tracker.kind, draft: null },
        })
        return c.json({ id: conversation.id }, 201)
      },
    )
    .get('/api/repos/:repo/chat/options', valid('param', RepoParam), (c) => {
      const { repo } = c.req.valid('param')
      const ws = resolveWorkspace(workspaces, repo)
      const configs = HARNESS_KINDS.map((kind) => resolveHarnessKind(ws.config, kind))
      const harnesses = configs.map((config) => ({
        kind: config.kind,
        ...(config.model === undefined ? {} : { model: config.model }),
        ...(config.effort === undefined ? {} : { effort: config.effort }),
      }))
      const modelEntries = configs.map(
        (config) => [config.kind, chatModels(config, readCachedModels(config.kind))] as const,
      )
      const effortEntries = configs.map((config) => [config.kind, chatEfforts(config)] as const)
      const defaultConfig = ws.config.harness.implement
      return c.json({
        harnesses,
        models: Object.fromEntries(modelEntries),
        efforts: Object.fromEntries(effortEntries),
        defaultHarness: {
          kind: defaultConfig.kind,
          ...(defaultConfig.model === undefined ? {} : { model: defaultConfig.model }),
          ...(defaultConfig.effort === undefined ? {} : { effort: defaultConfig.effort }),
        },
      })
    })
    .get('/api/repos/:repo/chat/models/:kind', valid('param', RepoHarnessParam), async (c) => {
      const { repo, kind } = c.req.valid('param')
      const ws = resolveWorkspace(workspaces, repo)
      const config = resolveHarnessKind(ws.config, kind)
      const listed = await listModelsCached(kind, () =>
        (harnessFor?.(ws, config) ?? makeHarness(config)).listModels(),
      )
      return c.json({ models: chatModels(config, listed) })
    })
    .get('/api/repos/:repo/chat/:id', valid('param', RepoChatIdParam), (c) => {
      const { repo, id } = c.req.valid('param')
      const conversation = resolveWorkspace(workspaces, repo).store.chatConversation(id)
      return conversation === null
        ? c.json({ error: 'chat session not found' }, 404)
        : c.json(conversation)
    })
    .put(
      '/api/repos/:repo/chat/:id',
      valid('param', RepoChatIdParam),
      valid('json', ChatConversationBody),
      (c) => {
        const { repo, id } = c.req.valid('param')
        const body = c.req.valid('json')
        const key = `${repo}/${id}`
        if (busy.has(key)) return c.json({ error: 'this conversation is already responding' }, 409)
        const store = resolveWorkspace(workspaces, repo).store
        const previous = store.chatConversation(id)
        if (
          previous !== null &&
          previous.messages.length > 0 &&
          previous.harness !== body.harness
        ) {
          return c.json({ error: 'the harness cannot change after a conversation starts' }, 409)
        }
        const conversation = store.createChatConversation({
          id,
          title: body.title,
          harness: body.harness,
          model: body.model,
          effort: body.effort,
          messages: body.messages,
          ...(body.customModel === undefined ? {} : { customModel: body.customModel }),
          ...(body.taskId === undefined ? {} : { taskId: body.taskId }),
          ...(body.sessionId === undefined ? {} : { sessionId: body.sessionId }),
        })
        return c.json(conversation)
      },
    )
    .post(
      '/api/repos/:repo/chat',
      valid('param', RepoParam),
      valid('json', ChatPageBody),
      async (c) => {
        const { repo } = c.req.valid('param')
        const body = c.req.valid('json')
        const ws = resolveWorkspace(workspaces, repo)
        const key = `${repo}/${body.conversationId}`
        if (busy.has(key)) return c.json({ error: 'this conversation is already responding' }, 409)
        const previous = ws.store.chatConversation(body.conversationId)
        if (
          previous !== null &&
          previous.messages.length > 0 &&
          previous.harness !== body.harness
        ) {
          return c.json({ error: 'the harness cannot change after a conversation starts' }, 409)
        }
        const plan = previous?.plan
        if (plan?.issueId !== undefined) {
          return c.json({ error: `This plan session already filed ${plan.issueId}.` }, 409)
        }
        if (plan !== undefined && body.taskId !== undefined) {
          return c.json({ error: 'A plan session cannot be attached to a task' }, 409)
        }
        const taskId = body.taskId ?? previous?.taskId
        const sessionId = body.sessionId ?? previous?.sessionId
        const customModel = body.customModel ?? previous?.customModel
        // Two conversations on one task would share its worktree.
        const taskKey = taskId === undefined ? null : `${repo}/task/${taskId}`
        if (taskKey !== null && busy.has(taskKey)) {
          return c.json({ error: `an agent is already responding on ${taskId}` }, 409)
        }

        const harnessConfig = resolveHarnessKind(ws.config, body.harness)
        const config = {
          ...harnessConfig,
          ...(body.model === undefined ? {} : { model: body.model }),
          ...(body.effort === undefined ? {} : { effort: body.effort }),
        }

        const harness = harnessFor?.(ws, config) ?? makeHarness(config)
        busy.add(key)
        if (taskKey !== null) busy.add(taskKey)
        const release = () => {
          busy.delete(key)
          if (taskKey !== null) busy.delete(taskKey)
        }
        try {
          const models = chatModels(
            harnessConfig,
            await listModelsCached(harnessConfig.kind, () => harness.listModels()),
          )
          if (body.model !== undefined && customModel !== true && !models.includes(body.model)) {
            release()
            return c.json({ error: `model is not available for ${body.harness}` }, 400)
          }
          const efforts = chatEfforts(harnessConfig)
          if (body.effort !== undefined && !efforts.includes(body.effort)) {
            release()
            return c.json({ error: `effort is not available for ${body.harness}` }, 400)
          }
        } catch (err) {
          release()
          throw err
        }
        const priorMessages =
          previous?.messages ??
          body.history.map((message) => ({
            ...message,
            id: crypto.randomUUID(),
          }))
        const userMessage = {
          id: crypto.randomUUID(),
          role: 'user' as const,
          content: body.message,
        }
        const assistantMessage = {
          id: crypto.randomUUID(),
          role: 'assistant' as const,
          content: '',
        }
        const priorUserMessage = priorMessages.find((message) => message.role === 'user')
        const conversation: ChatConversation = {
          id: body.conversationId,
          title: previous?.title ?? chatTitle(priorUserMessage?.content ?? body.message),
          harness: body.harness,
          model: body.model ?? '',
          effort: body.effort ?? '',
          ...(customModel === undefined ? {} : { customModel }),
          ...(taskId === undefined ? {} : { taskId }),
          ...(sessionId === undefined ? {} : { sessionId }),
          ...(plan === undefined ? {} : { plan: { ...plan, draft: null } }),
          messages: [...priorMessages, userMessage, assistantMessage],
          updatedAt: previous?.updatedAt ?? Date.now(),
        }
        ws.store.saveChatConversation(conversation)
        return streamSSE(c, async (stream) => {
          let proc: ReturnType<Harness['start']> | undefined
          let reply = ''
          let draft: z.infer<typeof IssueDraft> | null = null
          let finalSessionId = sessionId
          stream.onAbort(() => {
            if (proc !== undefined) void proc.kill()
          })
          try {
            const shared = {
              model: config.model,
              effort: config.effort,
              // Chats bypass seats; only the host-wide process cap can queue them.
              seat: null,
              ...(config.allowedTools === undefined ? {} : { allowedTools: config.allowedTools }),
              extraArgs: config.extraArgs,
            }
            let opts: AgentStartOptions = {
              ...shared,
              cwd: ws.root,
              prompt: transcript(
                priorMessages.slice(-50).map(({ role, content }) => ({ role, content })),
                body.message,
              ),
              systemPrompt:
                plan === undefined
                  ? SYSTEM_PROMPT
                  : `${SYSTEM_PROMPT}\n\n${plan.prompt ? `${plan.prompt}\n\n` : ''}${PLAN_PROMPT}`,
              permissions: 'read-only',
            }
            if (taskId !== undefined) {
              await stream.writeSSE({
                event: 'agent',
                data: JSON.stringify({ kind: 'status', message: 'Preparing the task worktree…' }),
              })
              const hold = await holdTaskForChat(
                {
                  store: ws.store,
                  tracker: ws.tracker,
                  config: ws.config,
                  repoRoot: ws.root,
                  repoName: ws.name,
                  exec,
                },
                taskId,
              )
              if (!hold.ok) throw new Error(hold.error)
              const runState = runStateDir(taskId)
              mkdirSync(runState, { recursive: true })
              opts = {
                ...shared,
                cwd: hold.cwd,
                // A resumed session already holds the conversation.
                prompt:
                  sessionId === undefined
                    ? transcript(
                        priorMessages.slice(-50).map(({ role, content }) => ({ role, content })),
                        body.message,
                      )
                    : body.message,
                systemPrompt: taskChatSystemPrompt({
                  task: hold.task,
                  worktree: hold.cwd,
                  branch: hold.branch,
                  baseBranch: ws.config.repo.baseBranch,
                  prUrl: hold.prUrl,
                }),
                permissions: config.permissions,
                env: {
                  AMAGI_TASK_TOKEN: ws.store.token(taskId),
                  AMAGI_WORKTREE: hold.cwd,
                  AMAGI_REPO_ROOT: ws.root,
                  AMAGI_RUN_STATE: runState,
                },
              }
            }
            proc =
              taskId !== undefined && sessionId !== undefined
                ? harness.resume(sessionId, opts)
                : harness.start(opts)
            const live = proc
            if (taskId !== undefined) liveTaskChats.set(taskChatKey(ws, taskId), () => live.kill())
            for await (const event of proc.events()) {
              if (stream.aborted) break
              if (event.kind === 'text') reply += event.text
              await stream.writeSSE({ event: 'agent', data: JSON.stringify(event) })
            }
            const outcome = await proc.done
            finalSessionId = outcome.sessionId ?? finalSessionId
            if (!stream.aborted) {
              if (plan !== undefined && outcome.ok) draft = planDraft(reply)
              await stream.writeSSE({
                event: 'done',
                data: JSON.stringify({
                  ok: outcome.ok,
                  error: outcome.ok ? undefined : (outcome.summary ?? outcome.stderr),
                  sessionId: outcome.sessionId,
                  ...(plan === undefined ? {} : { draft }),
                }),
              })
            }
          } catch (err) {
            if (!stream.aborted) {
              await stream.writeSSE({
                event: 'error',
                data: JSON.stringify({ error: errMsg(err) }),
              })
            }
          } finally {
            if (taskId !== undefined) liveTaskChats.delete(taskChatKey(ws, taskId))
            ws.store.saveChatConversation({
              ...conversation,
              ...(finalSessionId === undefined ? {} : { sessionId: finalSessionId }),
              ...(plan === undefined ? {} : { plan: { ...plan, draft } }),
              messages: conversation.messages.map((message) =>
                message.id === assistantMessage.id ? { ...message, content: reply } : message,
              ),
            })
            release()
          }
        })
      },
    )
}
