import { incompleteWorkflow } from '@amagi/core/workflow'
import { Link } from '@tanstack/react-router'
import { Pencil, Plus, Trash2 } from 'lucide-react'
import { PILL } from '../badges.tsx'
import { Button } from '../components/ui/button.tsx'
import type { SavedWorkflow } from '../workflows-api.ts'
import { workflowCounts } from './workflow-model.ts'

const countColumns = [
  ['nodes', 'Nodes'],
  ['terminal', 'Terminal'],
  ['agent', 'Agent'],
  ['human', 'Human'],
  ['workflow', 'Workflow'],
  ['atom', 'Atom'],
  ['maxSteps', 'Max steps'],
] as const

export function WorkflowLibraryView({
  workflows,
  checked,
  setChecked,
  busy,
  remove,
}: {
  workflows: SavedWorkflow[]
  checked: Set<string>
  setChecked: (value: Set<string>) => void
  busy: boolean
  remove: (entries: SavedWorkflow[]) => void
}) {
  return (
    <section
      aria-labelledby="saved-workflows"
      className="min-h-0 flex-1 overflow-auto px-4 py-5 sm:px-6"
    >
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <h1 id="saved-workflows" className="text-lg font-semibold text-fg-strong">
          Saved workflows
        </h1>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="border border-line text-red-ink hover:text-red-ink"
            disabled={busy || checked.size === 0}
            onClick={() => void remove(workflows.filter(({ id }) => checked.has(id)))}
          >
            <Trash2 aria-hidden />
            {busy ? 'Removing...' : `Remove selected${checked.size ? ` (${checked.size})` : ''}`}
          </Button>
          <Button asChild size="sm">
            <Link to="." search={{ tab: 'editor' }}>
              <Plus aria-hidden />
              New workflow
            </Link>
          </Button>
        </div>
      </div>
      <div className="overflow-x-auto rounded-lg border border-line-strong bg-surface">
        <table className="w-full min-w-xl text-left text-sm">
          <thead className="border-b border-line-strong bg-raised/60 text-xs text-fg-muted">
            <tr>
              <th scope="col" className="w-8 px-2 py-3 text-center sm:w-12 sm:px-4">
                <input
                  type="checkbox"
                  aria-label="Select all workflows"
                  className="size-4 align-middle accent-accent"
                  checked={workflows.length > 0 && checked.size === workflows.length}
                  disabled={busy || workflows.length === 0}
                  ref={(element) => {
                    if (element)
                      element.indeterminate = checked.size > 0 && checked.size < workflows.length
                  }}
                  onChange={(event) =>
                    setChecked(new Set(event.target.checked ? workflows.map(({ id }) => id) : []))
                  }
                />
              </th>
              {['Name', 'Category', ...countColumns.map(([, label]) => label)].map(
                (label, index) => (
                  <th
                    key={label}
                    scope="col"
                    className={`px-2 py-3 font-medium sm:px-4 ${index < 2 ? '' : 'text-right'}`}
                  >
                    {label}
                  </th>
                ),
              )}
              <th scope="col" className="w-px px-2 py-3 text-right font-medium sm:px-4">
                Actions
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {workflows.length === 0 && (
              <tr>
                <td
                  colSpan={countColumns.length + 4}
                  className="px-4 py-10 text-center text-fg-muted"
                >
                  No saved workflows.
                </td>
              </tr>
            )}
            {workflows.map((entry) => {
              const { id, name, category, workflow } = entry
              const counts = workflowCounts(workflow)
              const incomplete = incompleteWorkflow(workflow)
              return (
                <tr key={id} className={checked.has(id) ? 'bg-raised' : 'hover:bg-raised/40'}>
                  <td className="px-2 py-3 text-center sm:px-4">
                    <input
                      type="checkbox"
                      aria-label={`Select ${name}`}
                      className="size-4 align-middle accent-accent"
                      checked={checked.has(id)}
                      disabled={busy}
                      onChange={(event) =>
                        setChecked(
                          new Set(
                            event.target.checked
                              ? [...checked, id]
                              : [...checked].filter((value) => value !== id),
                          ),
                        )
                      }
                    />
                  </td>
                  <th scope="row" className="font-medium">
                    <Link
                      to="."
                      search={{ tab: 'editor', workflow: id }}
                      className="block px-2 py-3 wrap-anywhere text-fg-strong hover:underline sm:px-4"
                    >
                      {name}
                      {incomplete && (
                        <span
                          title={incomplete.reason}
                          className={`${PILL} ml-2 bg-amber-soft text-amber-ink ring-amber-edge`}
                        >
                          Incomplete
                        </span>
                      )}
                    </Link>
                  </th>
                  <td className="px-2 py-3 text-fg-muted sm:px-4">
                    {category === 'task' ? 'Task' : 'Chore'}
                  </td>
                  {countColumns.map(([key]) => (
                    <td
                      key={key}
                      className="px-2 py-3 text-right text-fg-muted tabular-nums sm:px-4"
                    >
                      {counts[key]}
                    </td>
                  ))}
                  <td className="px-1.5 py-1.5 sm:px-3">
                    <div className="flex justify-end gap-1">
                      <Button asChild size="sm" variant="ghost">
                        <Link
                          to="."
                          search={{ tab: 'editor', workflow: id }}
                          aria-label={`Edit ${name}`}
                        >
                          <Pencil aria-hidden />
                          <span className="hidden sm:inline">Edit</span>
                        </Link>
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="text-red-ink hover:text-red-ink"
                        aria-label={`Delete ${name}`}
                        disabled={busy}
                        onClick={() => void remove([entry])}
                      >
                        <Trash2 aria-hidden />
                        <span className="hidden sm:inline">Delete</span>
                      </Button>
                    </div>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </section>
  )
}
