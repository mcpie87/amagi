import { chmodSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import type { NodeSandbox } from './node-sandbox.ts'
import { type NodeInteraction, nodeInteraction } from './node-workspace-wire.ts'

export const nodeToolName = 'run'
export const nodeAskTool = 'ask'
export const nodeGitTool = 'git_request'
export const nodeToolServer = 'workspace'
const nodeToolPath = '/amagi-input/mcp'
export const nodeToolCommand = [
  '/usr/bin/socat',
  '-t1',
  'STDIO',
  `UNIX-CONNECT:${nodeToolPath}`,
] as const

const protocols = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const maxRequest = 128 * 1024
const maxCommand = 32 * 1024
const maxOutput = 24 * 1024

export type RequestNodeInteraction = (
  request: NodeInteraction,
  signal: AbortSignal,
) => Promise<string>

const interactionTools = [
  {
    name: nodeAskTool,
    description: 'Ask the operator a blocking question during implementation.',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string' },
        options: { type: 'array', items: { type: 'string' } },
      },
      required: ['question'],
      additionalProperties: false,
    },
  },
  {
    name: nodeGitTool,
    description: 'Request the pinned merge base or an authorized local checkpoint; never push.',
    inputSchema: {
      type: 'object',
      properties: { verb: { enum: ['merge-base', 'commit'] }, message: { type: 'string' } },
      required: ['verb'],
      additionalProperties: false,
    },
  },
]

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function bounded(text: string): string {
  return text.length > maxOutput ? `${text.slice(0, maxOutput)}\n[output truncated]` : text
}

export async function startNodeToolBridge(
  path: string,
  sandbox: Pick<NodeSandbox, 'run'> | null,
  readOnly: boolean,
  signal: AbortSignal,
  interact?: RequestNodeInteraction,
): Promise<() => Promise<void>> {
  const clients = new Set<Socket>()
  const active = new Set<Promise<void>>()
  const stopping = new AbortController()
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    if (signal.aborted || stopping.signal.aborted || clients.size !== 0) {
      socket.destroy()
      return
    }
    clients.add(socket)
    const closed = new AbortController()
    socket.once('close', () => {
      clients.delete(socket)
      closed.abort()
    })
    const connectionSignal = AbortSignal.any([signal, stopping.signal, closed.signal])
    const task = serve(socket, sandbox, readOnly, connectionSignal, interact).then(
      () => {
        socket.end()
      },
      () => {
        socket.destroy()
      },
    )
    active.add(task)
    void task.then(() => active.delete(task))
  })
  const listening = Promise.withResolvers<void>()
  server.once('error', listening.reject)
  server.listen(path, listening.resolve)
  await listening.promise
  server.removeListener('error', listening.reject)
  let stopped: Promise<void> | undefined
  const stop = (): Promise<void> => {
    if (stopped) return stopped
    signal.removeEventListener('abort', onAbort)
    stopping.abort()
    for (const socket of clients) socket.destroy()
    stopped = (async () => {
      const closing = Promise.withResolvers<void>()
      server.close((error) => (error ? closing.reject(error) : closing.resolve()))
      await closing.promise
      await Promise.all(active)
    })()
    return stopped
  }
  const onAbort = () => {
    void stop().catch(() => {})
  }
  try {
    chmodSync(path, 0o600)
    signal.throwIfAborted()
    signal.addEventListener('abort', onAbort, { once: true })
    return stop
  } catch (error) {
    await stop()
    throw error
  }
}

