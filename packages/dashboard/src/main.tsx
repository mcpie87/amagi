import {
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router'
import { StrictMode, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { apiBase } from './api.ts'
import { AlertDialogProvider } from './components/ui/alert-dialog.tsx'
import { installInteractionTracking } from './interactions.ts'
import { router } from './routes.tsx'
import { DashboardProvider } from './store.tsx'
import { validateWorkflowSearch, WorkflowsView } from './views/workflows.tsx'
import './index.css'

const root = document.getElementById('root')
if (!root) throw new Error('missing #root')

const labRoot = createRootRoute({
  component: () => (
    <main className="flex h-dvh flex-col overflow-hidden bg-surface">
      <header className="shrink-0 border-b border-line px-4 py-2 font-semibold">
        Isolated workflow lab
      </header>
      <Outlet />
    </main>
  ),
})
const labRouter = createRouter({
  routeTree: labRoot.addChildren([
    createRoute({
      getParentRoute: () => labRoot,
      path: '/',
      validateSearch: validateWorkflowSearch,
      component: WorkflowsView,
    }),
    createRoute({
      getParentRoute: () => labRoot,
      path: '/workflows',
      validateSearch: validateWorkflowSearch,
      component: WorkflowsView,
    }),
  ]),
})

let trackingInstalled = false

function AuthenticatedDashboard() {
  const [auth, setAuth] = useState<{ authenticated: boolean; lab?: boolean } | null>(null)
  useEffect(() => {
    const check = () => {
      void fetch(`${apiBase}/api/auth-status`, { cache: 'no-store' })
        .then((res) => {
          if (!res.ok) throw new Error(`Auth status request failed (HTTP ${res.status})`)
          return res.json()
        })
        .then((body: { authenticated?: boolean; lab?: boolean } | null) => {
          if (typeof body?.authenticated !== 'boolean') throw new Error('Invalid auth status')
          if (body.authenticated && body.lab !== true && !trackingInstalled) {
            installInteractionTracking(
              () => router.state.matches.at(-1)?.routeId ?? location.pathname,
            )
            trackingInstalled = true
          }
          setAuth({ authenticated: body.authenticated, lab: body.lab === true })
        })
        .catch(() => setAuth((current) => current ?? { authenticated: false }))
    }
    check()
    const timer = setInterval(check, 5000)
    return () => clearInterval(timer)
  }, [])
  if (auth === null) return null
  if (!auth.authenticated)
    return (
      <main className="p-8">
        Open the login link printed by {auth.lab ? 'just workflow-lab' : 'amagi serve'}.
      </main>
    )
  if (auth.lab) return <RouterProvider router={labRouter} />
  return (
    <DashboardProvider>
      <RouterProvider router={router} />
    </DashboardProvider>
  )
}

createRoot(root).render(
  <StrictMode>
    <AlertDialogProvider>
      <AuthenticatedDashboard />
    </AlertDialogProvider>
  </StrictMode>,
)
