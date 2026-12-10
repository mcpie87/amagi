import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { errMsg } from './errors.ts'
import modelTable from './models.json' with { type: 'json' }
import { cacheHome } from './paths.ts'

/**
 * Curated model and effort options per harness kind, owned by amagi rather
 * than scraped from each CLI's own listing. A new model ships by editing
 * models.json for curated harnesses; opencode and omp list from their own CLIs.
 */
type HarnessModelTable = Partial<Record<string, readonly string[]>> & {
  claude: readonly string[]
  codex: readonly string[]
}

const parsed = modelTable as {
  models: HarnessModelTable
  fallbackModels?: Partial<Record<string, readonly string[]>>
  efforts: HarnessModelTable
}

export const HARDCODED_MODELS: HarnessModelTable = parsed.models

/** Fallback models for CLI-discoverable harnesses (e.g. agy) when no node or CLI cache exists. */
export const FALLBACK_MODELS: Partial<Record<string, readonly string[]>> =
  parsed.fallbackModels ?? {}

/**
 * Discrete reasoning-effort levels each harness accepts, keyed by kind. These
 * feed the interactive effort prompt in pickRunSelection; a harness with no
 * entry gets no prompt. Levels match what each CLI accepts: claude's effort
 * levels and codex's `model_reasoning_effort` values.
 */
export const HARDCODED_EFFORTS: HarnessModelTable = parsed.efforts

/** A model name as harnesses print it: provider-qualified or bare, no spaces. */
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._+\-/]*$/

/** Column headers that would otherwise parse as model names. */
const HEADERS = new Set([
  'model',
  'models',
  'id',
  'name',
  'provider',
  'vendor',
  'api',
  'type',
  'context',
  'input',
  'output',
  'pricing',
  'cost',
  'price',
  'max',
  'tokens',
  'status',
  'streaming',
])

/**
 * Turns `opencode models`-style `provider/model` lines (or claude/codex model
 * table columns) into a de-duplicated model list. The first token of each line
 * that looks like a model name wins, so a table's trailing description columns
 * are ignored.
 */
export function parseModelLines(output: string): string[] {
  const seen = new Set<string>()
  const models: string[] = []
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || /^-{2,}$/.test(line)) continue
    for (const token of line.split(/\s+/)) {
      if (!MODEL_RE.test(token)) continue
      if (HEADERS.has(token.toLowerCase())) break
      if (!seen.has(token)) {
        seen.add(token)
        models.push(token)
      }
      break
    }
  }
  return models
}

/**
 * claude has no `model list` subcommand; its `/model` slash command works
 * non-interactively under `-p` and replies with e.g. "Usage: /model <name>.
 * Available: sonnet, opus, ..., or a full model ID." This pulls the names
 * out of that reply. The trailing "or a full model ID" is prose, not a
 * choice, so any comma-split entry containing whitespace is dropped.
 */
export function parseClaudeModelHint(output: string): string[] {
  const match = output.match(/Available:\s*(.+)/)
  if (!match?.[1]) return []
  return match[1]
    .split(',')
    .map((s) => s.trim().replace(/\.$/, ''))
    .filter((s) => s !== '' && !/\s/.test(s))
}

const TTL_MS = 24 * 60 * 60 * 1000

/**
 * A per-kind CLI listing snapshot. `lastAttempt`/`lastError` describe the newest
 * failed refresh so a stale snapshot says why it is stale instead of silently
 * serving month-old models.
 */
type CacheEntry = { cachedAt: number; models: string[]; lastAttempt?: number; lastError?: string }

const modelsCacheDir = () => join(cacheHome(), 'amagi', 'models')

function readModelsCache(kind: string, cacheDir: string): CacheEntry | null {
  const file = join(cacheDir, `${kind}.json`)
  if (!existsSync(file)) return null
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as CacheEntry
  } catch {
    return null
  }
}

/** Picker snapshot: curated or cached models, even stale, without launching a harness. */
export function readCachedModels(kind: string, cacheDir = modelsCacheDir()): string[] {
  return [...(HARDCODED_MODELS[kind] ?? readModelsCache(kind, cacheDir)?.models ?? [])]
}

