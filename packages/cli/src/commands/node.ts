import {
  closeSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  openSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { loadGlobalConfig, Workspaces } from '@amagi/core'
import { loadNodeConfig } from '@amagi/core/node-config'
import { makeNodeExecutor } from '@amagi/core/node-executor'
import { NodeRegistry } from '@amagi/core/node-registry'
import { runNodeService } from '@amagi/core/node-service'
import { defineCommand } from 'citty'

const idArg = { type: 'positional', description: 'Node ID', required: true } as const

const registerCommand = defineCommand({
  meta: { name: 'register', description: 'Enroll a node and write its credential to a new file' },
  args: {
    id: idArg,
    repo: { type: 'string', description: 'Registered repository key', required: true },
    worker: { type: 'string', description: 'Global worker ID', required: true },
    'token-file': { type: 'string', description: 'New file for the node token', required: true },
  },
  run({ args }) {
    const { id, repo, worker, 'token-file': tokenFile } = args
    if (!new Workspaces().list().some((entry) => entry.key === repo)) {
      throw new Error(`Unknown repository: ${repo}`)
    }
    const config = loadGlobalConfig()
    if (!config.profiles.some((entry) => entry.profile_name === worker)) {
      throw new Error(`Unknown profile: ${worker}`)
    }

    const registry = new NodeRegistry()
    let created: { dev: bigint; ino: bigint } | undefined
    try {
      registry.register({ id, repos: [repo], workers: [worker] }, (token) => {
        const fd = openSync(tokenFile, 'wx', 0o600)
        try {
          created = fstatSync(fd, { bigint: true })
          fchmodSync(fd, 0o600)
          writeFileSync(fd, token)
        } finally {
          closeSync(fd)
        }
      })
    } catch (error) {
      if (created !== undefined) {
        const current = lstatSync(tokenFile, { bigint: true, throwIfNoEntry: false })
        if (current?.dev === created.dev && current.ino === created.ino) unlinkSync(tokenFile)
      }
      throw error
    } finally {
      registry.close()
    }
    console.log(`Registered node ${id}`)
  },
})

const revokeCommand = defineCommand({
  meta: { name: 'revoke', description: 'Revoke a node credential' },
  args: { id: idArg },
  run({ args }) {
    const registry = new NodeRegistry()
    try {
      if (!registry.revoke(args.id))
        throw new Error(`Node is unknown or already revoked: ${args.id}`)
    } finally {
      registry.close()
    }
    console.log(`Revoked node ${args.id}`)
  },
})

const startCommand = defineCommand({
  meta: { name: 'start', description: 'Run the Linux node service in the foreground' },
  args: {
    config: { type: 'string', description: 'Node-local YAML configuration', required: true },
  },
  async run({ args }) {
    const config = loadNodeConfig(args.config)
    console.log(`Starting node ${config.id} -> ${config.controller}`)
    const shutdown = new AbortController()
    const stop = () => shutdown.abort()
    process.on('SIGINT', stop)
    process.on('SIGTERM', stop)
    try {
      await runNodeService(config, makeNodeExecutor(config), shutdown.signal, (message) =>
        console.log(message),
      )
    } finally {
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
    }
  },
})

export const nodeCommand = defineCommand({
  meta: { name: 'node', description: 'Manage remote nodes' },
  subCommands: { register: registerCommand, revoke: revokeCommand, start: startCommand },
})
