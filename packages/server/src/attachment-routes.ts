import {
  addAttachment,
  attachmentFile,
  errMsg,
  listAttachments,
  removeAttachment,
  type Workspace,
  type Workspaces,
} from '@amagi/core'
import { Hono } from 'hono'
import { resolveWorkspace, valid } from './route-utils.ts'
import { AttachmentParam, RepoTaskIdParam } from './schemas.ts'

/** Stored attachments plus the paths the issue declares, copied in when a run starts. */
async function attachmentsView(ws: Workspace, id: string) {
  let declared: string[] = []
  try {
    declared = (await ws.tracker.get(id))?.attachments ?? []
  } catch {}
  return { attachments: listAttachments(ws.root, id), declared }
}

/**
 * Reference files the operator attaches to a task. They live in amagi's state
 * dir, not the repository; the runner copies them into the task's worktree.
 */
export function createAttachmentRoutes(workspaces: Workspaces) {
  return new Hono()
    .get('/api/repos/:repo/tasks/:id/attachments', valid('param', RepoTaskIdParam), async (c) => {
      const { repo, id } = c.req.valid('param')
      return c.json(await attachmentsView(resolveWorkspace(workspaces, repo), id))
    })

    .post('/api/repos/:repo/tasks/:id/attachments', valid('param', RepoTaskIdParam), async (c) => {
      const { repo, id } = c.req.valid('param')
      const ws = resolveWorkspace(workspaces, repo)
      const body = await c.req.parseBody({ all: true })
      const files = [body.file].flat().filter((value): value is File => value instanceof File)
      if (files.length === 0) return c.json({ error: 'no file in the upload' }, 400)
      try {
        for (const file of files) {
          addAttachment(ws.root, id, file.name, new Uint8Array(await file.arrayBuffer()))
        }
      } catch (err) {
        return c.json({ error: errMsg(err) }, 400)
      }
      return c.json(await attachmentsView(ws, id))
    })

    .get('/api/repos/:repo/tasks/:id/attachments/:name', valid('param', AttachmentParam), (c) => {
      const { repo, id, name } = c.req.valid('param')
      const ws = resolveWorkspace(workspaces, repo)
      let file: string | null
      try {
        file = attachmentFile(ws.root, id, name)
      } catch (err) {
        return c.json({ error: errMsg(err) }, 400)
      }
      if (file === null) return c.json({ error: `no attachment ${name} on ${id}` }, 404)
      // A download, never rendered: an attached HTML page would otherwise run
      // with the dashboard's origin and session.
      return new Response(Bun.file(file), {
        headers: {
          'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
          'X-Content-Type-Options': 'nosniff',
        },
      })
    })

    .delete(
      '/api/repos/:repo/tasks/:id/attachments/:name',
      valid('param', AttachmentParam),
      async (c) => {
        const { repo, id, name } = c.req.valid('param')
        const ws = resolveWorkspace(workspaces, repo)
        let removed: boolean
        try {
          removed = removeAttachment(ws.root, id, name)
        } catch (err) {
          return c.json({ error: errMsg(err) }, 400)
        }
        if (!removed) return c.json({ error: `no attachment ${name} on ${id}` }, 404)
        return c.json(await attachmentsView(ws, id))
      },
    )
}