/**
 * Returns curated models for claude/codex. Other harnesses use a per-kind
 * disk cache so the picker stays fast and works offline: a fresh cache wins,
 * a failed listing falls back to whatever is cached (even stale), and nothing
 * is cached until a listing actually succeeds.
 */
export async function listModelsCached(
  kind: string,
  list: () => Promise<string[]>,
  cacheDir = modelsCacheDir(),
): Promise<string[]> {
  const curated = HARDCODED_MODELS[kind]
  if (curated !== undefined) return [...curated]
  const file = join(cacheDir, `${kind}.json`)
  const cached = readModelsCache(kind, cacheDir)
  if (cached !== null && Date.now() - cached.cachedAt < TTL_MS) return cached.models

  try {
    const models = await list()
    if (models.length > 0) {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, JSON.stringify({ cachedAt: Date.now(), models }))
    }
    return models
  } catch {
    return cached?.models ?? []
  }
}

export const MODELS_DEV_URL = 'https://models.dev/api.json'
export const CODEX_MODELS_URL =
  'https://raw.githubusercontent.com/openai/codex/main/codex-rs/models-manager/models.json'
const MODELS_DEV_MAX_PER_HARNESS = 2000
const CATALOG_HARNESS_KINDS = ['claude', 'codex', 'opencode', 'omp', 'agy'] as const
const CLI_LISTABLE_KINDS = new Set(['opencode', 'omp', 'agy'])

export type ModelSource = 'node' | 'cli' | 'models.dev' | 'builtin'
export type ModelSourceInfo = {
  source: ModelSource
  nodeIds?: string[]
  /** For a CLI snapshot: when that listing last succeeded. */
  cachedAt?: number
  /** Why the newest CLI listing failed while an older snapshot is still served. */
  error?: string
}
export type NodeReportedModels = Record<string, { models: string[]; nodeIds: string[] }>

type ModelsDevCache = { version?: number; cachedAt: number; byHarness: Record<string, string[]> }
const MODELS_DEV_CACHE_VERSION = 2

type ModelsDevEntry = {
  id: string
  releaseDate: string
  status: string | undefined
  toolCall: boolean
  reasoning: boolean
}

function uniqueStrings(values: Iterable<string>, limit = MODELS_DEV_MAX_PER_HARNESS): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of values) {
    const value = raw.trim()
    if (value === '' || seen.has(value)) continue
    seen.add(value)
    out.push(value)
    if (out.length >= limit) break
  }
  return out
}

function providerModels(provider: unknown): ModelsDevEntry[] {
  if (typeof provider !== 'object' || provider === null) return []
  const models = (provider as { models?: unknown }).models
  if (typeof models !== 'object' || models === null) return []
  const entries: ModelsDevEntry[] = []
  for (const [key, raw] of Object.entries(models as Record<string, unknown>)) {
    const entry =
      typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : undefined
    const id = (typeof entry?.id === 'string' ? entry.id : key).trim()
    if (id === '') continue
    entries.push({
      id,
      releaseDate: typeof entry?.release_date === 'string' ? entry.release_date : '',
      status: typeof entry?.status === 'string' ? entry.status : undefined,
      // When metadata is omitted (e.g. minimal fixtures), keep the entry rather than dropping it.
      toolCall: entry?.tool_call !== false,
      reasoning: entry?.reasoning !== false,
    })
  }
  return entries.sort((a, b) => b.releaseDate.localeCompare(a.releaseDate))
}

const DATED_SNAPSHOT_RE = /-(?:20\d{6}|20\d{2}-\d{2}-\d{2})$/
const NON_CODING_OPENAI_RE =
  /(?:healthcare|audio|realtime|search|transcribe|tts|whisper|image|embed|moderation|codex-mini-latest)/i

/**
 * Extracts visible Codex CLI models from `openai/codex`'s
 * `codex-rs/models-manager/models.json`, ordered by ascending priority.
 */
