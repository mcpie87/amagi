import type { WorkflowAgentStep, WorkflowIntervention } from '@amagi/core/workflow'
import { useState } from 'react'
import { apiBase } from '../api.ts'
import { refreshPoll } from '../hub-client.ts'
import { input, secondary } from './settings-ui.tsx'
import { postJson } from './task-post.ts'

async function postWorkflowIntervention(
  repo: string,
  taskId: string,
  request: WorkflowIntervention,
) {
  const repoUrl = `${apiBase}/api/repos/${encodeURIComponent(repo)}`
  const res = await postJson(`${repoUrl}/runs/${encodeURIComponent(taskId)}/intervention`, request)
  refreshPoll(`${repoUrl}/runner`)
  if (res.ok) return null
  return {
    error: res.status === 0 ? 'Could not reach the Amagi server.' : res.error,
    status: res.status,
  }
}

type DiscussionRequest = Extract<WorkflowIntervention, { message: string }>
type DiscussionSubmission = {
  stepId: string
  action: DiscussionRequest['action']
  locked: boolean
  error: string | null
}

export type DiscussionIntervention = {
  submitted: DiscussionSubmission | undefined
  submit: (request: DiscussionRequest) => Promise<void>
}

export function useDiscussionIntervention(repo: string, taskId: string): DiscussionIntervention {
  const [submitted, setSubmitted] = useState<DiscussionSubmission>()
  const submit = async ({ stepId, action, message }: DiscussionRequest) => {
    if (submitted?.stepId === stepId && submitted.locked) return
    setSubmitted({ stepId, action, locked: true, error: null })
    const result = await postWorkflowIntervention(repo, taskId, { stepId, action, message })
    if (result !== null) {
      setSubmitted((current) =>
        current?.stepId === stepId
          ? {
              stepId,
              action,
              locked: result.status === 404 || result.status === 409,
              error: result.error,
            }
          : current,
      )
    }
  }
  return { submitted, submit }
}

export function WorkflowStepControls({
  repo,
  taskId,
  step,
}: {
  repo: string
  taskId: string
  step: Exclude<WorkflowAgentStep, { stepSeq: number }> | undefined
}) {
  const [guidance, setGuidance] = useState('')
  const [busy, setBusy] = useState(false)
  const [requested, setRequested] = useState<Pick<WorkflowIntervention, 'action' | 'stepId'>>()
  const [error, setError] = useState<string | null>(null)
  const intervene = async (request: Exclude<WorkflowIntervention, DiscussionRequest>) => {
    setBusy(true)
    setError(null)
    const result = await postWorkflowIntervention(repo, taskId, request)
    if (result === null) {
      setRequested({ action: request.action, stepId: request.stepId })
      if (request.action === 'resume') setGuidance('')
    } else {
      setError(result.error)
    }
    setBusy(false)
  }

  if (step === undefined && error === null) return null
  const pending = requested?.stepId === step?.id ? requested?.action : undefined
  return (
    <section
      aria-label="Workflow agent step"
      className="mt-4 space-y-2 rounded-lg border border-line bg-surface px-4 py-3"
    >
      {step !== undefined && (
        <>
          <h2 className="font-medium text-fg-strong">Current agent step: {step.phase}</h2>
          {step.state === 'paused' ? (
            pending === 'resume' ? (
              <p role="status" className="text-sm text-fg-muted">
                Resuming this step…
              </p>
            ) : (
              <form
                className="space-y-2"
                onSubmit={(event) => {
                  event.preventDefault()
                  const text = guidance.trim()
                  if (text !== '') {
                    void intervene({ action: 'resume', stepId: step.id, guidance: text })
                  }
                }}
              >
                <p role="status" className="text-sm text-fg-muted">
                  Paused. The agent has stopped and the worktree is preserved.
                </p>
                <label className="block text-sm">
                  Guidance for this step
                  <textarea
                    className={input}
                    rows={3}
                    maxLength={8000}
                    required
                    value={guidance}
                    onChange={(event) => setGuidance(event.target.value)}
                  />
                </label>
                <button className={secondary} type="submit" disabled={busy || !guidance.trim()}>
                  Resume step
                </button>
              </form>
            )
          ) : step.state === 'pausing' || pending === 'pause' ? (
            <p role="status" className="text-sm text-fg-muted">
              Stopping the agent before pausing…
            </p>
          ) : (
            <button
              className={secondary}
              type="button"
              disabled={busy}
              onClick={() => void intervene({ action: 'pause', stepId: step.id })}
            >
              Pause step
            </button>
          )}
        </>
      )}
      {error !== null && (
        <p role="alert" className="text-sm text-red-ink">
          {error}
        </p>
      )}
    </section>
  )
}
