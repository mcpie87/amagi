import {
  isTerminal,
  loadConfig,
  relTime,
  repoRoot,
  reviewWaitingSeatForEvents,
  type TaskState,
} from '@amagi/core'
import { defineCommand } from 'citty'
import { bold, dim, green, red, table, yellow } from '../format.ts'
import { currentRepo } from '../repo.ts'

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
