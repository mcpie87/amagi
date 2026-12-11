import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { exec, execOk } from './exec.ts'
import { createCommitBundle, NodeCheckout } from './node-checkout.ts'

let root: string
let base: string
let source: Uint8Array
const signal = new AbortController().signal

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'amagi-checkout-'))
  const repo = join(root, 'repo')
  mkdirSync(repo)
  await execOk(exec, ['git', 'init', '-q', '-b', 'main'], { cwd: repo })
  writeFileSync(join(repo, 'a.txt'), 'base\n')
  writeFileSync(join(repo, 'gone.txt'), 'base\n')
  await execOk(exec, ['git', 'add', '.'], { cwd: repo })
  await execOk(
    exec,
    ['git', '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base'],
    {
      cwd: repo,
    },
  )
  base = (await execOk(exec, ['git', 'rev-parse', 'HEAD'], { cwd: repo })).trim()
  source = await createCommitBundle(repo, base)
})

afterEach(() => rmSync(root, { recursive: true, force: true }))

const checkout = async (name: string) => {
  const directory = join(root, name)
  mkdirSync(directory)
  const node = new NodeCheckout(directory, base)
  await node.prepareFromBundle(source, 'amagi/T-1', signal)
  return node
}

test('snapshots chain incremental bundles that restore the worktree on another checkout', async () => {
  const first = await checkout('first')
  writeFileSync(join(first.cwd, 'a.txt'), 'one\n')
  const one = await first.wip(signal)
  expect(one).not.toBeNull()
  one?.sent()
  expect(await first.wip(signal)).toBeNull()

  await first.checkpoint('step', signal)
  writeFileSync(join(first.cwd, 'new.txt'), 'two\n')
  rmSync(join(first.cwd, 'gone.txt'))
  const two = await first.wip(signal)
  two?.sent()

  const second = await checkout('second')
  if (one === null || two === null) throw new Error('expected bundles')
  await second.restore([one.bundle, two.bundle], signal)
  expect(readFileSync(join(second.cwd, 'a.txt'), 'utf8')).toBe('one\n')
  expect(readFileSync(join(second.cwd, 'new.txt'), 'utf8')).toBe('two\n')
  expect(existsSync(join(second.cwd, 'gone.txt'))).toBe(false)
  // The checkpoint commit stays HEAD, so only the post-checkpoint edits show as changes.
  expect(await second.status(signal)).toBe('D\tgone.txt\nA\tnew.txt\n')
  expect(await second.wip(signal)).toBeNull()
})
