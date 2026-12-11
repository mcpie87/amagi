import { Link, useParams, useSearch } from '@tanstack/react-router'
import { useEffect } from 'react'
import { taskRoute } from '../routes.tsx'
import { useDashboard } from '../store.tsx'
import { TaskDetail } from './task-detail.tsx'

/** The full-page /tasks/$id view; the /tasks side panel renders the same TaskDetail. */
export function TaskDetailView() {
  const { id } = useParams({ from: taskRoute.id })
  const { repo: linkedRepo } = useSearch({ from: taskRoute.id })
  const { repos, selected, selectRepo } = useDashboard()
  const repo = linkedRepo ?? selected
  const registered = repos?.some(({ key }) => key === repo)
  useEffect(() => {
    if (registered && selected !== null && repo !== null && selected !== repo) selectRepo(repo)
  }, [registered, repo, selected, selectRepo])
  return (
    <section>
      <Link to="/tasks" className="text-sm text-sky-ink hover:underline">
        &larr; tasks
      </Link>
      <div className="mt-3">
        {repo === null ? (
          <p className="text-fg-faint">Select a repository first.</p>
        ) : !registered ? (
          <p className="text-fg-faint">Repository {repo} is unavailable.</p>
        ) : (
          <TaskDetail key={`${repo}/${id}`} repo={repo} id={id} />
        )}
      </div>
    </section>
  )
}
