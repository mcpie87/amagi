import { resolve } from 'node:path'
import { copyAttachment, fmtBytes, listAttachments, removeAttachment } from '@amagi/core'
import { defineCommand } from 'citty'
import { bold, dim } from '../format.ts'
import { currentRepo } from '../repo.ts'

export const attachCommand = defineCommand({
  meta: {
    name: 'attach',
    description:
      "Attach reference files or directories to a task; runs copy them into the task's worktree but never commit them. With no paths, lists the attachments",
  },
  args: {
    task: { type: 'positional', description: 'Task id', required: true },
    remove: { type: 'string', description: 'Remove the attachment with this name' },
  },
  run({ args }) {
    const { root, store } = currentRepo()
    store.close()
    if (args.remove !== undefined && !removeAttachment(root, args.task, args.remove)) {
      throw new Error(`no attachment ${args.remove} on ${args.task}`)
    }
    for (const path of args._.slice(1)) copyAttachment(root, args.task, resolve(path))
    const attachments = listAttachments(root, args.task)
    if (attachments.length === 0) {
      console.log(dim(`${args.task} has no attachments`))
      return
    }
    for (const attachment of attachments) {
      console.log(
        `${bold(attachment.directory ? `${attachment.name}/` : attachment.name)}  ${dim(fmtBytes(attachment.bytes))}`,
      )
    }
  },
})
