import { describe, expect, test } from 'bun:test'
import { Config } from './config.ts'
import { classifyDifficulty, parseDifficulty } from './difficulty.ts'
import type { TrackerTask } from './drivers/types.ts'
import type { makeHarness } from './factory.ts'

const config = (over: Record<string, unknown> = {}) =>
  Config.parse({
    harness: { implement: { kind: 'claude', model: 'claude-haiku-4-5' } },
    difficulty: { enabled: true },
    ...over,
  })

const _task = (difficulty: string | null | undefined): TrackerTask => ({
  id: 'bd-1',
  title: 'T',
  description: '',
  status: 'open',
  priority: null,
  type: null,
  url: null,
  ...(difficulty === undefined || difficulty === null ? {} : { difficulty }),
})

describe('parseDifficulty', () => {
  const levels = ['low', 'medium', 'high']
  test('reads the level out of the reply', () => {
    expect(parseDifficulty('high', levels)).toBe('high')
    expect(parseDifficulty('  Medium  ', levels)).toBe('medium')
  })
  test('resolves overlapping levels to the longest one named', () => {
    const overlapping = ['complex', 'very complex', 'simple']
    expect(parseDifficulty('Very Complex', overlapping)).toBe('very complex')
    expect(parseDifficulty('this one is very complex.', overlapping)).toBe('very complex')
    expect(parseDifficulty('complex', overlapping)).toBe('complex')
  })
  test('returns null for an unrecognised reply', () => {
    expect(parseDifficulty('maybe', levels)).toBeNull()
    expect(parseDifficulty('', levels)).toBeNull()
  })
})

describe('classifyDifficulty', () => {
  const fakeHarness = (summary: string, ok = true) => {
    const mk = () =>
      ({
        kind: 'fake',
        start() {
          return {
            pid: -1,
            async *events() {},
            done: Promise.resolve({
              exitCode: ok ? 0 : 1,
              ok,
              sessionId: null,
              summary,
              usage: null,
              stderr: '',
            }),
            kill: async () => {},
            model: null,
            effort: null,
          }
        },
        resume() {
          throw new Error('no resume in difficulty tests')
        },
        async listModels() {
          return []
        },
        async listEfforts() {
          return []
        },
      }) satisfies ReturnType<typeof makeHarness>
    return mk
  }

  test('classifies from the agent summary', async () => {
    const cfg = config()
    const level = await classifyDifficulty(
      'Ship the board',
      'Make it writable',
      cfg,
      fakeHarness('high') as typeof makeHarness,
    )
    expect(level).toBe('high')
  })

  test('a failed harness run yields null instead of throwing', async () => {
    const cfg = config()
    const level = await classifyDifficulty(
      'Ship the board',
      'Make it writable',
      cfg,
      fakeHarness('medium', false) as typeof makeHarness,
    )
    expect(level).toBeNull()
  })

  test('an unrecognised reply yields null', async () => {
    const cfg = config()
    const level = await classifyDifficulty(
      'Ship the board',
      'Make it writable',
      cfg,
      fakeHarness('maybe') as typeof makeHarness,
    )
    expect(level).toBeNull()
  })
})
