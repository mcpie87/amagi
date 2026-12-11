import type { ProfileConfig, ProfileGroupConfig } from '@amagi/core/config'
import { useEffect, useRef, useState } from 'react'
import { apiBase } from '../api.ts'
import { Icon } from '../ui.tsx'
import { send } from './settings-ui.tsx'

/** `from` is the saved name, so a renamed or removed role can be carried into the groups. */
type RoleRow = { from: string | null; name: string }
type GroupDraft = { name: string; rows: { role: string; profile: string }[] }
type Saved = { roles: string[]; groups: ProfileGroupConfig[] }

const toDraft = (groups: ProfileGroupConfig[]): GroupDraft[] =>
  groups.map(({ group_name, roles }) => ({
    name: group_name,
    rows: Object.entries(roles).map(([role, profile]) => ({ role, profile })),
  }))

/** Trimmed names with each blank one replaced by the first `${prefix}N` no other row uses; blanks show it as their placeholder. */
const withDefaults = (names: string[], prefix: string): string[] => {
  const taken = new Set(names.map((name) => name.trim()))
  let n = 0
  return names.map((name) => {
    if (name.trim() !== '') return name.trim()
    do n++
    while (taken.has(`${prefix}${n}`))
    taken.add(`${prefix}${n}`)
    return `${prefix}${n}`
  })
}

