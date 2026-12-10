import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  FALLBACK_MODELS,
  HARDCODED_EFFORTS,
  HARDCODED_MODELS,
  listModelsCached,
  parseClaudeModelHint,
  parseCodexModelsJson,
  parseModelLines,
  parseModelsDevCatalog,
  refreshLocalCliModels,
  refreshModelsDev,
  resolveModelCatalog,
} from './models.ts'

describe('HARDCODED_MODELS', () => {
  test('claude and codex each expose a curated list', () => {
    expect(HARDCODED_MODELS.claude.length).toBeGreaterThan(0)
    expect(HARDCODED_MODELS.codex.length).toBeGreaterThan(0)
    expect(HARDCODED_MODELS.opencode).toBeUndefined()
  })

  test('claude lists its exact model IDs, not bare aliases', () => {
    expect(HARDCODED_MODELS.claude).toEqual([
      'claude-fable-5-1',
      'claude-opus-5',
      'claude-sonnet-5',
      'claude-haiku-4-5',
    ])
  })

  test('codex lists the current gpt family', () => {
    expect(HARDCODED_MODELS.codex).toEqual([
      'gpt-6-astra',
      'gpt-5.6-sol',
      'gpt-5.6-terra',
      'gpt-5.6-luna',
    ])
  })
})

describe('HARDCODED_EFFORTS', () => {
  test('claude uses its effort levels, codex its model_reasoning_effort values', () => {
    expect(HARDCODED_EFFORTS.claude).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(HARDCODED_EFFORTS.codex).toEqual(['minimal', 'low', 'medium', 'high', 'xhigh'])
    expect(HARDCODED_EFFORTS.agy).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(HARDCODED_EFFORTS.opencode).toBeUndefined()
  })
})

describe('parseModelLines', () => {
  test('parses opencode provider/model lines', () => {
    const out = parseModelLines(
      'opencode/big-pickle\nopencode/ling-3.0-flash-fin-free\nlocal/deepseek-ai/DeepSeek-V4-Flash-0731\n',
    )
    expect(out).toEqual([
      'opencode/big-pickle',
      'opencode/ling-3.0-flash-fin-free',
      'local/deepseek-ai/DeepSeek-V4-Flash-0731',
    ])
  })

  test('ignores table headers, separators and blank lines', () => {
    const out = parseModelLines('MODEL  PROVIDER\n------  --------\nopus  Anthropic\n\n')
    expect(out).toEqual(['opus'])
  })

  test('de-duplicates repeated model names', () => {
    expect(parseModelLines('gpt-5\ngpt-5\n')).toEqual(['gpt-5'])
  })
})

describe('parseClaudeModelHint', () => {
  test('parses the alias list out of the /model reply', () => {
    const out = parseClaudeModelHint(
      'Current model: `Sonnet 5` (effort: high)\n' +
        'Usage: /model <name>. Available: sonnet, opus, haiku, fable, best, ' +
        'sonnet[1m], opus[1m], fable[1m], opusplan, default, or a full model ID.',
    )
    expect(out).toEqual([
      'sonnet',
      'opus',
      'haiku',
      'fable',
      'best',
      'sonnet[1m]',
      'opus[1m]',
      'fable[1m]',
      'opusplan',
      'default',
    ])
  })

  test('returns an empty list when the reply has no Available: section', () => {
    expect(parseClaudeModelHint('some unrelated error output')).toEqual([])
  })
})

