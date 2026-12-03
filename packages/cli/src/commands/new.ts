import { stripVTControlCharacters } from 'node:util'
import {
  BeadsTracker,
  findRegistryEntryByPath,
  loadConfig,
  makeHarness,
  repoRoot,
} from '@amagi/core'
import { configuredIssueFilingTarget, WorkflowValues } from '@amagi/server/workflow-automation'
import { isCancel, select, text } from '@clack/prompts'
import { defineCommand } from 'citty'
import { draftTask } from '../draft.ts'
import { bold, dim } from '../format.ts'
import { interactive, picker } from '../picker.ts'
import { listModelsFor } from '../run-task.ts'
import { pickRunSelection } from '../select-run.ts'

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
