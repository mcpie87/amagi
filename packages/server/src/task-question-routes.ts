import { canTransition } from '@amagi/core'
import { answerQuestion, askQuestion, questionKind } from '@amagi/core/questions'
import { Hono } from 'hono'
import { resolveTask, resolveTaskQuestion, resolveWorkspace, valid } from './route-utils.ts'
import { AnswerBody, AskBody, AwaitQuery, RepoQuestionParam, RepoTaskIdParam } from './schemas.ts'
import type { TaskRouteDeps } from './task-routes.ts'

export function createTaskQuestionRoutes(deps: TaskRouteDeps) {
  const {
    workspaces,
    notify,
    authorized,
    operatorAuthorized,
    openQuestionGate,
    resolveQuestionGate,
    notifyChannels,
  } = deps
  return new Hono()
    .post(
      '/api/repos/:repo/tasks/:id/questions',
      valid('param', RepoTaskIdParam),
      valid('json', AskBody),
      async (c) => {
        const { repo, id } = c.req.valid('param')
        const { question, options } = c.req.valid('json')
        const { ws, task } = resolveTask(workspaces, repo, id)
        if (!authorized(c, ws.store, id)) {
          return c.json({ error: 'task token mismatch' }, 401)
        }
        if (!canTransition(task.state, 'awaiting_answer')) {
          return c.json({ error: `task ${id} cannot take a question while ${task.state}` }, 409)
        }
        const questionId = crypto.randomUUID()
        const gateRef = await openQuestionGate(ws.tracker, id, {
          id: questionId,
          text: question,
          options,
        })
        askQuestion(ws.store, id, { id: questionId, text: question, options, gateRef })
        void notifyChannels(
          notify,
          ws.store,
          `question from ${id}`,
          question,
          ws.config.notify.desktopFailureAlerts,
        )
        return c.json({ task: ws.store.task(id), question: ws.store.question(questionId) }, 201)
      },
    )
    .get(
      '/api/repos/:repo/tasks/:id/questions/:questionId/await',
      valid('param', RepoQuestionParam),
      valid('query', AwaitQuery),
      (c) => {
        const { repo, id, questionId } = c.req.valid('param')
        const ws = resolveWorkspace(workspaces, repo)
        const { deadlineMs } = c.req.valid('query')
        const question = resolveTaskQuestion(ws, id, questionId)
        if (questionKind(questionId) !== 'agent' && !operatorAuthorized(c)) {
          return c.json({ error: 'operator session required' }, 401)
        }
        if (!authorized(c, ws.store, id)) {
          return c.json({ error: 'task token mismatch' }, 401)
        }
        // An answer that landed before the poll started is not lost.
        if (question.resolvedAt !== null) return c.json({ question })

        return new Promise<Response>((resolve) => {
          let unsub: () => void = () => {}
          let timer: ReturnType<typeof setTimeout> | null = null
          function cleanup(): void {
            if (timer !== null) clearTimeout(timer)
            unsub()
            c.req.raw.signal.removeEventListener('abort', cleanup)
          }
          unsub = ws.store.subscribe((event) => {
            if (event.taskId !== id) return
            const resolved =
              (event.type === 'question.timedout' || event.type === 'question.answered') &&
              event.questionId === questionId
            if (!resolved) return
            cleanup()
            resolve(c.json({ question: ws.store.question(questionId) }))
          })
          timer = setTimeout(() => {
            ws.store.append(id, { type: 'question.timedout', questionId })
            cleanup()
            resolve(c.json({ question: ws.store.question(questionId) }))
          }, deadlineMs)
          c.req.raw.signal.addEventListener('abort', cleanup, { once: true })
        })
      },
    )
    .post(
      '/api/repos/:repo/tasks/:id/questions/:questionId/answer',
      valid('param', RepoQuestionParam),
      valid('json', AnswerBody),
      async (c) => {
        const { repo, id, questionId } = c.req.valid('param')
        const { answer, via } = c.req.valid('json')
        const { ws } = resolveTask(workspaces, repo, id)
        if (!authorized(c, ws.store, id)) {
          return c.json({ error: 'task token mismatch' }, 401)
        }
        const question = resolveTaskQuestion(ws, id, questionId)
        const rejection = answerQuestion(ws.store, question, answer, via, operatorAuthorized(c))
        if (rejection !== null) return c.json({ error: rejection.error }, rejection.status)
        await resolveQuestionGate(ws.tracker, question.gateRef)
        return c.json({ task: ws.store.task(id), question: ws.store.question(questionId) })
      },
    )
}
