import {
  EDITABLE_SETTINGS,
  type EditableSetting,
  type EditableSettingPath,
} from '@amagi/core/settings'
import { useState } from 'react'
import { FIELDS, type Field, type Group } from './settings-fields.tsx'
import {
  ContextOverrides,
  type Harness,
  HarnessDefinitions,
  HarnessFields,
} from './settings-harness.tsx'
import { card, field, input, ListEditor, secondary, sendJson, useJson } from './settings-ui.tsx'

type Values = Record<EditableSettingPath, unknown>
type ConfigView = {
  values: Values
  server: { host: string; port: number }
  personas: string[]
  origins: Record<string, 'repo' | 'global' | 'default'>
}

const GROUPS = [...new Set(Object.values(FIELDS).map((f) => f.group))]
const RULES = new Map<string, EditableSetting>(
  EDITABLE_SETTINGS.map((setting): [string, EditableSetting] => [setting.path, setting]),
)

/** Every setting without a dedicated control elsewhere in Settings, grouped into cards. */
export function ConfigSettings({
  repo,
  scope = 'repo',
  groups,
  onChanged,
}: {
  repo?: string | undefined
  scope?: 'repo' | 'global'
  groups?: readonly Group[]
  onChanged?: () => void
}) {
  const {
    data: view,
    setData: setView,
    error,
  } = useJson<ConfigView>(
    scope === 'global' ? '/api/config' : `/api/repos/${encodeURIComponent(repo ?? '')}/config`,
  )

  if (error !== null) {
    return (
      <p role="alert" className="mt-6 text-sm text-red-ink">
        Could not load the configuration of {repo}: {error}
      </p>
    )
  }
  if (view === null) return <p className="mt-6 text-fg-faint">loading configuration...</p>
  return (
    <div className="mt-6 space-y-4">
      {GROUPS.filter(
        (group) =>
          (groups === undefined || groups.includes(group)) &&
          (Object.keys(FIELDS) as EditableSettingPath[]).some(
            (path) => FIELDS[path].group === group && RULES.get(path)?.layer === scope,
          ),
      ).map((group) => (
        <GroupCard
          key={group}
          repo={repo}
          group={group}
          scope={scope}
          view={view}
          onSaved={(next) => {
            setView(next)
            onChanged?.()
          }}
        />
      ))}
      {scope === 'global' && (
        <div className={card}>
          <h2 className="mb-1 text-sm text-fg-muted">Server</h2>
          <p className="text-sm text-fg-faint">
            Listening on {view.server.host}:{view.server.port}. Set server.host and server.port in
            the user config and restart amagi serve: a change from here could lock the dashboard
            out.
          </p>
        </div>
      )}
    </div>
  )
}

