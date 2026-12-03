import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  addAttachment,
  listAttachments,
  materializeAttachments,
  parseDeclaredAttachments,
  removeAttachment,
  snapshotDeclaredAttachments,
  worktreeAttachments,
} from './attachments.ts'
import { exec, execOk } from './exec.ts'

let root: string
let repo: string
let previousStateHome: string | undefined

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'amagi-attachments-'))
  repo = join(root, 'repo')
  mkdirSync(repo)
  previousStateHome = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = join(root, 'state')
  await execOk(exec, ['git', 'init', '-q', '-b', 'main', '.'], { cwd: repo })
})

afterEach(() => {
  if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME
  else process.env.XDG_STATE_HOME = previousStateHome
  rmSync(root, { recursive: true, force: true })
})

describe('parseDeclaredAttachments', () => {
  test('reads a JSON array, a JSON array stored as a string, and a comma list', () => {
    expect(parseDeclaredAttachments(['docs/a.html', ' docs/b '])).toEqual(['docs/a.html', 'docs/b'])
    expect(parseDeclaredAttachments('["docs/a.html"]')).toEqual(['docs/a.html'])
    expect(parseDeclaredAttachments('docs/a.html, docs/b\ndocs/c,')).toEqual([
      'docs/a.html',
      'docs/b',
      'docs/c',
    ])
  })
})

describe('snapshotDeclaredAttachments', () => {
  test('refuses paths that leave the main checkout, also through a symlink', () => {
    writeFileSync(join(root, 'secret'), 'token\n')
    symlinkSync(join(root, 'secret'), join(repo, 'link'))
    expect(() => snapshotDeclaredAttachments(repo, 't-1', ['../secret'])).toThrow(/outside/)
    expect(() => snapshotDeclaredAttachments(repo, 't-1', ['link'])).toThrow(/outside/)
    expect(() => snapshotDeclaredAttachments(repo, 't-1', ['.git/config'])).toThrow(/\.git/)
    expect(listAttachments(repo, 't-1')).toEqual([])
  })

  test('copies nothing when one declared path is missing', () => {
    writeFileSync(join(repo, 'mock.html'), '<p>v14</p>\n')
    expect(() => snapshotDeclaredAttachments(repo, 't-1', ['mock.html', 'gone.html'])).toThrow(
      /gone\.html/,
    )
    expect(listAttachments(repo, 't-1')).toEqual([])
  })

  test('copies a directory recursively and refreshes it on the next claim', () => {
    mkdirSync(join(repo, 'docs', 'mocks'), { recursive: true })
    writeFileSync(join(repo, 'docs', 'mocks', 'v1.html'), 'one')
    snapshotDeclaredAttachments(repo, 't-1', ['docs/mocks'])
    writeFileSync(join(repo, 'docs', 'mocks', 'v2.html'), 'two!')
    snapshotDeclaredAttachments(repo, 't-1', ['docs/mocks'])
    expect(listAttachments(repo, 't-1')).toEqual([{ name: 'mocks', bytes: 7, directory: true }])
  })
})

describe('materializeAttachments', () => {
  test('mirrors the stored set into an excluded worktree dir, dropping removed attachments', async () => {
    addAttachment(repo, 't-1', 'a.html', new TextEncoder().encode('a'))
    addAttachment(repo, 't-1', 'b.html', new TextEncoder().encode('b'))
    expect(await materializeAttachments(exec, repo, repo, 't-1')).toEqual([
      '.amagi-attachments/a.html',
      '.amagi-attachments/b.html',
    ])
    removeAttachment(repo, 't-1', 'a.html')
    await materializeAttachments(exec, repo, repo, 't-1')

    expect(worktreeAttachments(repo)).toEqual(['.amagi-attachments/b.html'])
    expect(await execOk(exec, ['git', 'status', '--porcelain'], { cwd: repo })).toBe('')
    const excludes = readFileSync(join(repo, '.git', 'info', 'exclude'), 'utf8').split('\n')
    expect(excludes.filter((line) => line === '/.amagi-attachments/')).toHaveLength(1)
  })
})

test('attachment names cannot address paths outside the task dir', () => {
  expect(() => addAttachment(repo, 't-1', '../escape', new Uint8Array())).toThrow(/invalid/)
  expect(() => removeAttachment(repo, '..', 'x')).toThrow(/invalid/)
})