export function parseCodexModelsJson(raw: unknown): string[] {
  if (typeof raw !== 'object' || raw === null) return []
  const list = (raw as { models?: unknown }).models
  if (!Array.isArray(list)) return []
  const visible = list
    .filter((entry): entry is { slug: string; visibility?: string; priority?: number } => {
      if (typeof entry !== 'object' || entry === null) return false
      const record = entry as Record<string, unknown>
      return (
        typeof record.slug === 'string' &&
        record.visibility === 'list' &&
        (record.upgrade === undefined || record.upgrade === null)
      )
    })
    .sort((a, b) => (a.priority ?? 999) - (b.priority ?? 999))
  return uniqueStrings(visible.map((entry) => entry.slug))
}

/**
 * Extracts capable, non-deprecated per-harness model lists from a models.dev
 * `/api.json` payload (and optional `openai/codex` `models.json`), ordered
 * newest first.
 */
export function parseModelsDevCatalog(raw: unknown, codexRaw?: unknown): Record<string, string[]> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {}
  const providers = raw as Record<string, unknown>
  const byHarness: Record<string, string[]> = {}

  const anthropicIds = providerModels(providers.anthropic)
    .filter(
      (entry) =>
        entry.status !== 'deprecated' &&
        entry.toolCall &&
        entry.reasoning &&
        !DATED_SNAPSHOT_RE.test(entry.id),
    )
    .map((entry) => entry.id)
  if (anthropicIds.length > 0) {
    byHarness.claude = uniqueStrings(anthropicIds)
  }

  const officialCodexIds = parseCodexModelsJson(codexRaw)
  if (officialCodexIds.length > 0) {
    byHarness.codex = officialCodexIds
  } else {
    const codexProvider = providerModels(providers['openai-codex'])
    const openaiCandidates = (
      codexProvider.length > 0 ? codexProvider : providerModels(providers.openai)
    ).filter(
      (entry) =>
        entry.status !== 'deprecated' &&
        entry.toolCall &&
        entry.reasoning &&
        /^(gpt-[5-9]|o[3-9]|codex)/i.test(entry.id) &&
        !DATED_SNAPSHOT_RE.test(entry.id) &&
        !NON_CODING_OPENAI_RE.test(entry.id),
    )
    if (openaiCandidates.length > 0) {
      byHarness.codex = uniqueStrings(openaiCandidates.map((entry) => entry.id))
    }
  }

  const qualified: { id: string; releaseDate: string }[] = []
  for (const [providerId, provider] of Object.entries(providers)) {
    if (providerId.trim() === '') continue
    for (const entry of providerModels(provider)) {
      if (entry.status === 'deprecated' || !entry.toolCall) continue
      qualified.push({ id: `${providerId}/${entry.id}`, releaseDate: entry.releaseDate })
    }
  }
  qualified.sort((a, b) => b.releaseDate.localeCompare(a.releaseDate))
  const multiProvider = uniqueStrings(qualified.map((entry) => entry.id))
  if (multiProvider.length > 0) {
    byHarness.opencode = multiProvider
    byHarness.omp = multiProvider
  }

  return byHarness
}

function readModelsDevCacheEntry(cacheDir: string): ModelsDevCache | null {
  const file = join(cacheDir, 'models-dev.json')
  if (!existsSync(file)) return null
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<ModelsDevCache>
    if (
      raw.version !== MODELS_DEV_CACHE_VERSION ||
      typeof raw.cachedAt !== 'number' ||
      typeof raw.byHarness !== 'object' ||
      raw.byHarness === null
    )
      return null
    return { version: raw.version, cachedAt: raw.cachedAt, byHarness: raw.byHarness }
  } catch {
    return null
  }
}

/** Reads the cached models.dev catalog from disk without network I/O. */
export function readCachedModelsDev(cacheDir = modelsCacheDir()): Record<string, string[]> {
  return readModelsDevCacheEntry(cacheDir)?.byHarness ?? {}
}

/**
 * Fetches and caches the public models.dev catalog. Returns fresh cache unless
 * `force` is set, and falls back to stale cache on network/parse failures.
 */