function GroupCard({
  repo,
  group,
  scope,
  view,
  onSaved,
}: {
  repo?: string | undefined
  group: Group
  scope: 'repo' | 'global'
  view: ConfigView
  onSaved: (view: ConfigView) => void
}) {
  const paths = (Object.keys(FIELDS) as EditableSettingPath[]).filter(
    (path) => FIELDS[path].group === group && RULES.get(path)?.layer === scope,
  )
  const [draft, setDraft] = useState<Partial<Values>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const changed = Object.keys(draft).length > 0
  const value = (path: EditableSettingPath) => (path in draft ? draft[path] : view.values[path])
  const set = (path: EditableSettingPath, next: unknown) => {
    setSaved(false)
    setDraft((current) => {
      const { [path]: _, ...rest } = current
      return JSON.stringify(next) === JSON.stringify(view.values[path])
        ? rest
        : { ...rest, [path]: next }
    })
  }

  const save = async () => {
    setBusy(true)
    setError(null)
    try {
      const body = await sendJson<ConfigView>(
        'PATCH',
        scope === 'global' ? '/api/config' : `/api/repos/${encodeURIComponent(repo ?? '')}/config`,
        { values: draft },
      )
      setDraft({})
      setSaved(true)
      onSaved(body)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'could not reach the amagi server')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className={card}>
      <h2 className="mb-3 text-sm text-fg-muted">{group}</h2>
      <div className="space-y-3">
        {paths.map((path) => {
          const rule = RULES.get(path)
          return (
            <div key={path}>
              <FieldControl
                path={path}
                spec={FIELDS[path]}
                value={value(path)}
                personas={view.personas}
                onChange={(next) => set(path, next)}
              />
              <p className="mt-1 text-xs text-fg-faint">
                {view.origins[path] === 'repo'
                  ? 'Repository override'
                  : view.origins[path] === 'global'
                    ? 'Global configuration'
                    : 'Default'}
                {scope === 'repo' && view.origins[path] === 'repo' && (
                  <button type="button" className="ml-2 underline" onClick={() => set(path, null)}>
                    Use inherited value
                  </button>
                )}
              </p>
              {(FIELDS[path].help !== undefined || rule?.idleOnly || rule?.restart) && (
                <p className="mt-1 text-xs text-fg-faint">
                  {[
                    FIELDS[path].help,
                    rule?.idleOnly && 'Refused while tasks run.',
                    rule?.restart && 'Applies after amagi serve restarts.',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                </p>
              )}
            </div>
          )
        })}
      </div>
      <div className="mt-3 flex items-center gap-2">
        <button
          type="button"
          disabled={!changed || busy}
          onClick={() => void save()}
          className={secondary}
        >
          {busy ? 'Saving…' : 'Save'}
        </button>
        {changed && (
          <button type="button" onClick={() => setDraft({})} className={secondary}>
            Discard
          </button>
        )}
        {saved && <span className="text-sm text-emerald-ink">saved</span>}
        {error !== null && (
          <span role="alert" className="text-sm text-red-ink">
            {error}
          </span>
        )}
      </div>
    </div>
  )
}

/** Empty number and text inputs send null, which resets the key to its default. */
function FieldControl({
  path,
  spec,
  value,
  personas,
  onChange,
}: {
  path: string
  spec: Field
  value: unknown
  personas: string[]
  onChange: (value: unknown) => void
}) {
  const id = `config-${path.replaceAll('.', '-')}`
  const label = (
    <label className={field} htmlFor={id}>
      {spec.label}
    </label>
  )
  switch (spec.kind) {
    case 'bool':
      return (
        <label className="flex items-center gap-2 text-sm text-fg">
          <input
            id={id}
            type="checkbox"
            checked={value === true}
            onChange={(event) => onChange(event.target.checked)}
          />
          {spec.label}
        </label>
      )
    case 'int':
    case 'number':
      return (
        <>
          {label}
          <input
            id={id}
            type="number"
            step={spec.kind === 'int' ? 1 : 'any'}
            value={typeof value === 'number' ? value : ''}
            onChange={(event) =>
              onChange(event.target.value === '' ? null : Number(event.target.value))
            }
            className={input}
          />
        </>
      )
    case 'text':
    case 'optionalText':
      return (
        <>
          {label}
          <input
            id={id}
            value={typeof value === 'string' ? value : ''}
            onChange={(event) => onChange(event.target.value === '' ? null : event.target.value)}
            className={`${input} font-mono`}
          />
        </>
      )
    case 'select':
    case 'persona': {
      const options = spec.kind === 'select' ? spec.options : personas
      return (
        <>
          {label}
          <select
            id={id}
            value={typeof value === 'string' ? value : ''}
            onChange={(event) => onChange(event.target.value === '' ? null : event.target.value)}
            className={input}
          >
            {spec.kind === 'persona' && <option value="">none</option>}
            {options.map((option) => (
              <option key={option} value={option}>
                {option}
              </option>
            ))}
          </select>
        </>
      )
    }
    case 'list':
    case 'ports':
      return (
        <ListEditor
          label={spec.label}
          items={Array.isArray(value) ? (value as (string | number)[]).map(String) : []}
          onChange={spec.kind === 'ports' ? (items) => onChange(items.map(Number)) : onChange}
        />
      )
    case 'harness':
      return (
        <HarnessFields label={spec.label} harness={value as Harness | null} onChange={onChange} />
      )
    case 'harnesses':
      return (
        <HarnessDefinitions
          label={spec.label}
          value={(value ?? {}) as Record<string, Harness>}
          onChange={onChange}
        />
      )
    case 'contextOverrides':
      return (
        <ContextOverrides
          value={(value ?? {}) as Record<string, { warnTokens?: number; maxTokens?: number }>}
          onChange={onChange}
        />
      )
  }
}
