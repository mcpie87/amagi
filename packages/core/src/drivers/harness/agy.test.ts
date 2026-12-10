import { describe, expect, test } from 'bun:test'
import { AgyHarness, AgyTranslator } from './agy.ts'

const conversation = 'c3b66b04-872b-4fbe-a3a4-058a026ef20a'

test('streams incremental text and tool output, then counts only terminal usage', () => {
  const stream = new AgyTranslator()
  const input = { CommandLine: 'echo hello_headless_demo' }
  const tool = { step_index: 4, step_type: 'tool', tool_name: 'run_command' }
  const usage = { input_tokens: 10418, output_tokens: 589, cache_read_tokens: 8113 }
  const result = {
    event: 'result',
    result: { status: 'SUCCESS', response: 'A result.', usage },
  }
  const events = [
    { event: 'init', conversation_id: conversation, init: { tools: ['run_command'] } },
    {
      event: 'step_update',
      step_update: { ...tool, state: 'ACTIVE', tool_info: { parameters: input } },
    },
    {
      event: 'step_update',
      step_update: {
        ...tool,
        state: 'DONE',
        tool_info: { parameters: input, output: 'hello_headless_demo\r\n' },
      },
    },
    {
      event: 'step_update',
      step_update: {
        step_index: 5,
        step_type: 'agent_response',
        state: 'ACTIVE',
        text_delta: 'A ',
      },
    },
    {
      event: 'step_update',
      step_update: {
        step_index: 5,
        step_type: 'agent_response',
        state: 'DONE',
        text_delta: 'result.',
        usage,
      },
    },
    result,
    result,
  ].flatMap((event) => stream.push(event))
  expect(events).toEqual([
    { kind: 'tool_use', name: 'run_command', input },
    { kind: 'tool_result', name: 'run_command', ok: true, output: 'hello_headless_demo\r\n' },
    { kind: 'text', text: 'A ' },
    { kind: 'text', text: 'result.' },
    { kind: 'usage', inputTokens: 10418, outputTokens: 589, cachedTokens: 8113 },
    { kind: 'result', ok: true, summary: 'A result.' },
  ])
  expect(stream.sessionId).toBe(conversation)
  expect(stream.usage).toEqual({
    inputTokens: 10418,
    outputTokens: 589,
    cachedTokens: 8113,
    costUsd: null,
  })
})

test('reports failed tools and does not infer success from a malformed result', () => {
  const stream = new AgyTranslator()
  expect(
    stream.push({
      event: 'step_update',
      step_update: {
        step_index: 2,
        state: 'DONE',
        step_type: 'tool',
        tool_info: { name: 'read_file', error: { type: 'permission', message: 'Denied' } },
      },
    }),
  ).toEqual([
    { kind: 'tool_use', name: 'read_file', input: null },
    { kind: 'tool_result', name: 'read_file', ok: false, output: 'Denied' },
  ])
  expect(
    stream.push({ event: 'result', result: { status: 'SUCCESS', usage: { input_tokens: -1 } } }),
  ).toEqual([])
  expect(stream.ok).toBe(false)
  expect(
    stream.push({ event: 'result', result: { status: 'ERROR', error: 'Permission denied' } }),
  ).toEqual([{ kind: 'result', ok: false, summary: 'Permission denied' }])
})

test('a cancelled stream retains its session but does not succeed', () => {
  const stream = new AgyTranslator()
  expect(
    stream.push({
      event: 'result',
      result: { conversation_id: conversation, status: 'CANCELED', error: 'Stopped' },
    }),
  ).toEqual([{ kind: 'result', ok: false, summary: 'Stopped' }])
  expect(stream.sessionId).toBe(conversation)
  expect(stream.ok).toBe(false)
  expect(stream.usage).toBeNull()
})

describe('AgyHarness', () => {
  test('builds stream-json print argv with model, effort, permissions, and resume', () => {
    const harness = new AgyHarness({ bin: 'agy-test' })
    const opts = {
      cwd: '/work/tree',
      prompt: 'do it',
      model: 'gemini-4-hydrogen',
      effort: 'high',
      permissions: 'read-only' as const,
    }
    expect(harness.argv(opts, null)).toEqual([
      'agy-test',
      '-p',
      '--output-format',
      'stream-json',
      '--model',
      'gemini-4-hydrogen',
      '--effort',
      'high',
      '--disable-slash-commands',
      '--mode',
      'plan',
    ])
    expect(harness.argv(opts, 'conv-1')).toEqual(
      expect.arrayContaining(['--resume', 'conv-1', '--mode', 'plan']),
    )
    expect(harness.argv({ ...opts, permissions: 'workspace-write' }, null)).toEqual(
      expect.arrayContaining(['--mode', 'accept-edits']),
    )
    expect(harness.argv({ ...opts, permissions: 'bypass' }, null)).toEqual(
      expect.arrayContaining(['--dangerously-skip-permissions']),
    )
  })

  test('exposes documented reasoning effort levels', async () => {
    const harness = new AgyHarness()
    expect(await harness.listEfforts()).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
  })
})