export async function refreshModelsDev(opts?: {
  cacheDir?: string
  fetch?: typeof fetch
  url?: string
  codexUrl?: string
  force?: boolean
}): Promise<Record<string, string[]>> {
  const cacheDir = opts?.cacheDir ?? modelsCacheDir()
  const cached = readModelsDevCacheEntry(cacheDir)
  if (!opts?.force && cached !== null && Date.now() - cached.cachedAt < TTL_MS) {
    return cached.byHarness
  }
  const fetchFn = opts?.fetch ?? globalThis.fetch
  const url = opts?.url ?? MODELS_DEV_URL
  const codexUrl = opts?.codexUrl ?? CODEX_MODELS_URL
  const fetchJson = async (target: string): Promise<unknown> => {
    try {
      const res = await fetchFn(target, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(8_000),
      })
      return res.ok ? await res.json() : null
    } catch {
      return null
    }
  }
  const [modelsDevRaw, codexRaw] = await Promise.all([fetchJson(url), fetchJson(codexUrl)])
  const byHarness = parseModelsDevCatalog(modelsDevRaw ?? {}, codexRaw)
  if (Object.keys(byHarness).length > 0) {
    const file = join(cacheDir, 'models-dev.json')
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(
      file,
      JSON.stringify({ version: MODELS_DEV_CACHE_VERSION, cachedAt: Date.now(), byHarness }),
    )
    return byHarness
  }
  return cached?.byHarness ?? {}
}

/**
 * Resolves the layered model catalog without blocking on network or CLIs:
 * 1. Online execution nodes reporting live harness models
 * 2. Local CLI disk cache (for opencode/omp/agy)
 * 3. Cached models.dev public catalog
 * 4. Built-in curated/fallback lists in models.json
 */
export function resolveModelCatalog(opts?: {
  nodeModels?: NodeReportedModels | undefined
  cacheDir?: string | undefined
  modelsDev?: Record<string, string[]> | undefined
}): { models: Record<string, string[]>; sources: Record<string, ModelSourceInfo> } {
  const cacheDir = opts?.cacheDir ?? modelsCacheDir()
  const modelsDev = opts?.modelsDev ?? readCachedModelsDev(cacheDir)
  const models: Record<string, string[]> = {}
  const sources: Record<string, ModelSourceInfo> = {}

  for (const kind of CATALOG_HARNESS_KINDS) {
    const fromNode = opts?.nodeModels?.[kind]
    if (fromNode !== undefined && fromNode.models.length > 0) {
      models[kind] = uniqueStrings(fromNode.models)
      sources[kind] = { source: 'node', nodeIds: [...fromNode.nodeIds] }
      continue
    }

    if (CLI_LISTABLE_KINDS.has(kind)) {
      const entry = readModelsCache(kind, cacheDir)
      if (entry !== null && entry.models.length > 0) {
        models[kind] = uniqueStrings(entry.models)
        sources[kind] = {
          source: 'cli',
          cachedAt: entry.cachedAt,
          ...(entry.lastError === undefined ? {} : { error: entry.lastError }),
        }
        continue
      }
    }

    const fromRemote = modelsDev[kind]
    if (fromRemote !== undefined && fromRemote.length > 0) {
      models[kind] = uniqueStrings(fromRemote)
      sources[kind] = { source: 'models.dev' }
      continue
    }

    const builtin = HARDCODED_MODELS[kind] ?? FALLBACK_MODELS[kind] ?? []
    models[kind] = [...builtin]
    sources[kind] = { source: 'builtin' }
  }

  return { models, sources }
}

/** Refreshes local CLI model caches (for opencode/omp/agy) when force-reloading. */
export async function refreshLocalCliModels(
  kind: string,
  list: () => Promise<string[]>,
  cacheDir = modelsCacheDir(),
): Promise<string[]> {
  if (!CLI_LISTABLE_KINDS.has(kind)) return [...(HARDCODED_MODELS[kind] ?? [])]
  const file = join(cacheDir, `${kind}.json`)
  const cached = readModelsCache(kind, cacheDir)
  const keepStale = (error: string): string[] => {
    if (cached === null) return []
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(
      file,
      JSON.stringify({ ...cached, lastAttempt: Date.now(), lastError: error } satisfies CacheEntry),
    )
    return cached.models
  }
  try {
    const listed = uniqueStrings(await list())
    if (listed.length > 0) {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, JSON.stringify({ cachedAt: Date.now(), models: listed }))
      return listed
    }
    return keepStale(`${kind} listed no models`)
  } catch (err) {
    return keepStale(errMsg(err))
  }
}
