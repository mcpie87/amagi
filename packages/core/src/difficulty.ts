import { tmpdir } from 'node:os'
import type { Config } from './config.ts'
import type { AgentOutcome } from './drivers/types.ts'
import { harnessStartOpts, makeHarness } from './factory.ts'
import { classifyDifficultyPrompt, classifyDifficultySystemPrompt } from './prompt.ts'
import type { Store } from './store/store.ts'
import { recordWatcherAgentRun } from './watcher-agent.ts'

/**
 * The longest level whose name appears in the classifier's reply, or null, so
 * overlapping names ("complex", "very complex") resolve to the more specific one.
 * A reply that is exactly a level always resolves to it.
 */
export function parseDifficulty(reply: string, levels: readonly string[]): string | null {
  const lower = reply.toLowerCase()
  let best: string | null = null
  for (const level of levels) {
    if (lower.includes(level.toLowerCase()) && level.length > (best?.length ?? 0)) best = level
  }
  return best
}

/**
 * Classifies a task by difficulty with an LLM pass over its title/description,
 * using the configured implement harness in a throwaway cwd. Best effort: any
 * harness failure yields null (no difficulty, so no gating) rather than
 * blocking task creation.
 */
export async function classifyDifficulty(
  title: string,
  description: string,
  config: Config,
  makeHarnessFn: typeof makeHarness = makeHarness,
  watcherSession?: { store?: Store; source: string },
): Promise<string | null> {
  try {
    const harness = makeHarnessFn(config.harness.implement)
    const proc = harness.start({
      cwd: tmpdir(),
      prompt: classifyDifficultyPrompt({ title, description, levels: config.difficulty.levels }),
      systemPrompt: classifyDifficultySystemPrompt(),
      ...harnessStartOpts(config.harness.implement),
    })
    let outcome: AgentOutcome
    if (watcherSession?.store !== undefined) {
      outcome = await recordWatcherAgentRun(proc, {
        store: watcherSession.store,
        role: 'triage',
        harness: harness.kind,
        source: watcherSession.source,
        cwd: tmpdir(),
      })
    } else {
      for await (const _ of proc.events()) {
        // Drain the stream so the process completes.
      }
      outcome = await proc.done
    }
    if (!outcome.ok) return null
    return parseDifficulty(outcome.summary ?? '', config.difficulty.levels)
  } catch {
    return null
  }
}
