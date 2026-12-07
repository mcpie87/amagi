import { expect, test } from 'bun:test'
import { lstatSync, mkdtempSync, rmSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { nativeNodeAuth } from './node-harness.ts'
import { nodeToolName, startNodeToolBridge } from './node-tool-bridge.ts'

test('native auth status requires a ChatGPT or Claude subscription login', () => {
  expect(
    nativeNodeAuth('codex', { exitCode: 0, stdout: '', stderr: 'Logged in using ChatGPT\n' }),
  ).toBe(true)
  for (const stderr of [
    'Logged in using an API key',
    'Logged in using access token',
    'Not logged in',
  ]) {
    expect(nativeNodeAuth('codex', { exitCode: 0, stdout: '', stderr })).toBe(false)
  }
  expect(
    nativeNodeAuth('codex', { exitCode: 1, stdout: 'Logged in using ChatGPT', stderr: '' }),
  ).toBe(false)

  const subscription = { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty' }
  for (const [status, accepted] of [
    [subscription, true],
    [{ ...subscription, subscriptionType: 'max' }, true],
    [{ ...subscription, subscriptionType: 'team' }, true],
    [{ ...subscription, loggedIn: false }, false],
    [{ ...subscription, subscriptionType: null }, false],
    [{ ...subscription, subscriptionType: 'console' }, false],
    [{ ...subscription, authMethod: 'api_key' }, false],
    [{ ...subscription, authMethod: 'oauth_token' }, false],
    [{ ...subscription, apiProvider: 'bedrock' }, false],
  ] as const) {
    expect(
      nativeNodeAuth('claude', { exitCode: 0, stdout: JSON.stringify(status), stderr: '' }),
    ).toBe(accepted)
  }
  expect(nativeNodeAuth('claude', { exitCode: 0, stdout: 'not JSON', stderr: '' })).toBe(false)
})

for (const readOnly of [true, false]) {
  test(`private MCP socket dispatches only sandbox commands with readOnly=${readOnly}`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'amagi-mcp-'))
    const path = join(dir, 'tool.sock')
    const abort = new AbortController()
    const calls: { command: string; readOnly: boolean | undefined }[] = []
    const entered = Promise.withResolvers<void>()
    const cancelled = Promise.withResolvers<void>()
    const stop = await startNodeToolBridge(
      path,
      {
        async run(command, opts) {
          calls.push({ command, readOnly: opts?.readOnly })
          if (command === 'wait') {
            const signal = opts?.signal
            if (!signal) throw new Error('Missing bridge cancellation signal')
            entered.resolve()
            if (signal.aborted) {
              cancelled.resolve()
            } else {
              signal.addEventListener('abort', () => cancelled.resolve(), { once: true })
            }
            await cancelled.promise
          }
          return { exitCode: 0, stdout: 'sandbox result', stderr: '' }
        },
      },
      readOnly,
      abort.signal,
    )
    const socket = createConnection(path)
    const lines = createInterface({ input: socket })[Symbol.asyncIterator]()
    const send = (method: string, params: object = {}) => {
      socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })}\n`)
    }
    const response = async () => {
      const line = await lines.next()
      if (line.done) throw new Error('MCP socket closed before its reply')
      return JSON.parse(line.value)
    }
    try {
      expect(lstatSync(path).mode & 0o777).toBe(0o600)
      send('tools/call', { name: nodeToolName, arguments: { command: 'pwd' } })
      expect((await response()).error.code).toBe(-32002)
      send('initialize', { protocolVersion: '2025-03-26' })
      expect((await response()).result.protocolVersion).toBe('2025-03-26')
      send('tools/list')
      expect((await response()).result.tools.map((tool: { name: string }) => tool.name)).toEqual([
        nodeToolName,
      ])
      send('exec', { command: 'pwd', cwd: '/' })
      expect((await response()).error.code).toBe(-32601)
      send('tools/call', {
        name: nodeToolName,
        arguments: { command: 'pwd', readOnly: !readOnly, cwd: '/' },
      })
      expect((await response()).error.code).toBe(-32602)
      expect(calls).toEqual([])

      send('tools/call', { name: nodeToolName, arguments: { command: 'pwd' } })
      expect(JSON.parse((await response()).result.content[0].text)).toEqual({
        exitCode: 0,
        stdout: 'sandbox result',
        stderr: '',
      })
      expect(calls).toEqual([{ command: 'pwd', readOnly }])

      send('tools/call', { name: nodeToolName, arguments: { command: 'wait' } })
      await entered.promise
      abort.abort()
      await stop()
      await cancelled.promise
    } finally {
      socket.destroy()
      await stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })
}
