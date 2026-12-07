import { Database } from 'bun:sqlite'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { hostStateHome, stateHome } from './paths.ts'

/** An expired active lease remains exclusive until the node proves it stopped. */
export function nodeHoldsSeat(seat: string): boolean {
  const roots = new Set([stateHome(), hostStateHome()])
  for (const root of roots) {
    const path = join(root, 'amagi', 'nodes.db')
    if (!existsSync(path)) continue
    using db = new Database(path, { readonly: true })
    if (!db.query("select 1 from sqlite_schema where name = 'node_leases'").get()) continue
    if (
      db
        .query(`
      select 1 from node_leases where seat_key = ?
        and (state in ('active', 'quarantined') or (state = 'offered' and expires_at > ?))
      limit 1
    `)
        .get(seat, Date.now())
    )
      return true
  }
  return false
}