async function serve(
  socket: Socket,
  sandbox: Pick<NodeSandbox, 'run'> | null,
  readOnly: boolean,
  signal: AbortSignal,
  interact: RequestNodeInteraction | undefined,
): Promise<void> {
  let version: string | undefined
  let pending: Buffer = Buffer.alloc(0)
  const reply = (id: string | number | null, message: object) => {
    if (!signal.aborted) socket.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...message })}\n`)
  }
  for await (const chunk of socket as AsyncIterable<Buffer>) {
    pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk])
    for (let newline = pending.indexOf(0x0a); newline !== -1; newline = pending.indexOf(0x0a)) {
      if (newline > maxRequest) {
        socket.destroy()
        return
      }
      const line = pending.subarray(0, newline).toString('utf8')
      pending = pending.subarray(newline + 1)
      let message: Record<string, unknown> | undefined
      try {
        message = asObject(JSON.parse(line))
      } catch {
        reply(null, { error: { code: -32700, message: 'Invalid JSON' } })
        continue
      }
      if (message?.jsonrpc !== '2.0' || typeof message.method !== 'string') {
        reply(null, { error: { code: -32600, message: 'Invalid request' } })
        continue
      }
      const { id, method } = message
      if (typeof id !== 'string' && typeof id !== 'number') continue
      const params = asObject(message.params)
      const result = (value: object) => reply(id, { result: value })
      const error = (code: number, message: string) => reply(id, { error: { code, message } })
      if (method === 'initialize' && version === undefined) {
        const requested = params?.protocolVersion
        version =
          typeof requested === 'string' && protocols.includes(requested) ? requested : protocols[0]
        result({
          protocolVersion: version,
          capabilities: { tools: {} },
          serverInfo: { name: 'amagi-workspace', version: '1' },
        })
      } else if (method === 'ping') {
        result({})
      } else if (!version) {
        error(-32002, 'Initialize the workspace tool first')
      } else if (method === 'tools/list') {
        result({
          tools:
            sandbox === null
              ? []
              : [
                  {
                    name: nodeToolName,
                    description: readOnly
                      ? 'Run a shell command in /workspace with a read-only checkout.'
                      : 'Run a shell command in the isolated task checkout at /workspace.',
                    inputSchema: {
                      type: 'object',
                      properties: { command: { type: 'string' } },
                      required: ['command'],
                      additionalProperties: false,
                    },
                  },
                  ...(interact === undefined ? [] : interactionTools),
                ],
        })
      } else if (method === 'tools/call') {
        const args = asObject(params?.arguments)
        if (params?.name === nodeAskTool || params?.name === nodeGitTool) {
          const parsed = nodeInteraction.safeParse({
            ...(params.name === nodeAskTool ? { options: [] } : {}),
            ...asObject(params.arguments),
            kind: params.name === nodeAskTool ? 'task.question' : 'task.git',
            requestId: crypto.randomUUID(),
          })
          if (!interact || !parsed.success) {
            error(-32602, 'Invalid workspace request')
            continue
          }
          try {
            const text = await interact(parsed.data, signal)
            result({ content: [{ type: 'text', text: bounded(text) }] })
          } catch {
            result({
              isError: true,
              content: [
                { type: 'text', text: 'The workspace request was refused or interrupted.' },
              ],
            })
          }
          continue
        }
        const command = args?.command
        if (
          sandbox === null ||
          params?.name !== nodeToolName ||
          !args ||
          Object.keys(args).length !== 1 ||
          typeof command !== 'string' ||
          !command.trim() ||
          command.includes('\0') ||
          Buffer.byteLength(command) > maxCommand
        ) {
          error(-32602, 'Expected one workspace shell command')
          continue
        }
        try {
          signal.throwIfAborted()
          const { exitCode, stdout, stderr } = await sandbox.run(command, { readOnly, signal })
          result({
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  exitCode,
                  stdout: bounded(stdout),
                  stderr: bounded(stderr),
                }),
              },
            ],
          })
        } catch {
          result({
            isError: true,
            content: [{ type: 'text', text: 'The workspace command did not complete.' }],
          })
        }
      } else {
        error(-32601, 'Unknown workspace tool method')
      }
    }
    if (pending.length > maxRequest) {
      socket.destroy()
      return
    }
  }
}