/** Roles and profile groups editors; a group maps each role it lists to exactly one profile. */
export function ProfileGroupsSection({ profiles }: { profiles: readonly ProfileConfig[] }) {
  const [saved, setSaved] = useState<Saved | null>(null)
  const [roleRows, setRoleRows] = useState<RoleRow[]>([])
  const [groups, setGroups] = useState<GroupDraft[]>([])
  const [busy, setBusy] = useState(false)
  const [roleError, setRoleError] = useState<string | null>(null)
  const [groupError, setGroupError] = useState<string | null>(null)
  /** Key of the row "Add role" just created; its first control takes focus once it mounts. */
  const focusKey = useRef<string | null>(null)
  const focusIfNew = (key: string) => (element: HTMLElement | null) => {
    if (element === null || focusKey.current !== key) return
    focusKey.current = null
    element.focus()
  }

  const load = (next: Saved) => {
    setSaved(next)
    setRoleRows(next.roles.map((name) => ({ from: name, name })))
    setGroups(toDraft(next.groups))
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: load only calls state setters; fetch once on mount.
  useEffect(() => {
    let active = true
    fetch(`${apiBase}/api/profiles`)
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        return (await res.json()) as { roles?: string[]; profileGroups?: ProfileGroupConfig[] }
      })
      .then((body) => {
        if (active) load({ roles: body.roles ?? [], groups: body.profileGroups ?? [] })
      })
      .catch((err: unknown) => {
        if (active) setRoleError(err instanceof Error ? err.message : 'Could not load roles')
      })
    return () => {
      active = false
    }
  }, [])

  if (saved === null) {
    return roleError === null ? null : (
      <p role="alert" className="text-sm text-red-ink">
        {roleError}
      </p>
    )
  }

  const save = async (next: Saved, setError: (error: string | null) => void) => {
    setBusy(true)
    setError(null)
    const result = await send('PUT', '/api/profile-groups', {
      roles: next.roles,
      profileGroups: next.groups,
    })
    if (result === null) load(next)
    else setError(result)
    setBusy(false)
  }

  const rolesDirty =
    roleRows.length !== saved.roles.length ||
    roleRows.some(({ from, name }, index) => from !== saved.roles[index] || name !== from)
  const roleNames = withDefaults(
    roleRows.map(({ name }) => name),
    'Role ',
  )
  const saveRoles = () => {
    const names = roleNames
    if (new Set(names).size !== names.length) return setRoleError('Role names must be unique.')
    const renamed = new Map(
      roleRows.flatMap(({ from }, index) => (from === null ? [] : [[from, names[index] ?? '']])),
    )
    const groupsAfter = saved.groups.map((group) => ({
      ...group,
      roles: Object.fromEntries(
        Object.entries(group.roles).flatMap(([role, profile]) => {
          const name = renamed.get(role)
          return name === undefined ? [] : [[name, profile]]
        }),
      ),
    }))
    void save({ roles: names, groups: groupsAfter }, setRoleError)
  }

  const groupsDirty = JSON.stringify(groups) !== JSON.stringify(toDraft(saved.groups))
  const setGroup = (index: number, next: GroupDraft) =>
    setGroups(groups.map((group, i) => (i === index ? next : group)))
  const groupNames = withDefaults(
    groups.map(({ name }) => name),
    'group-',
  )
  const saveGroups = () => {
    const names = groupNames
    if (new Set(names).size !== names.length) return setGroupError('Group names must be unique.')
    if (groups.some(({ rows }) => rows.some(({ role, profile }) => role === '' || profile === '')))
      return setGroupError('Pick a role and a profile in every row, or remove the row.')
    void save(
      {
        roles: saved.roles,
        groups: groups.map(({ rows }, index) => ({
          group_name: names[index] ?? '',
          roles: Object.fromEntries(rows.map(({ role, profile }) => [role, profile])),
        })),
      },
      setGroupError,
    )
  }

  const removeButton = (label: string, onClick: () => void) => (
    <button
      type="button"
      className="wn-btn wn-btn-icon text-fg-dim hover:text-red-ink"
      aria-label={label}
      title={label}
      onClick={onClick}
    >
      <Icon name="close" size={14} />
    </button>
  )

  return (
    <>
      <section className="wn-section" aria-label="Roles">
        <div className="flex items-center justify-between gap-2">
          <h2 className="wn-section-label">Roles</h2>
          <button
            type="button"
            className="wn-btn wn-btn-primary"
            disabled={busy || !rolesDirty}
            onClick={saveRoles}
          >
            Save roles
          </button>
        </div>
        {roleError !== null && (
          <p role="alert" className="text-sm text-red-ink">
            {roleError}
          </p>
        )}
        <div className="wn-list grid max-w-md gap-2 p-3.5">
          {roleRows.map((row, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: role names are edited in place
            <div key={index} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2">
              <input
                className="wn-input"
                ref={focusIfNew(`role-${index}`)}
                aria-label={`Role ${index + 1}`}
                placeholder={roleNames[index]}
                value={row.name}
                onChange={(event) =>
                  setRoleRows(
                    roleRows.map((entry, i) =>
                      i === index ? { ...entry, name: event.target.value } : entry,
                    ),
                  )
                }
              />
              {removeButton(`Remove role ${row.name || index + 1}`, () =>
                setRoleRows(roleRows.filter((_, i) => i !== index)),
              )}
            </div>
          ))}
          <button
            type="button"
            className="wn-btn justify-self-start"
            onClick={() => {
              focusKey.current = `role-${roleRows.length}`
              setRoleRows([...roleRows, { from: null, name: '' }])
            }}
          >
            Add role
          </button>
        </div>
      </section>

      <section className="wn-section" aria-label="Profile groups">
        <div className="flex items-center justify-between gap-2">
          <h2 className="wn-section-label">Profile groups</h2>
          <button
            type="button"
            className="wn-btn wn-btn-primary"
            disabled={busy || !groupsDirty}
            onClick={saveGroups}
          >
            Save groups
          </button>
        </div>
        <p className="text-sm text-fg-muted">
          Agent steps run on the profile mapped to their role. A workflow cannot start until every
          Agent step has a role.
        </p>
        {groupError !== null && (
          <p role="alert" className="text-sm text-red-ink">
            {groupError}
          </p>
        )}
        {groups.map((group, index) => (
          <fieldset
            // biome-ignore lint/suspicious/noArrayIndexKey: group names are edited in place
            key={index}
            aria-label={`Group ${index + 1}`}
            className="wn-list grid gap-3 p-3.5"
          >
            <div className="flex items-center justify-between gap-2">
              <input
                className="wn-input max-w-64 font-mono"
                aria-label="Name"
                placeholder={groupNames[index]}
                value={group.name}
                onChange={(event) => setGroup(index, { ...group, name: event.target.value })}
              />
              <button
                type="button"
                className="wn-btn wn-btn-danger"
                aria-label={`Delete group ${group.name || index + 1}`}
                onClick={() => setGroups(groups.filter((_, i) => i !== index))}
              >
                Delete
              </button>
            </div>
            <div className="grid grid-cols-[minmax(0,12rem)_minmax(0,1fr)_auto] items-center gap-2">
              <span className="wn-field-label">Role</span>
              <span className="wn-field-label col-span-2">Profile</span>
              {group.rows.map((row, rowIndex) => {
                const setRow = (next: GroupDraft['rows'][number]) =>
                  setGroup(index, {
                    ...group,
                    rows: group.rows.map((entry, i) => (i === rowIndex ? next : entry)),
                  })
                const taken = new Set(
                  group.rows.filter((_, i) => i !== rowIndex).map(({ role }) => role),
                )
                return (
                  // biome-ignore lint/suspicious/noArrayIndexKey: rows are edited in place
                  <div key={rowIndex} className="contents">
                    <select
                      className="wn-input"
                      ref={focusIfNew(`group-${index}-${rowIndex}`)}
                      aria-label={`Row ${rowIndex + 1} role`}
                      value={row.role}
                      onChange={(event) => setRow({ ...row, role: event.target.value })}
                    >
                      <option value="" disabled>
                        Pick role
                      </option>
                      {row.role !== '' && !saved.roles.includes(row.role) && (
                        <option value={row.role}>{row.role} (missing)</option>
                      )}
                      {saved.roles
                        .filter((role) => !taken.has(role))
                        .map((role) => (
                          <option key={role} value={role}>
                            {role}
                          </option>
                        ))}
                    </select>
                    <select
                      className="wn-input"
                      aria-label={`Row ${rowIndex + 1} profile`}
                      value={row.profile}
                      onChange={(event) => setRow({ ...row, profile: event.target.value })}
                    >
                      <option value="" disabled>
                        Pick profile
                      </option>
                      {row.profile !== '' &&
                        !profiles.some(({ profile_name }) => profile_name === row.profile) && (
                          <option value={row.profile}>{row.profile} (missing)</option>
                        )}
                      {profiles.map(({ profile_name, harness, model }) => (
                        <option key={profile_name} value={profile_name}>
                          {profile_name} ({harness}, {model})
                        </option>
                      ))}
                    </select>
                    {removeButton(`Remove row ${rowIndex + 1}`, () =>
                      setGroup(index, {
                        ...group,
                        rows: group.rows.filter((_, i) => i !== rowIndex),
                      }),
                    )}
                  </div>
                )
              })}
              <button
                type="button"
                className="wn-btn col-start-1 justify-self-start"
                disabled={group.rows.length >= saved.roles.length}
                onClick={() => {
                  focusKey.current = `group-${index}-${group.rows.length}`
                  setGroup(index, { ...group, rows: [...group.rows, { role: '', profile: '' }] })
                }}
              >
                Add role
              </button>
            </div>
          </fieldset>
        ))}
        <button
          type="button"
          className="wn-btn self-start"
          onClick={() => setGroups([...groups, { name: '', rows: [{ role: '', profile: '' }] }])}
        >
          Add group
        </button>
      </section>
    </>
  )
}
