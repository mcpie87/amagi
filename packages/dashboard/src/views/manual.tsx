import { Link, useLocation, useSearch } from '@tanstack/react-router'
import { useEffect } from 'react'
import { manualRoute } from '../routes.tsx'
import { PAGES, Section, slug } from './manual-content.tsx'

export function ManualView() {
  const { page } = useSearch({ from: manualRoute.id })
  const hash = useLocation({ select: (location) => location.hash })
  const current = PAGES.find((p) => p.id === page) ?? PAGES[0]

  useEffect(() => {
    if (hash === '') return
    document.getElementById(hash)?.scrollIntoView({ block: 'start' })
  }, [hash])

  if (current === undefined) return null
  return (
    <div className="page">
      <header className="page-header">
        <div>
          <h1>Manual</h1>
          <p className="text-sm text-fg-muted">Operating notes that do not fit anywhere else.</p>
        </div>
      </header>

      <div className="flex flex-col gap-6 md:flex-row md:items-start">
        <nav className="shrink-0 md:sticky md:top-4 md:max-h-[calc(100vh-2rem)] md:w-64 md:overflow-y-auto">
          <ul className="space-y-1">
            {PAGES.map((p) => (
              <li key={p.id}>
                <details key={`${p.id}-${p.id === current.id}`} open={p.id === current.id}>
                  <summary
                    className={`cursor-pointer rounded-md px-2 py-1 text-sm ${
                      p.id === current.id
                        ? 'bg-raised font-medium text-fg'
                        : 'text-fg-muted hover:text-fg'
                    }`}
                  >
                    {p.title}
                  </summary>
                  <ul className="mt-1 mb-2 space-y-0.5 border-l border-line pl-3 ml-3">
                    {p.sections.map((section) => (
                      <li key={section.title}>
                        <Link
                          to="/manual"
                          search={{ page: p.id }}
                          hash={slug(section.title)}
                          className="block py-0.5 text-xs text-fg-muted hover:text-fg"
                        >
                          {section.title}
                        </Link>
                      </li>
                    ))}
                  </ul>
                </details>
              </li>
            ))}
          </ul>
        </nav>
        <article className="min-w-0 flex-1">
          <h2 className="mb-4 text-lg font-semibold">{current.title}</h2>
          {current.sections.map((section) => (
            <Section key={section.title} title={section.title}>
              {section.body}
            </Section>
          ))}
        </article>
      </div>
    </div>
  )
}
