import { TaskWorkflow } from '@amagi/core/workflow'
import {
  prepareWorktreeCommand,
  removeWorktreeCommand,
  startNetworkSandboxCommand,
  stopSandboxCommand,
} from '@amagi/core/workflow-sandbox-atoms'
import type { SavedWorkflow } from '../workflows-api.ts'

export const newTaskWorkflow = TaskWorkflow.parse({
  plan: 'Read the task and propose a plan with acceptance checks.',
  planReview: 'Review the proposed plan against the task and repository.',
  implement: 'Implement the approved plan. Keep existing behavior outside its scope.',
  review: 'Check the change against the approved plan and report blocking findings.',
  maxReviewRounds: 1,
  demo: 'Demonstrate the change and show how to reproduce it.',
  pullRequest: 'Describe what changed and how to verify it.',
})

export function stepId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

const builtInAtomSpecs = [
  {
    id: 'builtin:prepare-worktree',
    name: 'Prepare worktree',
    atomCategory: 'Worktrees',
    description: 'Creates a detached Git worktree at the given path and ref.',
    inputs: ['REPO_PATH', 'WORKTREE_PATH', 'WORKTREE_REF'],
    command: prepareWorktreeCommand,
  },
  {
    id: 'builtin:open-sandbox',
    name: 'Start Podman container',
    atomCategory: 'Sandboxes',
    description:
      'Starts a detached Podman container with no network. Use a local image that supports sleep infinity, then run commands with podman exec.',
    inputs: ['SANDBOX_NAME', 'SANDBOX_IMAGE'],
    command: `podman run --detach --rm --network=none --pull=never --name "amagi-atom-\${SANDBOX_NAME:?}" --entrypoint sleep -- "\${SANDBOX_IMAGE:?}" infinity`,
  },
  {
    id: 'builtin:open-network-sandbox',
    name: 'Start network-enabled Podman container',
    atomCategory: 'Sandboxes',
    description:
      'Starts a detached Podman container with private networking and outbound access. Use a local image that supports sleep infinity.',
    inputs: ['SANDBOX_NAME', 'SANDBOX_IMAGE'],
    command: startNetworkSandboxCommand,
  },
  {
    id: 'builtin:remove-worktree',
    name: 'Remove worktree',
    atomCategory: 'Worktrees',
    description: 'Removes a Git worktree. Git refuses to remove it if it has uncommitted changes.',
    inputs: ['REPO_PATH', 'WORKTREE_PATH'],
    command: removeWorktreeCommand,
  },
  {
    id: 'builtin:close-sandbox',
    name: 'Stop Podman container',
    atomCategory: 'Sandboxes',
    description: 'Stops the matching Podman container. Podman then removes it.',
    inputs: ['SANDBOX_NAME'],
    command: stopSandboxCommand,
  },
  {
    id: 'builtin:create-beads-issue',
    name: 'Create Beads issue',
    atomCategory: 'Issue trackers',
    description: 'Creates a task in the Beads workspace at the given local repository path.',
    inputs: ['BEADS_REPO_PATH', 'ISSUE_TITLE', 'ISSUE_BODY'],
    command: `cd -- "\${BEADS_REPO_PATH:?}" && bd create --title="\${ISSUE_TITLE:?}" --description="\${ISSUE_BODY:?}"`,
  },
  {
    id: 'builtin:create-github-issue',
    name: 'Create GitHub issue',
    atomCategory: 'Issue trackers',
    description: 'Creates an issue with gh in the given [HOST/]OWNER/REPO.',
    inputs: ['GITHUB_REPO', 'ISSUE_TITLE', 'ISSUE_BODY'],
    command: `gh issue create --repo="\${GITHUB_REPO:?}" --title="\${ISSUE_TITLE:?}" --body="\${ISSUE_BODY:?}"`,
  },
  {
    id: 'builtin:create-gitlab-issue',
    name: 'Create GitLab issue',
    atomCategory: 'Issue trackers',
    description: 'Creates an issue with glab in the given project URL.',
    inputs: ['GITLAB_REPO', 'ISSUE_TITLE', 'ISSUE_BODY'],
    command: `body="\${ISSUE_BODY:?}"; printf '%s' "$body" | glab issue create --repo="\${GITLAB_REPO:?}" --title="\${ISSUE_TITLE:?}" --description-file=- --yes`,
  },
  {
    id: 'builtin:create-forgejo-issue',
    name: 'Create Forgejo issue',
    atomCategory: 'Issue trackers',
    description: 'Creates an issue with tea using the given login name and OWNER/REPO.',
    inputs: ['FORGEJO_LOGIN', 'FORGEJO_REPO', 'ISSUE_TITLE', 'ISSUE_BODY'],
    command: `tea issues create --login="\${FORGEJO_LOGIN:?}" --repo="\${FORGEJO_REPO:?}" --title="\${ISSUE_TITLE:?}" --description="\${ISSUE_BODY:?}"`,
  },
]

export const newLibraryWorkflow: TaskWorkflow = {
  ...newTaskWorkflow,
  graph: { positions: newTaskWorkflow.graph.positions, routes: {}, customOnly: true },
}

export const builtInAtoms: readonly SavedWorkflow[] = builtInAtomSpecs.map(
  ({ id, name, atomCategory, description, inputs, command }) => {
    const terminal = stepId()
    return {
      id,
      name,
      description,
      atomCategory,
      category: 'chore' as const,
      workflow: {
        ...newLibraryWorkflow,
        inputs,
        graph: {
          ...newLibraryWorkflow.graph,
          routes: { start: terminal },
          steps: [
            {
              id: terminal,
              kind: 'terminal' as const,
              title: name,
              prompt: '',
              command,
              position: newLibraryWorkflow.graph.positions.plan,
            },
          ],
        },
      },
    }
  },
)

export const atomOrigins = ['Built-in', 'Saved'] as const
type AtomOrigin = (typeof atomOrigins)[number]

export function atomCatalog(saved: SavedWorkflow[], source = '', search = '') {
  const query = search.trim().toLowerCase()
  const groups = new Map<
    string,
    { heading: string; entries: { atom: SavedWorkflow; origin: AtomOrigin }[] }
  >()
  for (const [origin, entries] of [
    ['Built-in', builtInAtoms],
    ['Saved', saved],
  ] as const) {
    for (const atom of entries) {
      const key = atom.atomCategory?.toLowerCase() ?? ''
      let group = groups.get(key)
      if (group === undefined) {
        group = { heading: atom.atomCategory ?? 'Uncategorized', entries: [] }
        groups.set(key, group)
      }
      if (
        (source === '' || source === origin) &&
        `${atom.name} ${atom.description ?? ''}`.toLowerCase().includes(query)
      ) {
        group.entries.push({ atom, origin })
      }
    }
  }
  const uncategorized = groups.get('')
  groups.delete('')
  return {
    categories: [...groups.values()].map(({ heading }) => heading),
    groups: [...groups.values(), ...(uncategorized === undefined ? [] : [uncategorized])].filter(
      ({ entries }) => entries.length > 0,
    ),
  }
}
