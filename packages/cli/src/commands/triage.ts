import { loadConfig, makeHarness, makeTracker, repoRoot, Triage } from '@amagi/core'
import { defineCommand } from 'citty'
import { bold, dim, printBlock, red, yellow } from '../format.ts'
import { interactive, picker } from '../picker.ts'
import { currentRepo } from '../repo.ts'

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
