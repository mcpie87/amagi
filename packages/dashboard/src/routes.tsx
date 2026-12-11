import { createRootRoute, createRoute, createRouter, redirect } from '@tanstack/react-router'
import type { ComponentType } from 'react'
import { RootLayout } from './layout.tsx'
import { SessionsView } from './SessionsView.tsx'
import { ActivityView } from './views/activity.tsx'
import { ChatView } from './views/chat.tsx'
import { DiagnosticsView } from './views/diagnostics.tsx'
import { CommitDetailView, GitHistoryView } from './views/git.tsx'
import { InboxView } from './views/inbox.tsx'
import { ManualView } from './views/manual.tsx'
import { OverviewView } from './views/overview.tsx'
import { SeatsView } from './views/seats.tsx'
import { SettingsView } from './views/settings.tsx'
import { TaskDetailView } from './views/task-detail-view.tsx'
import { TasksView } from './views/tasks.tsx'
import { WorkerNodesView } from './views/worker-nodes.tsx'
import { WorkerProfilesView } from './views/worker-profiles.tsx'
import { validateWorkflowSearch, WorkflowsView } from './views/workflows.tsx'

const rootRoute = createRootRoute({ component: RootLayout })

/** Keeps only the named string search params, so unknown params never reach the views. */
function pick<K extends string>(
  search: Record<string, unknown>,
  ...keys: K[]
): Partial<Record<K, string>> {
  const out: Partial<Record<K, string>> = {}
  for (const key of keys) if (typeof search[key] === 'string') out[key] = search[key] as string
  return out
}

function page<P extends string>(path: P, component: ComponentType<object>) {
  return createRoute({ getParentRoute: () => rootRoute, path, component: component as never })
}

const indexRoute = page('/', OverviewView)
export const chatRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/chat',
  validateSearch: (search) => pick(search, 'triage', 'repo', 'chat', 'thread'),
  component: ChatView,
})
const boardRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/board',
  beforeLoad: () => {
    throw redirect({ to: '/tasks' })
  },
})
const issuesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/issues',
  validateSearch: (search) => pick(search, 'issue'),
  beforeLoad: ({ search }) => {
    throw redirect({ to: '/tasks', search })
  },
})
export const tasksRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/tasks',
  validateSearch: (search) => ({
    ...pick(search, 'issue', 'taskRepo', 'repo', 'epic', 'draftRepo', 'taskWorkflow'),
    ...(search.tab === 'new' || search.tab === 'manual' ? { tab: search.tab } : {}),
  }),
  component: TasksView,
})
const inboxRoute = page('/inbox', InboxView)
const workflowsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/workflows',
  validateSearch: validateWorkflowSearch,
  component: WorkflowsView,
})
const activityRoute = page('/activity', ActivityView)
const sessionsRoute = page('/sessions', SessionsView)
const diagnosticsRoute = page('/diagnostics', DiagnosticsView)
const settingsTabs = [
  'general',
  'configuration',
  'appearance',
  'repositories',
  'credentials',
] as const
type SettingsTab = (typeof settingsTabs)[number]

export const settingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/settings',
  validateSearch: (search) => ({
    ...pick(search, 'repo'),
    ...(typeof search.tab === 'string' && settingsTabs.includes(search.tab as SettingsTab)
      ? { tab: search.tab as SettingsTab }
      : {}),
    ...(search.add === true ? { add: true } : {}),
  }),
  component: SettingsView,
})
export const manualRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/manual',
  validateSearch: (search) => pick(search, 'page'),
  component: ManualView,
})
const seatsRoute = page('/seats', SeatsView)
const workerNodesRoute = page('/worker-nodes', WorkerNodesView)
const workerProfilesRoute = page('/worker-profiles', WorkerProfilesView)
export const taskRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/tasks/$id',
  validateSearch: (search) => pick(search, 'repo'),
  component: TaskDetailView,
})
export const gitRoute = page('/git', GitHistoryView)
export const gitCommitRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/git/commits/$hash',
  validateSearch: (search) => pick(search, 'repo'),
  component: CommitDetailView,
})

const routeTree = rootRoute.addChildren([
  indexRoute,
  chatRoute,
  boardRoute,
  issuesRoute,
  tasksRoute,
  workflowsRoute,
  inboxRoute,
  activityRoute,
  sessionsRoute,
  settingsRoute,
  diagnosticsRoute,
  seatsRoute,
  workerNodesRoute,
  workerProfilesRoute,
  manualRoute,
  taskRoute,
  gitRoute,
  gitCommitRoute,
])
export const router = createRouter({ routeTree })
