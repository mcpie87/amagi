import { describe, expect, test } from 'bun:test'
import { detectDoom, toolSignature } from './doom.ts'
import type { StoredEvent } from './events.ts'

const now = 1_700_000_000_000
const OPTS = { toolWindowMs: 600_000, toolRepeat: 3 }

const stream = (
  events: Array<{ kind: 'tool_use'; name: string; input: unknown } | { kind: 'text' }>,
  ts = now,
): StoredEvent[] =>
  events.map((e, i) => ({
    seq: i + 1,
    ts,
    taskId: 'bd-1',
    type: 'agent.stream',
    role: 'implement',
    event: e.kind === 'tool_use' ? e : { kind: 'text', text: 'hi' },
  })) as StoredEvent[]

describe('toolSignature', () => {
  test('keys on the primary operand, collapsing whitespace', () => {
    expect(toolSignature('Bash', { command: 'bun test\n' })).toBe('Bash:bun test')
    expect(toolSignature('Bash', { command: 'bun  test' })).toBe('Bash:bun test')
  })

  test('file tools key on the file, not the content', () => {
    expect(toolSignature('Edit', { file_path: 'src/a.ts', old_string: 'x', new_string: 'y' })).toBe(
      'Edit:src/a.ts',
    )
    expect(toolSignature('Read', { file_path: 'src/a.ts' })).toBe('Read:src/a.ts')
  })

  test('rejects calls with no comparable operand', () => {
    expect(toolSignature('Task', { description: 'think' })).toBeNull()
    expect(toolSignature('Bash', {})).toBeNull()
  })
})

describe('detectDoom', () => {
  test('repeated identical tool calls within the window trip the guard', () => {
    const events = stream([
      { kind: 'tool_use', name: 'Bash', input: { command: 'bun test' } },
      { kind: 'tool_use', name: 'Bash', input: { command: 'bun test' } },
      { kind: 'tool_use', name: 'Bash', input: { command: 'bun test' } },
    ])
    expect(detectDoom(events, now, OPTS)).toEqual({
      kind: 'tool_repeat',
      detail: 'Bash:bun test x3',
    })
  })

  test('different commands do not trip the guard', () => {
    const events = stream([
      { kind: 'tool_use', name: 'Bash', input: { command: 'bun test' } },
      { kind: 'tool_use', name: 'Bash', input: { command: 'just lint' } },
      { kind: 'tool_use', name: 'Bash', input: { command: 'bun test' } },
    ])
    expect(detectDoom(events, now, OPTS)).toBeNull()
  })

  test('tool calls outside the sliding window do not count', () => {
    const events = [
      ...stream(
        [{ kind: 'tool_use', name: 'Bash', input: { command: 'bun test' } }],
        now - 700_000,
      ),
      ...stream(
        [
          { kind: 'tool_use', name: 'Bash', input: { command: 'bun test' } },
          { kind: 'tool_use', name: 'Bash', input: { command: 'bun test' } },
        ],
        now,
      ),
    ]
    expect(detectDoom(events, now, OPTS)).toBeNull()
  })

  test('chat-stream tool calls are ignored', () => {
    const events = stream([
      { kind: 'tool_use', name: 'Bash', input: { command: 'bun test' } },
      { kind: 'tool_use', name: 'Bash', input: { command: 'bun test' } },
      { kind: 'tool_use', name: 'Bash', input: { command: 'bun test' } },
    ]).map((e) => ({ ...e, role: 'chat' }) as StoredEvent)
    expect(detectDoom(events, now, OPTS)).toBeNull()
  })

  test('returns null for an empty or quiet stream', () => {
    expect(detectDoom([], now, OPTS)).toBeNull()
    expect(detectDoom(stream([{ kind: 'text' }]), now, OPTS)).toBeNull()
  })
})
