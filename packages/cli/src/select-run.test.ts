import { describe, expect, test } from 'bun:test'
import { Config } from '@amagi/core'
import { harnessChoices, type Picker, pickRunSelection } from './select-run.ts'

const config = (over: Record<string, unknown> = {}) => Config.parse({ harness: { ...over } })

const scripted = (selects: (string | null)[], inputs: (string | null)[] = []): Picker => {
  let s = 0
  let i = 0
  return {
    select: async (_title, options) => {
      const v = selects[s++]
      return options.find((o) => o.label === v)?.value ?? null
    },
    input: async () => inputs[i++] ?? null,
  }
}

describe('harnessChoices', () => {
  test('offers all known harness kinds', () => {
    const labels = harnessChoices(config()).map((o) => o.label)
    expect(labels).toEqual(['claude', 'codex', 'opencode', 'omp'])
  })

  test('fallback kind matching the implement harness keeps its bin', () => {
    const choices = harnessChoices(
      config({
        implement: { kind: 'opencode', bin: 'opencode-unconfined', permissions: 'bypass' },
      }),
    )
    const opencode = choices.find((o) => o.label === 'opencode')
    expect(opencode?.value).toMatchObject({
      kind: 'opencode',
      bin: 'opencode-unconfined',
      permissions: 'bypass',
    })
  })
})

describe('pickRunSelection', () => {
  const listModels = async () => ['opencode/big-pickle', 'opencode/ling-3.0-flash-fin-free']

  test('a --harness kind resolves without prompting', async () => {
    const { harness, interactive } = await pickRunSelection(
      config({ implement: { kind: 'opencode', permissions: 'bypass' } }),
      { harness: 'opencode', model: 'opencode/other' },
      null,
      listModels,
    )
    expect(interactive).toBe(false)
    expect(harness.kind).toBe('opencode')
    expect(harness.model).toBe('opencode/other')
    expect(harness.permissions).toBe('bypass')
  })

  test('a --harness bare kind builds a config without prompting', async () => {
    const { harness, interactive } = await pickRunSelection(
      config(),
      { harness: 'claude' },
      null,
      listModels,
    )
    expect(interactive).toBe(false)
    expect(harness).toMatchObject({ kind: 'claude' })
    expect(harness.permissions).toBe('workspace-write')
  })

  test('a --harness bare kind inherits the implement bin for its kind', async () => {
    const cfg = config({
      implement: { kind: 'opencode', bin: 'opencode-unconfined', permissions: 'bypass' },
    })
    const { harness } = await pickRunSelection(cfg, { harness: 'opencode' }, null, listModels)
    expect(harness).toMatchObject({
      kind: 'opencode',
      bin: 'opencode-unconfined',
      permissions: 'bypass',
    })
  })

  test('a --harness unknown kind is rejected', async () => {
    await expect(pickRunSelection(config(), { harness: 'nope' }, null, listModels)).rejects.toThrow(
      'unknown harness "nope"',
    )
  })

  test('no tty and no flags keeps the configured implement harness', async () => {
    const { harness, interactive } = await pickRunSelection(config(), {}, null, listModels)
    expect(interactive).toBe(false)
    expect(harness.kind).toBe('claude')
  })

  test('interactive: picks harness, then a model from the listed options', async () => {
    const picker = scripted(['opencode', 'opencode/big-pickle'])
    const { harness } = await pickRunSelection(config(), {}, picker, listModels)
    expect(harness.kind).toBe('opencode')
    expect(harness.model).toBe('opencode/big-pickle')
  })

  test('interactive: a custom model is read from the prompt', async () => {
    const picker = scripted(['opencode', '(custom model)'], ['local/some-model'])
    const { harness } = await pickRunSelection(config(), {}, picker, listModels)
    expect(harness.model).toBe('local/some-model')
  })

  test('interactive: the picked default stays when the model pick is cancelled', async () => {
    const picker = scripted(['opencode', null])
    const { harness } = await pickRunSelection(
      config({
        implement: { kind: 'opencode', model: 'local/deepseek-ai/DeepSeek-V4-Flash-0731' },
      }),
      {},
      picker,
      listModels,
    )
    expect(harness.model).toBe('local/deepseek-ai/DeepSeek-V4-Flash-0731')
  })

  test('interactive: cancelling the harness pick falls back to the configured default', async () => {
    const picker = scripted([null])
    const { harness } = await pickRunSelection(config(), {}, picker, listModels)
    expect(harness.kind).toBe('claude')
  })

  test('interactive: --model skips the model prompt after an interactive harness pick', async () => {
    const picker = scripted(['opencode'])
    const { harness } = await pickRunSelection(
      config(),
      { model: 'opencode/forced' },
      picker,
      listModels,
    )
    expect(harness.model).toBe('opencode/forced')
  })

  test('interactive: picks harness, model, then effort from the hardcoded levels', async () => {
    const picker = scripted(['claude', 'sonnet', 'high'])
    const claudeModels = async () => ['sonnet', 'opus', 'haiku']
    const { harness } = await pickRunSelection(config(), {}, picker, claudeModels)
    expect(harness.kind).toBe('claude')
    expect(harness.model).toBe('sonnet')
    expect(harness.effort).toBe('high')
  })

  test('interactive: cancelling the effort pick keeps the configured default', async () => {
    const withEffort = config({ implement: { kind: 'claude', effort: 'medium' } })
    const picker = scripted(['claude', 'sonnet', null])
    const claudeModels = async () => ['sonnet', 'opus', 'haiku']
    const { harness } = await pickRunSelection(withEffort, {}, picker, claudeModels)
    expect(harness.effort).toBe('medium')
  })

  test('interactive: opencode gets no effort prompt', async () => {
    const picker = scripted(['opencode', 'opencode/big-pickle'])
    const { harness } = await pickRunSelection(config(), {}, picker, listModels)
    expect(harness.kind).toBe('opencode')
    expect(harness.effort).toBeUndefined()
  })

  test('--effort is applied without prompting', async () => {
    const picker = scripted(['claude'])
    const { harness } = await pickRunSelection(config(), { effort: 'high' }, picker, listModels)
    expect(harness.kind).toBe('claude')
    expect(harness.effort).toBe('high')
  })

  test('--effort with no tty falls through to the config harness', async () => {
    const { harness } = await pickRunSelection(config(), { effort: 'xhigh' }, null, listModels)
    expect(harness.kind).toBe('claude')
    expect(harness.effort).toBe('xhigh')
  })
})
