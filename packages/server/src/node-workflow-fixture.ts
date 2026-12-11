import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadNodeConfig, readNodeToken } from '@amagi/core/node-config'
import { makeNodeExecutor } from '@amagi/core/node-executor'
import { runNodeService } from '@amagi/core/node-service'

const [file, mode] = process.argv.slice(2)
if (!file || !mode) throw new Error('fixture needs a node config and scenario')
if (process.env.GITLAB_TOKEN !== undefined) throw new Error('forge credential crossed to the node')
const config = loadNodeConfig(file)
let checkout = ''
const shutdown = new AbortController()
process.once('SIGTERM', () => shutdown.abort())

await runNodeService(
  config,
  makeNodeExecutor(config, {
    async ready() {},
    async reconcile() {},
    async sandbox(_config, lease, path) {
      checkout = path
      return {
        name: lease.workspaceId,
        label: lease.workspaceId,
        async run() {
          if (mode === 'issue') writeFileSync(join(path, 'topic.txt'), 'Topic change\n')
          return { exitCode: mode === 'checks' ? 1 : 0, stdout: 'Fixture check', stderr: '' }
        },
        async stop() {},
      }
    },
    async harnessStatus() {
      return { ready: true }
    },
    async fetchBundle(bundleConfig, leaseId, signal, snapshot) {
      const response = await fetch(
        new URL(`/api/node/v1/${bundleConfig.id}/bundle`, bundleConfig.controller),
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${readNodeToken(bundleConfig.tokenFile)}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(snapshot === undefined ? { leaseId } : { leaseId, snapshot }),
          signal,
        },
      )
      if (!response.ok) throw new Error(`fixture bundle request failed (${response.status})`)
      return new Uint8Array(await response.arrayBuffer())
    },
    removeHarnessState() {},
    async startAgent(_profile, _config, _sandbox, request, sessionId, signal, interact) {
      if ('cwd' in request || 'env' in request)
        throw new Error('controller execution state crossed to the node')
      let summary = request.phase === 'plan' ? 'Update the enclosed fixture.' : 'Fixture result.'
      if (request.phase === 'review') summary = '{"findings":[]}'
      const asking = mode === 'question' && request.phase === 'implement' && sessionId === null
      if (asking && interact === undefined) throw new Error('node agent has no tool bridge')
      if (mode === 'question' && request.phase === 'implement' && !asking) {
        if (!request.prompt.includes('Name it beta'))
          throw new Error('the session resumed without the answer')
      }
      if (request.phase === 'implement' && !asking) {
        if (!request.prompt.includes('The operator approved this scope'))
          throw new Error('implementation started before approval')
        if (mode !== 'empty') {
          writeFileSync(join(checkout, 'README.md'), 'Updated on the node\n')
          writeFileSync(join(checkout, 'binary.data'), Uint8Array.of(0, 0xff, 1, 0))
        }
        if (mode === 'unsafe') writeFileSync(join(checkout, '.gitattributes'), '*.md -text\n')
      }
      return {
        pid: process.pid,
        model: request.model ?? null,
        effort: null,
        async *events() {
          yield {
            kind: 'text',
            text: request.phase === 'implement' ? 'Fixture implementation progress' : summary,
          } as const
        },
        done: (asking && interact
          ? interact(
              {
                kind: 'task.question',
                requestId: crypto.randomUUID(),
                question: 'Name?',
                options: [],
              },
              signal,
            )
          : Promise.resolve(summary)
        ).then((text) => ({
          exitCode: 0,
          ok: true,
          sessionId: sessionId ?? `fixture-${request.phase}`,
          summary: text,
          usage: null,
          stderr: '',
        })),
        async kill() {},
      }
    },
  }),
  shutdown.signal,
)
