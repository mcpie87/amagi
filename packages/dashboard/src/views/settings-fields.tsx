import type { EditableSettingPath } from '@amagi/core/settings'

export type Group =
  | 'Repository'
  | 'Tracker'
  | 'Review'
  | 'Run limits'
  | 'Sweep intervals'
  | 'Questions and retries'
  | 'Context budget'
  | 'Notifications'
  | 'Maintenance and difficulty (all repositories)'
  | 'Harnesses (all repositories)'

export type Field = { group: Group; label: string; help?: string } & (
  | { kind: 'bool' | 'int' | 'number' | 'text' | 'optionalText' | 'list' | 'ports' | 'persona' }
  | { kind: 'select'; options: readonly string[] }
  | { kind: 'harness' }
  | { kind: 'harnesses' | 'contextOverrides' }
)

type Row = [
  path: EditableSettingPath,
  label: string,
  kind: Field['kind'],
  extra?: string | readonly string[],
]

const ROWS: Record<Group, Row[]> = {
  Repository: [
    ['repo.baseBranch', 'Base branch', 'text'],
    ['repo.worktreeRoot', 'Worktree root', 'text'],
    [
      'repo.setupCmd',
      'Setup command',
      'optionalText',
      'Runs in every fresh worktree before the agent starts.',
    ],
    [
      'services.start',
      'Services start command',
      'optionalText',
      'Runs on the host from the repository checkout before setup, with COMPOSE_PROJECT_NAME per worktree and AMAGI_PORT_<port> host ports to publish on.',
    ],
    [
      'services.stop',
      'Services stop command',
      'optionalText',
      'Runs with the same COMPOSE_PROJECT_NAME when the worktree is removed.',
    ],
    [
      'services.ports',
      'Service ports',
      'ports',
      'Ports setup and workflow Terminal steps reach on 127.0.0.1; each forwards to its AMAGI_PORT_<port> host port.',
    ],
    [
      'repo.persona',
      'Git persona',
      'persona',
      'Identity fragment under ~/.config/git/personas applied to worktrees.',
    ],
  ],
  Tracker: [['tracker.kind', 'Tracker', 'select', ['beads', 'github', 'forgejo']]],
  'Run limits': [
    ['loop.maxRunMinutes', 'Max run minutes (0 = unbounded)', 'int'],
    ['loop.maxCostUsd', 'Max cost per task, USD (0 = unbounded)', 'number'],
  ],
  Review: [
    ['review.threshold', 'Blocking severity', 'select', ['blocker', 'major', 'minor', 'nit']],
    ['review.finalPass', 'Final clean pass', 'bool'],
    ['review.maxTokens', 'Review token budget', 'int'],
    ['review.lenses', 'Review lenses', 'list'],
  ],
  'Sweep intervals': [
    ['loop.epicCloseIntervalSec', 'Epic close, seconds', 'int'],
    ['loop.beadsGcIntervalSec', 'Beads garbage collection, seconds', 'int'],
  ],
  'Questions and retries': [
    ['loop.questionTimeoutSec', 'Question poll timeout, seconds', 'int'],
    ['loop.questionParkTimeoutSec', 'Parked question timeout, seconds', 'int'],
    ['loop.maxRetries', 'Transient retries', 'int'],
    ['loop.retryBaseMs', 'Retry base, ms', 'int'],
    ['loop.retryMaxMs', 'Retry cap, ms', 'int'],
  ],
  'Context budget': [
    ['loop.contextWarnTokens', 'Warn at tokens', 'int'],
    ['loop.contextMaxTokens', 'Restart at tokens', 'int'],
    ['loop.contextMaxRestarts', 'Fresh-context restarts', 'int'],
    ['loop.contextOverrides', 'Per-harness overrides', 'contextOverrides'],
  ],
  Notifications: [['notify.desktop', 'Desktop notifications', 'bool']],
  'Maintenance and difficulty (all repositories)': [
    ['watchers.beadsGc.enabled', 'Beads garbage collection', 'bool'],
    ['difficulty.enabled', 'Difficulty triage', 'bool'],
    ['difficulty.levels', 'Difficulty levels', 'list'],
  ],
  'Harnesses (all repositories)': [
    ['harness.implement', 'Implement role', 'harness'],
    ['harness.triage', 'Triage role', 'harness'],
    ['harness.definitions', 'Named definitions (amagi run picker)', 'harnesses'],
  ],
}

export const FIELDS: Record<EditableSettingPath, Field> = Object.fromEntries(
  Object.entries(ROWS).flatMap(([group, rows]) =>
    rows.map(([path, label, kind, extra]) => [
      path,
      {
        group: group as Group,
        label,
        kind,
        ...(kind === 'select'
          ? { options: extra as readonly string[] }
          : extra === undefined
            ? {}
            : { help: extra as string }),
      },
    ]),
  ),
) as Record<EditableSettingPath, Field>