describe('listModelsCached', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'amagi-models-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  const cachePath = (kind: string) => join(dir, `${kind}.json`)
  const writeCache = (kind: string, cachedAt: number, models: string[]) =>
    writeFileSync(cachePath(kind), JSON.stringify({ cachedAt, models }))

  test('a fresh cache short-circuits the listing', async () => {
    writeCache('opencode', Date.now(), ['opencode/big-pickle'])
    let called = false
    const models = await listModelsCached(
      'opencode',
      () => {
        called = true
        return Promise.resolve(['should', 'not', 'run'])
      },
      dir,
    )
    expect(models).toEqual(['opencode/big-pickle'])
    expect(called).toBe(false)
  })

  test('a failed listing falls back to stale cached models', async () => {
    writeCache('opencode', Date.now() - 48 * 60 * 60 * 1000, ['opencode/big-pickle'])
    const models = await listModelsCached(
      'opencode',
      () => Promise.reject(new Error('offline')),
      dir,
    )
    expect(models).toEqual(['opencode/big-pickle'])
  })

  test('a successful listing is written to the cache', async () => {
    const models = await listModelsCached('opencode', () => Promise.resolve(['a', 'b']), dir)
    expect(models).toEqual(['a', 'b'])
    expect(JSON.parse(readFileSync(cachePath('opencode'), 'utf8'))).toMatchObject({
      models: ['a', 'b'],
    })
  })

  test('an empty listing is not cached, so it retries next time', async () => {
    expect(await listModelsCached('opencode', () => Promise.resolve([]), dir)).toEqual([])
    expect(existsSync(cachePath('opencode'))).toBe(false)
  })

  test('curated kinds skip the disk cache and return the configured models', async () => {
    writeCache('claude', Date.now(), ['stale-generic'])
    writeCache('codex', Date.now(), ['stale-generic'])
    const called: string[] = []
    const claude = await listModelsCached(
      'claude',
      () => {
        called.push('claude')
        return Promise.resolve(['live-claude'])
      },
      dir,
    )
    const codex = await listModelsCached(
      'codex',
      () => {
        called.push('codex')
        return Promise.resolve(['live-codex'])
      },
      dir,
    )
    expect(claude).toEqual([
      'claude-fable-5-1',
      'claude-opus-5',
      'claude-sonnet-5',
      'claude-haiku-4-5',
    ])
    expect(codex).toEqual(['gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'])
    expect(called).toEqual([])
  })
})

describe('parseCodexModelsJson and parseModelsDevCatalog', () => {
  test('extracts active visible Codex CLI models ordered by priority and drops superseded ones', () => {
    expect(
      parseCodexModelsJson({
        models: [
          { slug: 'gpt-6-astra', visibility: 'list', priority: 5, upgrade: null },
          { slug: 'hidden-internal', visibility: 'hide', priority: 0, upgrade: null },
          { slug: 'gpt-5.5', visibility: 'list', priority: 13, upgrade: { model: 'gpt-6-sol' } },
          { slug: 'gpt-6.2-sol', visibility: 'list', priority: 1, upgrade: null },
          { slug: 'gpt-6.2-astra', visibility: 'list', priority: 2, upgrade: null },
        ],
      }),
    ).toEqual(['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6-astra'])
  })

  test('filters deprecated, non-tool-calling, and legacy snapshot models and prefers official codex list', () => {
    const parsed = parseModelsDevCatalog(
      {
        anthropic: {
          models: {
            'claude-sonnet-5': {
              id: 'claude-sonnet-5',
              release_date: '2026-06-29',
              tool_call: true,
              reasoning: true,
            },
            'claude-sonnet-5-5': {
              id: 'claude-sonnet-5-5',
              release_date: '2026-09-28',
              tool_call: true,
              reasoning: true,
            },
            'claude-opus-4-5': {
              id: 'claude-opus-4-5',
              release_date: '2025-11-24',
              status: 'deprecated',
              tool_call: true,
              reasoning: true,
            },
            'claude-haiku-4-5-20251001': {
              id: 'claude-haiku-4-5-20251001',
              release_date: '2025-10-15',
              tool_call: true,
              reasoning: true,
            },
          },
        },
        openai: {
          models: {
            'gpt-4o-2024-08-06': { id: 'gpt-4o-2024-08-06', tool_call: true, reasoning: false },
            'gpt-6.2-sol-healthcare': {
              id: 'gpt-6.2-sol-healthcare',
              tool_call: true,
              reasoning: true,
            },
            'gpt-6.2-sol': {
              id: 'gpt-6.2-sol',
              release_date: '2026-11-17',
              tool_call: true,
              reasoning: true,
            },
            'text-embedding-3-large': {
              id: 'text-embedding-3-large',
              tool_call: false,
              reasoning: false,
            },
          },
        },
        openrouter: {
          models: {
            'qwen/qwen3-coder': {
              id: 'qwen/qwen3-coder',
              release_date: '2026-10-01',
              tool_call: true,
            },
            'legacy/no-tools': { id: 'legacy/no-tools', tool_call: false },
          },
        },
      },
      {
        models: [
          { slug: 'gpt-6.2-sol', visibility: 'list', priority: 1 },
          { slug: 'gpt-6.2-astra', visibility: 'list', priority: 2 },
        ],
      },
    )
    expect(parsed.claude).toEqual(['claude-sonnet-5-5', 'claude-sonnet-5'])
    expect(parsed.codex).toEqual(['gpt-6.2-sol', 'gpt-6.2-astra'])
    expect(parsed.opencode).toContain('openrouter/qwen/qwen3-coder')
    expect(parsed.opencode).not.toContain('openrouter/legacy/no-tools')
    expect(parsed.omp).toEqual(parsed.opencode)
    expect(parsed.agy).toBeUndefined()
  })
})

