#!/usr/bin/env bun
import { loadGlobalConfig, setHarnessProcessCap } from '@amagi/core'
import { defineCommand, runMain } from 'citty'
import {
  addCommand,
  answerCommand,
  askCommand,
  attachCommand,
  cleanCommand,
  configCommand,
  gitRequestCommand,
  mergeablePrsCommand,
  removeCommand,
  reposCommand,
  reviewCommand,
  runCommand,
  stopCommand,
  tuiCommand,
} from './commands-a.ts'
import {
  newCommand,
  nodeCommand,
  serveCommand,
  statusCommand,
  triageCommand,
} from './commands-b.ts'

const main = defineCommand({
  meta: {
    name: 'amagi',
    description: 'Orchestrates AI coding agents over an issue tracker',
  },
  subCommands: {
    run: runCommand,
    new: newCommand,
    status: statusCommand,
    triage: triageCommand,
    config: configCommand,
    clean: cleanCommand,
    ask: askCommand,
    answer: answerCommand,
    'git-request': gitRequestCommand,
    serve: serveCommand,
    tui: tuiCommand,
    stop: stopCommand,
    attach: attachCommand,
    repos: reposCommand,
    add: addCommand,
    remove: removeCommand,
    node: nodeCommand,
    review: reviewCommand,
    'mergeable-prs': mergeablePrsCommand,
  },
})

try {
  setHarnessProcessCap(loadGlobalConfig().harness.maxProcesses)
} catch {
  // An invalid global config fails the command that needs it, with a clearer error.
}

runMain(main)
