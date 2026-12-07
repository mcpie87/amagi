import { expect, test } from 'bun:test'
import { WorkflowSandbox } from './workflow-sandbox.ts'

test('removes the container when the workflow is cancelled during a command', async () => {
  const abort = new AbortController()
  const cancelled = new Error('Workflow cancelled')
  const success = { exitCode: 0, stdout: '', stderr: '' }
  let container: string | undefined

  const run = async () => {
    await using sandbox = new WorkflowSandbox(async (args, options) => {
      switch (args[1]) {
        case 'run':
          container = args[args.indexOf('--name') + 1]
          return success
        case 'exec':
          abort.abort(cancelled)
          options?.signal?.throwIfAborted()
          throw new Error('Container command was not cancelled')
        case 'rm':
          if (options?.signal?.aborted || args.at(-1) !== container) {
            return { ...success, exitCode: 1 }
          }
          container = undefined
          return success
        default:
          throw new Error(`Unexpected command: ${args[0]} ${args[1]}`)
      }
    })
    await sandbox.run('local-test-image', 'sleep infinity', { signal: abort.signal })
  }

  await expect(run()).rejects.toThrow(cancelled.message)
  expect(container).toBeUndefined()
})