describe('refreshModelsDev and resolveModelCatalog', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'amagi-catalog-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  test('caches models.dev responses and falls back to stale cache on error', async () => {
    let calls = 0
    const fakeFetch = (async (url: string) => {
      calls++
      if (String(url).includes('openai/codex')) {
        return new Response(
          JSON.stringify({ models: [{ slug: 'gpt-6.2-sol', visibility: 'list', priority: 1 }] }),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify({
          anthropic: { models: { 'claude-new': { id: 'claude-new' } } },
          openrouter: { models: { 'deepseek/r1': { id: 'deepseek/r1' } } },
        }),
        { status: 200 },
      )
    }) as unknown as typeof fetch

    const first = await refreshModelsDev({ cacheDir: dir, fetch: fakeFetch })
    expect(first.codex).toEqual(['gpt-6.2-sol'])
    expect(first.opencode).toContain('openrouter/deepseek/r1')
    expect(calls).toBe(2)

    // Fresh cache skips network unless forced.
    await refreshModelsDev({ cacheDir: dir, fetch: fakeFetch })
    expect(calls).toBe(2)

    // Failed forced refresh falls back to cached data.
    const failingFetch = (() => Promise.reject(new Error('offline'))) as unknown as typeof fetch
    const fallback = await refreshModelsDev({ cacheDir: dir, fetch: failingFetch, force: true })
    expect(fallback.codex).toEqual(['gpt-6.2-sol'])
    expect(fallback.opencode).toContain('openrouter/deepseek/r1')
  })

  test('applies 3-tier precedence: node > local cli cache > models.dev > builtin', () => {
    writeFileSync(
      join(dir, 'agy.json'),
      JSON.stringify({ cachedAt: Date.now(), models: ['agy-local-1'] }),
    )
    const result = resolveModelCatalog({
      cacheDir: dir,
      nodeModels: {
        omp: { models: ['custom/my-omp-model'], nodeIds: ['node-a'] },
      },
      modelsDev: {
        claude: ['claude-from-dev'],
        omp: ['should-be-shadowed'],
        opencode: ['openrouter/model-a'],
      },
    })
    expect(result.models.omp).toEqual(['custom/my-omp-model'])
    expect(result.sources.omp).toEqual({ source: 'node', nodeIds: ['node-a'] })
    expect(result.models.agy).toEqual(['agy-local-1'])
    expect(result.sources.agy).toMatchObject({ source: 'cli' })
    expect(result.models.claude).toEqual(['claude-from-dev'])
    expect(result.sources.claude).toEqual({ source: 'models.dev' })
    expect(result.models.opencode).toEqual(['openrouter/model-a'])
    expect(result.sources.opencode).toEqual({ source: 'models.dev' })
    expect(result.models.codex).toEqual([...HARDCODED_MODELS.codex])
    expect(result.sources.codex).toEqual({ source: 'builtin' })
  })

  test('a failed CLI refresh keeps the stale snapshot and says why', async () => {
    writeFileSync(join(dir, 'opencode.json'), JSON.stringify({ cachedAt: 1, models: ['stale/m'] }))
    expect(await refreshLocalCliModels('opencode', async () => [], dir)).toEqual(['stale/m'])
    expect(
      await refreshLocalCliModels(
        'opencode',
        async () => Promise.reject(new Error('no sandbox')),
        dir,
      ),
    ).toEqual(['stale/m'])
    const result = resolveModelCatalog({ cacheDir: dir })
    expect(result.models.opencode).toEqual(['stale/m'])
    expect(result.sources.opencode).toEqual({
      source: 'cli',
      cachedAt: 1,
      error: 'no sandbox',
    })
  })

  test('falls back to FALLBACK_MODELS for agy when no node or CLI cache exists', () => {
    const result = resolveModelCatalog({ cacheDir: dir })
    expect(result.models.agy).toEqual([...(FALLBACK_MODELS.agy ?? [])])
    expect(result.sources.agy).toEqual({ source: 'builtin' })
  })
})
