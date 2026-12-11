import { useState } from 'react'
import { field, input, ListEditor, secondary } from './settings-ui.tsx'

export type Harness = {
  kind: string
  seat?: string
  bin?: string | string[]
  model?: string
  effort?: string
  permissions?: string
  allowedTools?: string[]
  extraArgs?: string[]
}

const HARNESS_KINDS = ['claude', 'codex', 'opencode', 'omp', 'agy'] as const

/** Optional string keys are dropped when blank, so the config falls back to the harness default. */
function withKey<T extends object>(harness: T, key: string, next: string): T {
  const { [key]: _, ...rest } = harness as Record<string, unknown>
  return (next.trim() === '' ? rest : { ...rest, [key]: next.trim() }) as T
}

export function HarnessFields({
  label,
  harness,
  onChange,
}: {
  label: string
  harness: Harness | null
  onChange: (harness: Harness | null) => void
}) {
  if (harness === null) {
    return (
      <div className="text-sm text-fg">
        {label}: automatic{' '}
        <button type="button" className={secondary} onClick={() => onChange({ kind: 'claude' })}>
          Configure
        </button>
      </div>
    )
  }
  return (
    <fieldset className="space-y-2 rounded border border-line p-3">
      <legend className={field}>{label}</legend>
      <div className="grid grid-cols-2 gap-2">
        <label className="text-sm text-fg-muted">
          Kind
          <select
            value={harness.kind}
            onChange={(event) => onChange({ ...harness, kind: event.target.value })}
            className={input}
          >
            {HARNESS_KINDS.map((kind) => (
              <option key={kind} value={kind}>
                {kind}
              </option>
            ))}
          </select>
        </label>
        <label className="text-sm text-fg-muted">
          Permissions
          <select
            value={harness.permissions ?? 'workspace-write'}
            onChange={(event) => onChange({ ...harness, permissions: event.target.value })}
            className={input}
          >
            <option value="workspace-write">workspace-write</option>
            <option value="bypass">bypass</option>
          </select>
        </label>
        {(['model', 'effort', 'seat'] as const).map((key) => (
          <label key={key} className="text-sm text-fg-muted">
            {key}
            <input
              value={harness[key] ?? ''}
              placeholder="default"
              onChange={(event) => onChange(withKey(harness, key, event.target.value))}
              className={`${input} font-mono`}
            />
          </label>
        ))}
      </div>
      <ListEditor
        label="Command, one argument per row (empty: the kind's own binary)"
        items={harness.bin === undefined ? [] : [harness.bin].flat()}
        placeholder={harness.kind}
        onChange={(items) => {
          const { bin: _, ...rest } = harness
          if (items.length === 0) onChange(rest)
          else onChange({ ...rest, bin: items.length === 1 ? (items[0] as string) : items })
        }}
      />
      <ListEditor
        label="Allowed tools (empty: harness default)"
        items={harness.allowedTools ?? []}
        onChange={(items) => {
          const { allowedTools: _, ...rest } = harness
          onChange(items.length === 0 ? rest : { ...rest, allowedTools: items })
        }}
      />
      <ListEditor
        label="Extra arguments"
        items={harness.extraArgs ?? []}
        onChange={(items) => onChange({ ...harness, extraArgs: items })}
      />
    </fieldset>
  )
}

export function HarnessDefinitions({
  label,
  value,
  onChange,
}: {
  label: string
  value: Record<string, Harness>
  onChange: (value: Record<string, Harness>) => void
}) {
  const [name, setName] = useState('')
  const taken = name.trim() === '' || name.trim() in value
  return (
    <div className="space-y-2">
      <span className={field}>{label}</span>
      {Object.entries(value).map(([key, harness]) => (
        <div key={key} className="space-y-1">
          <HarnessFields
            label={key}
            harness={harness}
            onChange={(next) => onChange({ ...value, [key]: next ?? harness })}
          />
          <button
            type="button"
            className={secondary}
            onClick={() => {
              const { [key]: _, ...rest } = value
              onChange(rest)
            }}
          >
            Remove {key}
          </button>
        </div>
      ))}
      <div className="flex gap-2">
        <input
          aria-label="New definition name"
          value={name}
          placeholder="name"
          onChange={(event) => setName(event.target.value)}
          className={`${input} font-mono`}
        />
        <button
          type="button"
          disabled={taken}
          className={secondary}
          onClick={() => {
            onChange({ ...value, [name.trim()]: { kind: 'claude' } })
            setName('')
          }}
        >
          Add definition
        </button>
      </div>
    </div>
  )
}

export function ContextOverrides({
  value,
  onChange,
}: {
  value: Record<string, { warnTokens?: number; maxTokens?: number }>
  onChange: (value: Record<string, { warnTokens?: number; maxTokens?: number }>) => void
}) {
  const set = (kind: string, key: 'warnTokens' | 'maxTokens', raw: string) => {
    const { [key]: _, ...rest } = value[kind] ?? {}
    const entry = raw === '' ? rest : { ...rest, [key]: Number(raw) }
    const { [kind]: __, ...others } = value
    onChange(Object.keys(entry).length === 0 ? others : { ...others, [kind]: entry })
  }
  return (
    <fieldset>
      <legend className={field}>Per-harness overrides (blank: use the limits above)</legend>
      <div className="grid grid-cols-3 gap-2 text-sm text-fg-muted">
        {HARNESS_KINDS.map((kind) => (
          <div key={kind} className="space-y-1">
            <span>{kind}</span>
            {(['warnTokens', 'maxTokens'] as const).map((key) => (
              <input
                key={key}
                type="number"
                aria-label={`${kind} ${key}`}
                placeholder={key === 'warnTokens' ? 'warn' : 'restart'}
                value={value[kind]?.[key] ?? ''}
                onChange={(event) => set(kind, key, event.target.value)}
                className={input}
              />
            ))}
          </div>
        ))}
      </div>
    </fieldset>
  )
}
