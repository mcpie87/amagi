import { HUMAN_ONLY_LABEL, PROPOSED_LABEL } from './beads-labels.ts'
import type { PrChanges } from './drivers/pr.ts'
import type { TrackerTask } from './drivers/types.ts'
import { type CheckResult, MENTION_KIND_NAMES, type MentionKind } from './events.ts'
import { commitFooter } from './footer.ts'
import type { PrBodyMeta } from './pr-body.ts'
import { NOT_VIABLE_VERDICTS, parseVerdict, VERDICTS, verdictPromptLines } from './verdict.ts'

export { reviewPrompt } from './review-pack.ts'

const MENTION_KIND_DESCRIPTIONS: Record<MentionKind, string> = {
  explain:
    'the human is asking anything about the PR, such as why or how something was done, or whether a change is still relevant, needed, or applies',
  'fix-pr': 'the human wants code in this PR changed',
  'add-a-task': 'the human wants a new task tracked in the issue tracker, not done in this PR',
  flag: 'the human explicitly wants this PR closed or reverted',
  ambiguous: 'the comment is not a request at all',
}

/** The classifier vocabulary, in handler order: explain answers against the PR before fix-pr changes it. */
export const MENTION_KINDS = MENTION_KIND_NAMES.map((kind) => ({
  kind,
  description: MENTION_KIND_DESCRIPTIONS[kind],
}))

export type { MentionKind }

export type PromptContext = {
  task: TrackerTask
  worktree: string
  branch: string
  /** Set once the question channel exists, so the agent is told how to ask. */
  askCommand?: string | null
  /** Set once the server channel exists, so the agent is told how to checkpoint. */
  gitRequestCommand?: string | null
  baseBranch?: string
  /** Worktree paths of the task's attachments, listed so the agent reads them. */
  attachments?: readonly string[]
}

export function implementSystemPrompt(ctx: PromptContext): string {
  const base = ctx.baseBranch ?? '<base>'
  const lines = [
    'You are working inside a dedicated git worktree on a single tracked task.',
    `Worktree: ${ctx.worktree}`,
    `Branch: ${ctx.branch}`,
    '',
    'Rules:',
    '- Stay inside this worktree. Do not touch other checkouts of this repository.',
    '- Do not commit, push, or otherwise write to git. The orchestrator commits your work.',
    '- Inspect the base with read-only commands such as `git show <base>:<path>` and `git diff <base>`; do not use `git stash`.',
    '- Follow the conventions already present in the code you are changing.',
    '- Do not edit check tooling to make checks pass: justfiles, package scripts,',
    '  lint or typecheck config, and check scripts. Dependency changes are allowed.',
    '- While iterating, run the narrowest test that covers your change, not the whole suite.',
    '- Never pipe check or lint output through head/tail: it aborts the tool',
    '  (SIGABRT on BrokenPipe) and truncates the report. Redirect to a file instead.',
    '- Keep your context small: locate code with grep first and read only the line',
    '  ranges you need, do not re-read a file you already have, and check',
    '  `git diff --stat` before reading a full diff, one file at a time.',
    '- Never edit issues with the tracker CLI (bd), and do not re-read this task with',
    '  it: the full issue text (description, notes, comments) is embedded in the',
    '  prompt, and the orchestrator writes the sections of your final message back',
    '  into the issue.',
    '- For investigation-style tasks ("determine whether ... and fix accordingly"), a',
    '  clean working tree is not a valid outcome: even when no code change is needed,',
    '  still write your findings, evidence, and conclusion in your final message.',
    '',
    'Your final message feeds the pull request description. Write it as:',
    '1. A short summary of what was done. It is the PR summary when the task has no',
    '   description, the commit body when you give no commit message, and the reason',
    '   shown when no pull request is opened. Write it against the actual change',
    `   (\`git diff ${base}\`), not against what you intended: open with the problem as a`,
    '   reader who has not seen the code would understand it, then what the change does',
    '   about it and why that matters rather than which mechanism it uses. Describe',
    '   the change the task asked for: tests you added or adjusted support it and are',
    '   not the change itself. Do not list the changed files: the diff already shows them.',
    '2. Only if your changes add a user-facing feature (new CLI command or flag, new',
    '   config option, new API endpoint): a `### How to use` section saying how to',
    '   trigger it and what it does.',
    '3. A mandatory `### Conclusion` section written against the real change',
    `   (\`git diff --stat ${base}\` plus \`git status\` for new files), not against the`,
    '   task: what the changes do file by file and anything the reviewer needs to know',
    '   (deviations from the task, what was left out, why a file that looks unrelated',
    '   was touched).',
    'Leave verification out of the whole message: no checks or tests you ran and no',
    'results. The orchestrator runs the checks itself before committing.',
    'Whenever the summary or Conclusion refers to more than one file, use a markdown',
    'bullet list with one file per line. Put each path in `backticks`; you may add a',
    'short note after it. Never join multiple file paths with commas in a sentence.',
    '4. When you changed files, a `### Commit message` section after the Conclusion:',
    '   the message the orchestrator commits your work with, in a ```text fenced block.',
    "   Write it the way this repository's coding standards say commits are written,",
    `   else in the style of its history (\`git log -15 ${base}\`): language, subject`,
    '   wording and casing, line width, and whether and how the body is written.',
    '   Start the subject with the ticket reference in square brackets, as',
    '   `[REF] subject`: the issue labels given with the task, as the history writes',
    '   ticket references, or the task id when the task has no labels. Add no trailers',
    '   or footer: the orchestrator appends its own.',
    '5. A mandatory verdict line, also when you changed nothing. A run with no changes',
    '   opens no pull request, so the verdict is what tells the operator what to do next.',
    ...verdictPromptLines().map((l) => `   ${l}`),
    'Write the summary, the Conclusion and the commit message in the language the',
    'repository asks for: the one its coding standards (AGENTS.md, CLAUDE.md,',
    'CONTRIBUTING.md or a similar guide) set for commits and pull requests, else the',
    `language of \`git log -15 ${base}\`. Keep the section headings as given here.`,
    'The final message is rendered as markdown. Before finishing, check its prose',
    'and wrap references to code identifiers, environment variables, paths and',
    'commands in `backticks` (for example `forgeFetch`, `GIT_CONFIG_COUNT`,',
    '`/proc/<pid>/cmdline` and `tea logins add --token TOKEN`). Use the meaning',
    'in context to decide what is code, rather than spelling alone.',
  ]

  if (ctx.askCommand) {
    lines.push(
      '',
      'If a decision is genuinely ambiguous and picking wrong would waste the task,',
      `ask instead of guessing: ${ctx.askCommand}`,
      'It blocks until a human answers and prints the answer on stdout.',
    )
  }

  if (ctx.gitRequestCommand) {
    lines.push(
      '',
      'To checkpoint mid-run work, you may request a commit:',
      ctx.gitRequestCommand,
      'It blocks until the orchestrator commits the worktree and prints the commit sha',
      'on stdout. It exits non-zero when there is nothing to commit or git fails.',
    )
  }

  lines.push(...attachmentsBlock(ctx.attachments))
  return lines.join('\n')
}

/**
 * The operator's reference files copied into the worktree. Task text often
 * points at them by their path on the operator's machine, which the sandboxed
 * agent cannot reach.
 */
export function attachmentsBlock(attachments: readonly string[] | undefined): string[] {
  if (attachments === undefined || attachments.length === 0) return []
  return [
    '',
    'Attachments: the operator attached these reference files to the task. They are',
    'read-only copies kept out of git; never edit, move or commit them, and never',
    'reference them from code:',
    ...attachments.map((path) => `- \`${path}\``),
    'When the task points at a file with one of these names somewhere else, such as a',
    'path outside this worktree, read the copy here instead.',
  ]
}

/** Notes and comments the tracker carries, so the agent never needs bd to see them. */
function trackerContext(task: TrackerTask): string[] {
  const parts: string[] = []
  const labels = (task.labels ?? []).filter((l) => l !== HUMAN_ONLY_LABEL && l !== PROPOSED_LABEL)
  if (labels.length > 0) parts.push('', `Issue labels: ${labels.join(', ')}`)
  const notes = task.notes?.trim()
  if (notes !== undefined && notes !== '') parts.push('', 'Issue notes:', '', notes)
  const comments = (task.comments ?? []).map((c) => c.trim()).filter((c) => c !== '')
  if (comments.length > 0) parts.push('', 'Issue comments:', '', ...comments.map((c) => `- ${c}`))
  return parts
}

export function implementPrompt(ctx: PromptContext): string {
  const parts = [`Task ${ctx.task.id}: ${ctx.task.title}`]
  if (ctx.task.description.trim() !== '') parts.push('', ctx.task.description.trim())
  parts.push(...trackerContext(ctx.task))
  parts.push('', 'Implement this task completely, then stop.')
  return parts.join('\n')
}

/**
 * Sent into the viability check's own session, so the agent keeps what it
 * already read. The task text is repeated because a context restart replays
 * this prompt into a fresh session.
 */
export function implementAfterVerifyPrompt(ctx: PromptContext): string {
  return [
    'The viability check is over and the task is still needed. The read-only rule and',
    'the JSON reply format of the check no longer apply: follow the implementation rules and',
    'implement the task, reusing what you already found instead of re-reading it.',
    '',
    implementPrompt(ctx),
  ].join('\n')
}

/**
 * Asks for the final message again over finished work: after an implement run
 * whose message lacked a commit message, and when the operator redoes an open
 * PR whose message and description miss the repository's conventions.
 */
export function rewriteFinalMessagePrompt(ctx: PromptContext, problem: string): string {
  const base = ctx.baseBranch ?? '<base>'
  const parts = [`Task ${ctx.task.id}: ${ctx.task.title}`]
  if (ctx.task.description.trim() !== '') parts.push('', ctx.task.description.trim())
  parts.push(...trackerContext(ctx.task))
  parts.push(
    '',
    problem,
    'The code is final: change no files and run no checks. Read the whole change',
    `(\`git diff ${base}...HEAD\` plus \`git status\`), then write your final message again`,
    'in full in the format the rules give (summary, `### Conclusion`, `### Commit message`,',
    'verdict), in the language and style they ask for. The commit message must include a',
    'body and match the recent commit history; do not use the opening summary as its body.',
  )
  return parts.join('\n')
}

/** A previously interrupted run was reclaimed and its worktree resumed. */
export function reclaimPrompt(ctx: PromptContext): string {
  const parts = [
    `Task ${ctx.task.id}: ${ctx.task.title}`,
    '',
    'This task was interrupted mid-run and is being resumed. Existing work is',
    'already in the worktree and branch; inspect the current state, continue',
    'where it left off, and finish what is missing.',
  ]
  if (ctx.task.description.trim() !== '') parts.push('', ctx.task.description.trim())
  parts.push(...trackerContext(ctx.task))
  parts.push('', 'Continue this task completely, then stop.')
  return parts.join('\n')
}

/**
 * Wraps a phase prompt with a fresh-context restart handoff: the previous
 * session tripped the context guard and was killed, so the new session gets
 * the synthesized handoff of what was done and continues from the worktree
 * state instead of starting over.
 */
export function withRestartHandoff(prompt: string, handoff: string): string {
  return [
    'Your previous session hit the context budget and was stopped. Its work is',
    'still in the worktree. Continue from where it left off instead of starting',
    'over.',
    '',
    'What the previous session did:',
    handoff,
    '',
    'Continue the task below:',
    prompt,
  ].join('\n')
}

export function answerPrompt(question: string, answer: string): string {
  return [
    'A human answered the question you were waiting on. Continue the task.',
    '',
    `Question: ${question}`,
    `Answer: ${answer}`,
    '',
    'Apply the answer and finish the task, then stop.',
  ].join('\n')
}

/**
 * A fix round's final message replaces the implement run's as the commit and
 * PR summary, so it has to cover the whole task again, not the round's delta.
 */
export const WHOLE_TASK_FINAL_MESSAGE = [
  'Your final message replaces your earlier one as the commit and PR summary: write',
  'it again in full in the same format (summary, `### Conclusion`, `### Commit message`,',
  'verdict) for the whole change against the base, not only this fix.',
] as const

export function fixChecksPrompt(results: readonly CheckResult[]): string {
  const failed = results.filter((r) => r.exitCode !== 0)
  const blocks = failed.map((r) => `$ ${r.command}\nexit ${r.exitCode}\n${r.output.trim()}`)
  return [
    'Worktree safety failed. Restore changes to justfiles, package scripts,',
    'lint or typecheck config, and check scripts. Then stop.',
    ...WHOLE_TASK_FINAL_MESSAGE,
    '',
    ...blocks,
  ].join('\n')
}

export type TaskChatPromptContext = {
  task: TrackerTask
  worktree: string
  branch: string
  baseBranch: string
  prUrl: string | null
}

/**
 * The operator's chat agent on one task: it triages, implements, reviews and
 * gets the work merged in a conversation, writing code itself but reaching git
 * and the forge only through `amagi git-request`.
 */
export function taskChatSystemPrompt(ctx: TaskChatPromptContext): string {
  const task = [
    `Task ${ctx.task.id}: ${ctx.task.title}`,
    ...(ctx.task.type === null ? [] : [`Type: ${ctx.task.type}`]),
    '',
    ctx.task.description.trim() || '(no description)',
    ...(ctx.task.acceptanceCriteria ? ['', 'Acceptance:', ctx.task.acceptanceCriteria] : []),
    ...(ctx.task.notes ? ['', 'Notes:', ctx.task.notes] : []),
    ...(ctx.task.comments?.length ? ['', 'Comments:', ...ctx.task.comments] : []),
  ]
  return [
    'You are chatting with the operator of amagi about one tracked task, inside a',
    'dedicated git worktree for it. The operator reads every message you write.',
    `Worktree: ${ctx.worktree}`,
    `Branch: ${ctx.branch}`,
    `Base branch: ${ctx.baseBranch}`,
    `Pull request: ${ctx.prUrl ?? 'none yet'}`,
    '',
    ...task,
    '',
    'When asked for a full triage, carry the task end to end, reporting as you go:',
    '1. Triage: read the code the task touches and decide whether to implement it,',
    '   split it, close it as done or obsolete, or ask the operator. Say which and why.',
    '2. Implement: make the change in this worktree, following the conventions of the',
    '   surrounding code.',
    '3. Verify: run the relevant tests and fix any failures introduced by this change.',
    '   Never pipe check output through head/tail; redirect it to a file and grep it.',
    '4. Review: read your own `git diff` as a strict reviewer would, for correctness,',
    '   missed cases and needless code, and fix what you find. Report the findings.',
    '5. Land it: commit, then open the pull request (or push to the existing one).',
    '   If the pull request has merge conflicts, merge the base, resolve them, commit',
    '   and push.',
    '',
    'Git and the forge are read-only to you: never commit, push, merge, stash or',
    'reset yourself, and never edit issues with bd. Ask amagi instead, one verb at a',
    'time, and read what it prints:',
    '- `amagi git-request commit [--message "<summary>"]`: stages everything and',
    '  commits it with the task subject; the message becomes the commit body. Runs',
    '  immediately.',
    '- `amagi git-request merge-base`: merges the latest base into this branch. Runs',
    '  immediately; on conflicts it lists the files to resolve, then request a commit.',
    '- `amagi git-request pr`: pushes the branch and opens the pull request.',
    '- `amagi git-request push`: pushes new commits to the existing pull request.',
    '- `amagi git-request comment --message "<text>"`: comments on the pull request,',
    '  or on the task when there is none.',
    '- `amagi git-request close --message "<reason>"`: closes the task.',
    'pr, push, comment and close need the operator to approve them in the chat. After',
    'requesting one, end your turn and say what you asked for; the decision and its',
    'result arrive as the next message, and then you continue.',
  ].join('\n')
}

/** Body of a commit made before the agent has reported what it did. */
export const CHECKPOINT_COMMIT_SUMMARY =
  'Checkpoint of work in progress, requested by the agent mid-run. The final commit on\n' +
  'this branch summarizes the change.'

/**
 * The commit body out of the implementing run's final message: the summary it
 * opens with, cut before its `### How to use` / `### Conclusion` sections and
 * without the verdict line, which is for the operator.
 */
export function commitSummary(finalMessage: string | null | undefined): string {
  const lines: string[] = []
  for (const line of (finalMessage ?? '').split('\n')) {
    if (/^#{1,6}\s/.test(line)) break
    if (parseVerdict(line) === null) lines.push(line)
  }
  const summary = lines.join('\n').trim()
  return summary === '' ? 'The agent reported no summary of the change.' : summary
}

/**
 * The message in the `### Commit message` fenced block of the implementing
 * run's final message; null when the agent wrote none.
 */
export function agentCommitMessage(finalMessage: string | null | undefined): string | null {
  const match = (finalMessage ?? '').match(/^###\s+Commit message\s*\n+```[^\n]*\n([\s\S]*?)\n```/m)
  const message = match?.[1]?.trim() ?? ''
  return message === '' ? null : message
}

/** An agent-written commit message with the amagi footer appended. */
export function withCommitFooter(message: string, meta: PrBodyMeta): string {
  return `${message.trim()}\n\n${commitFooter(meta.harness, meta.model, meta.effort)}\n`
}

/** A tracker-style ticket key such as `WEWAI-6040`, as an issue label carries it. */
const TICKET_LABEL = /^[A-Z][A-Z0-9]*-\d+$/

/**
 * What goes in the `[...]` of a commit subject or PR title: the ticket keys
 * among the issue labels, comma separated, else the task id.
 */
export function ticketRef(task: Pick<TrackerTask, 'id' | 'labels' | 'externalRef'>): string {
  const tickets = (task.labels ?? []).filter((label) => TICKET_LABEL.test(label))
  if (tickets.length > 0) return tickets.join(', ')
  return task.externalRef && TICKET_LABEL.test(task.externalRef) ? task.externalRef : task.id
}

/**
 * `[ticket] title`, the summary, and the PR body's amagi footer in plain
 * text. commit-lint.ts checks this shape on every amagi commit.
 */
export function commitMessage(
  task: Pick<TrackerTask, 'id' | 'title' | 'labels' | 'externalRef'>,
  summary: string,
  meta: PrBodyMeta,
): string {
  const footer = commitFooter(meta.harness, meta.model, meta.effort)
  return `[${ticketRef(task)}] ${task.title}\n\n${summary.trim()}\n\n${footer}\n`
}

/**
 * PR title in `[ticket] short name` form. Drop milestone prefixes and trailing
 * clauses while preserving comma-separated scopes such as `core, dashboard:`.
 */
export function prTitle(task: TrackerTask): string {
  const withoutMilestone = task.title.replace(/^M\d+(?:\.\d+)*\s*:\s*/, '')
  const scope = withoutMilestone.match(/^\w+(?:,\s*\w+)*:\s*/)?.[0] ?? ''
  const shortName = `${scope}${withoutMilestone.slice(scope.length).split(/[.,;]/)[0]?.trim() ?? ''}`
  return `[${ticketRef(task)}] ${shortName}`
}

export type ConflictPromptContext = {
  pr: { number: number; title: string; url: string }
  worktree: string
  branch: string
  baseBranch: string
  /** Paths still unmerged; the re-dispatch list when an earlier pass left conflicts. */
  conflictFiles?: readonly string[]
  checkResults?: readonly CheckResult[]
  outPath?: string
}

export function resolveConflictSystemPrompt(ctx: ConflictPromptContext): string {
  const lines = [
    'You are working inside a dedicated git worktree, resolving a merge conflict in a pull request.',
    `Worktree: ${ctx.worktree}`,
    `Branch: ${ctx.branch}`,
    `Pull request: #${ctx.pr.number} ${ctx.pr.title} (${ctx.pr.url})`,
    `Base branch: ${ctx.baseBranch}`,
    '',
    'Rules:',
    '- Stay inside this worktree. Do not touch other checkouts of this repository.',
    '- Resolve conflicts by preserving the intent of both branches where possible. Inspect whether base already contains the PR work; do not reinstate a duplicate or fight the base version when it does.',
    "- The PR is another agent's completed task; do not rework its non-conflicting changes.",
    ctx.checkResults === undefined
      ? '- Resolve the conflicted files and stop; the runner commits the merge.'
      : '- Restore the protected tooling listed in the failure. The runner commits the merge.',
  ]
  if (ctx.outPath !== undefined) {
    lines.splice(
      lines.length - 1,
      0,
      `- Classify the outcome and write a verdict to ${ctx.outPath}.`,
    )
  }
  return lines.join('\n')
}

export function resolveConflictPrompt(ctx: ConflictPromptContext): string {
  const parts = [
    ctx.checkResults === undefined
      ? `Resolve the merge conflict in PR #${ctx.pr.number} "${ctx.pr.title}" against ${ctx.baseBranch}.`
      : `Repair the prepared merge for PR #${ctx.pr.number} "${ctx.pr.title}" against ${ctx.baseBranch}.`,
    '',
    'Check whether base already contains the PR work. If it does, preserve base and do not reintroduce a duplicate or fight base’s version just to make the merge look like the PR.',
    ...(ctx.conflictFiles?.length
      ? ['', `Currently unresolved: ${ctx.conflictFiles.join(', ')}`]
      : []),
  ]
  if (ctx.outPath !== undefined) {
    parts.push(
      '',
      'The dispatcher checks the final diff against base and will never push an empty diff.',
      '',
      'Classify the task using exactly one of these verdicts and write it as the first line to the verdict file:',
      '- `RESOLVED` when the merge has real PR content and nothing is wrong.',
      '- `CLOSE TASK` when base already contains this work.',
      '- `NEW TASK` when base solved it differently and something remains.',
      '- `REPHRASE TASK` when the task as written can no longer be satisfied.',
      `Verdict file: ${ctx.outPath}`,
      'After the verdict line, include `REASONING:` and `PROPOSAL:` sections following the pointless PR verdict format.',
      '',
    )
  }
  if (ctx.checkResults !== undefined) parts.push('', fixChecksPrompt(ctx.checkResults))
  parts.push('', 'The runner stages and commits the resolved merge.')
  return parts.join('\n')
}

export type MentionPromptContext = {
  pr: { number: number; title: string; url: string }
  mention: { user: string; body: string }
  worktree: string
  branch: string
  baseBranch: string
  outPath: string
  /** True when the base branch does not merge cleanly into the PR head. */
  conflicted: boolean
  /** Worktree paths of the task's attachments, when the PR's task has any. */
  attachments?: readonly string[]
}

export type FlagMentionContext = {
  pr: { number: number; title: string; url: string }
  mention: { user: string; body: string }
  outPath: string
  /** True when the base branch does not merge cleanly into the PR head. */
  conflicted: boolean
}

export function respondToMentionSystemPrompt(ctx: MentionPromptContext): string {
  const lines = [
    'You are working inside a dedicated git worktree on a pull request, responding to review feedback from a human.',
    `Worktree: ${ctx.worktree}`,
    `Branch: ${ctx.branch}`,
    `Pull request: #${ctx.pr.number} ${ctx.pr.title} (${ctx.pr.url})`,
    `Base branch: ${ctx.baseBranch}`,
    '',
    'Rules:',
    '- Stay inside this worktree. Do not touch other checkouts of this repository.',
    '- The PR is a completed task; make the smallest change that addresses the feedback, without reworking unrelated code.',
    '- Do not commit or push. The dispatcher commits your changes and pushes them.',
    `- Write a short summary of what changed, or why no change was needed, to ${ctx.outPath}.`,
  ]
  if (ctx.conflicted) {
    lines.push(
      '- The base branch does not merge cleanly into this PR. Resolve the conflicts before making your change.',
    )
  }
  lines.push(...attachmentsBlock(ctx.attachments))
  return lines.join('\n')
}

export function respondToMentionPrompt(ctx: MentionPromptContext): string {
  const parts = [
    `A human (@${ctx.mention.user}) left feedback on PR #${ctx.pr.number} "${ctx.pr.title}":`,
    '',
    ctx.mention.body.trim(),
  ]
  if (ctx.conflicted) {
    parts.push(
      '',
      `Note: the base branch ${ctx.baseBranch} does not merge cleanly into this PR.`,
      'Resolve the merge conflicts first, then address the feedback.',
    )
  }
  parts.push(
    '',
    'Address the feedback with the smallest change that satisfies it, then stop. The dispatcher will commit and push your changes.',
    `Write a short summary of what changed to file: ${ctx.outPath}. If no change is needed, write why. Keep it concise and suitable for a PR comment.`,
  )
  return parts.join('\n')
}

export type ExplainMentionContext = {
  pr: { number: number; title: string; url: string }
  mention: { user: string; body: string }
  diff: string
  /** Base branch commits after the PR branch point, in chronological order. */
  baseCommits: string[]
  outPath: string
  /** True when the base branch does not merge cleanly into the PR head. */
  conflicted: boolean
}

export const MAX_EXPLAIN_ANSWER_CHARS = 300

export function explainMentionSystemPrompt(): string {
  return [
    "You are answering a human reviewer's question about a pull request.",
    'Check the relevant code and diff, then answer the question directly.',
    'Do not modify any files in the repository.',
  ].join('\n')
}

export type MentionClassifyContext = {
  pr: { number: number; title: string; body: string; url: string }
  changes: PrChanges
  mention: { user: string; body: string }
}

/** Keeps a huge PR from bloating a routing prompt; the handler sees the full diff. */
const MAX_CLASSIFY_FILES = 100

export function classifyMentionSystemPrompt(): string {
  return [
    'You are a classifier for comments on a pull request.',
    'Do not use any tools. Do not modify any files.',
    'Reply with a comma-separated list of kinds, nothing else.',
  ].join('\n')
}

export function classifyMentionPrompt(ctx: MentionClassifyContext): string {
  const kinds = MENTION_KINDS.map(({ kind }) => kind)
  const files = ctx.changes.changedFiles.slice(0, MAX_CLASSIFY_FILES)
  const hidden = Math.max(ctx.changes.fileCount, ctx.changes.changedFiles.length) - files.length
  return [
    `A human (@${ctx.mention.user}) commented on PR #${ctx.pr.number} "${ctx.pr.title}":`,
    '',
    ctx.mention.body.trim(),
    '',
    'PR description:',
    ctx.pr.body.trim() || '(empty)',
    '',
    `Base: ${ctx.changes.baseSha ?? '(unknown)'}`,
    `Head: ${ctx.changes.headSha ?? '(unknown)'}`,
    'Changed files:',
    ...(files.length === 0 && hidden === 0 ? ['(none)'] : files.map((f) => `- ${f}`)),
    ...(hidden > 0 ? [`(${hidden} more not shown)`] : []),
    '',
    'Classify the comment into every kind that applies:',
    ...MENTION_KINDS.map(({ kind, description }) => `- ${kind}: ${description}`),
    '',
    'A comment can ask for several things: one that asks a question and also asks for a code change is explain, fix-pr.',
    'Any question about this PR is explain, never ambiguous, even if it is not asking why or how something was done. For example, "is this change still relevant?" and "is this already resolved?" are explain. Use ambiguous only for comments that are not requests at all.',
    'A direct demand to close or revert this PR is flag; a neutral question about its relevance is explain.',
    'flag and ambiguous always stand alone.',
    '',
    `Reply with the applicable kinds, comma-separated, chosen from: ${kinds.join(', ')}.`,
  ].join('\n')
}

export function explainMentionPrompt(ctx: ExplainMentionContext): string {
  const parts = [
    `A human (@${ctx.mention.user}) asked about PR #${ctx.pr.number} "${ctx.pr.title}":`,
    '',
    ctx.mention.body.trim(),
    '',
    `Write your answer to this file: ${ctx.outPath}`,
    "It will be posted as a comment on the PR. Answer the human's actual question directly and first.",
    'For a question like "is this already resolved?", check the current code and relevant history, then say yes or no with one decisive fact. If it is resolved, stop there.',
    `Use plain text, at most two short sentences and ${MAX_EXPLAIN_ANSWER_CHARS} characters. Do not recap the PR or list implementation details unless the human asks for them.`,
  ]
  if (ctx.conflicted) {
    parts.push(
      '',
      'The base branch does not merge cleanly into this PR: the change has drifted from',
      'base. Mention this conflict if it matters to the answer.',
    )
  }
  parts.push(
    '',
    'Base commits landed since the PR branch point:',
    ...(ctx.baseCommits.length > 0 ? ctx.baseCommits : ['(none)']),
    '',
    'Pull request diff:',
    '',
    ctx.diff,
    '',
    'Write the answer to the file and stop.',
  )
  return parts.join('\n')
}

export function flagSystemPrompt(): string {
  return [
    'You are deciding whether a pull request should be flagged as a candidate for closure.',
    'Read the PR and the request, then write a verdict to the file.',
    'Do not modify any files in the repository.',
  ].join('\n')
}

export function flagPrompt(ctx: FlagMentionContext): string {
  const parts = [
    `A human (@${ctx.mention.user}) asked to flag PR #${ctx.pr.number} "${ctx.pr.title}":`,
    '',
    ctx.mention.body.trim(),
    '',
    `Write your verdict to this file: ${ctx.outPath}`,
    '',
    'Start the file with one of these verdict lines:',
    '- `TAKE DOWN` when the PR deserves to be flagged for closure, followed by the concise, direct reason on the next line.',
    '- `KEEP` when it does not, followed by a short explanation.',
    '',
    'The reason is posted as a comment on the task issue, so keep it concise and direct.',
  ]
  if (ctx.conflicted) {
    parts.push(
      '',
      'The base branch does not merge cleanly into this PR, a sign the change is drifting',
      'from the repository. Weigh this in your verdict.',
    )
  }
  return parts.join('\n')
}

export type PointlessVerdictContext = {
  pr: { number: number; title: string; url: string; body: string }
  /** The task the PR was opened for; null when no task could be resolved. */
  task: { id: string; title: string; description: string } | null
  baseBranch: string
  outPath: string
}

export function pointlessSystemPrompt(): string {
  return [
    'You are deciding what an empty-diff pull request means for the task it was opened for.',
    'Read the repository and the PR, then write a verdict to the file.',
    'Do not modify any files in the repository.',
  ].join('\n')
}

export function pointlessPrompt(ctx: PointlessVerdictContext): string {
  const parts = [
    `PR #${ctx.pr.number} "${ctx.pr.title}" (${ctx.pr.url}) has an empty diff against ${ctx.baseBranch}:`,
    'merging it changes nothing, so a mechanical check labels it as potentially pointless.',
    'The work it was opened for may have already landed on base, been solved differently,',
    'or the task as written may no longer be satisfiable.',
  ]
  if (ctx.task !== null) {
    parts.push('', `Task ${ctx.task.id}: ${ctx.task.title}`)
    if (ctx.task.description.trim() !== '') parts.push('', ctx.task.description.trim())
  } else {
    parts.push('', 'No task could be resolved for this PR.')
  }
  if (ctx.pr.body.trim() !== '') {
    parts.push('', 'Pull request description:', '', ctx.pr.body.trim())
  }
  parts.push(
    '',
    'Inspect the repository to decide which verdict applies. Write your verdict to this',
    `file: ${ctx.outPath}`,
    '',
    'Start the file with exactly one verdict line:',
    '- `RESOLVED` when the merge does have real content and nothing is wrong.',
    '- `CLOSE TASK` when base already contains this work; propose closing the task.',
    '- `NEW TASK` when base solved it differently and something remains; propose a new task for the remainder.',
    '- `REPHRASE TASK` when the task as written can no longer be satisfied; propose new wording.',
    '',
    'Then write two sections, each introduced by its own heading line:',
    '- `REASONING:` followed by why this diff is empty in the context of this task. This is',
    '  posted as the PR comment.',
    '- `PROPOSAL:` followed by the recommendation for the task. This is posted as a comment',
    '  on the task issue, so make it self-contained, naming the task by id.',
    '',
    'The verdict is a recommendation only; nothing is closed, created or edited off the',
    'back of it.',
  )
  return parts.join('\n')
}

export type DifficultyClassifyContext = {
  title: string
  description: string
  levels: readonly string[]
}

export function classifyDifficultySystemPrompt(): string {
  return [
    'You are a classifier for issue tracker tasks.',
    'Do not use any tools. Do not modify any files.',
    'Reply with exactly one token, nothing else.',
  ].join('\n')
}

export function classifyDifficultyPrompt(ctx: DifficultyClassifyContext): string {
  const parts = [`Task: ${ctx.title}`]
  if (ctx.description.trim() !== '') parts.push('', ctx.description.trim())
  parts.push(
    '',
    `Classify how difficult this task is for an AI coding agent to implement, into exactly one of: ${ctx.levels.join(', ')}.`,
    'Consider scope, ambiguity, risk, and how many files or systems it likely touches.',
    '',
    `Reply with exactly one token: ${ctx.levels.join(', ')}.`,
  )
  return parts.join('\n')
}

/** The agent changed nothing and left no summary; ask it why for the no_pr reason. */
export function whyNoChangesPrompt(task: TrackerTask): string {
  const parts = [
    `Task ${task.id}: ${task.title}`,
    '',
    'The run ended with no changes in the worktree, so no pull request was opened.',
    'Explain in a few sentences why no changes were made: was the task already done,',
    'unnecessary, or blocked? Your explanation is shown verbatim to the operator as',
    'the reason no PR was opened, so be concrete.',
    '',
    ...verdictPromptLines(),
    '',
    'Do not modify any files; reply with the explanation and the verdict line only.',
  ]
  if (task.description.trim() !== '') parts.push('', task.description.trim())
  parts.push(...trackerContext(task))
  return parts.join('\n')
}

/** Recover from a failed PR creation or explain the manual next step. */
export function prFailurePrompt(task: TrackerTask, branch: string, error: string): string {
  const parts = [
    `Task ${task.id}: ${task.title}`,
    '',
    `The commit is on branch ${branch}, but the forge failed to create its pull request:`,
    error,
    '',
    'Investigate why pull request creation failed. Resolve the problem if you can do',
    'so safely with the available repository state and credentials. The runner will',
    'retry pull request creation once after you finish, so do not open a pull request',
    'yourself. If you cannot resolve it, explain what happened and the exact manual',
    'next step. Be concrete and include relevant commands when useful.',
    '',
    'Do not change project files, git history, branches, or remotes. Do not commit,',
    'push, or retry pull request creation. Reply with a concise summary of what you',
    'investigated, any safe recovery action you took, and the outcome.',
  ]
  if (task.description.trim() !== '') parts.push('', task.description.trim())
  parts.push(...trackerContext(task))
  return parts.join('\n')
}

export type DemoPromptContext = {
  task: TrackerTask
  /** Directory the recorded videos must end up in; outside the worktree. */
  outputDir: string
  /** Repository service ports and the host ports they are published on. */
  services: readonly { port: number; hostPort: number }[]
}

export function demoSystemPrompt(): string {
  return [
    'You record a short demo video of a change an autonomous coding agent (amagi) just',
    'committed. The video goes into the pull request so a reviewer sees the feature work.',
    '',
    'Rules:',
    '- Derive the scenario from the task: walk through each acceptance criterion a user',
    '  can see in the running app, in a real browser, at a pace a human can follow.',
    '- Use Playwright with video recording (recordVideo on the browser context, or',
    "  video: 'on' in a config). One video per scenario, at most a few minutes in total.",
    '- Leave the committed change alone: do not edit tracked files, do not commit. Put',
    '  scratch specs and configs in the output directory or delete them before finishing;',
    '  amagi discards anything left in the worktree.',
    '- Work out how this repository runs its app yourself: its agent docs (AGENTS.md,',
    '  CLAUDE.md), README, task runners (justfile, Makefile), package scripts, compose files',
    '  and Playwright configs. Log in with whatever test account or fixture its tests use.',
    '- Start whatever the app needs (servers, migrations, seed data) yourself and stop',
    '  every process you started before finishing.',
    '- Move the final videos into the output directory as .webm or .mp4 with short',
    '  descriptive file names (e.g. 01-delete-from-list.webm); nothing else goes there.',
    '- If the app cannot be started or the scenario fails, do not fake a video: leave the',
    '  output directory without videos and explain what blocked you.',
    '- Reply with one line per video: its file name and what it shows.',
  ].join('\n')
}

export function demoPrompt(ctx: DemoPromptContext): string {
  const parts = [`Task ${ctx.task.id}: ${ctx.task.title}`]
  if (ctx.task.description.trim() !== '') parts.push('', ctx.task.description.trim())
  parts.push(...trackerContext(ctx.task))
  if (ctx.services.length > 0) {
    parts.push(
      '',
      'Repository services are already running; reach them on these host ports:',
      ...ctx.services.map(({ port, hostPort }) => `- ${port} -> 127.0.0.1:${hostPort}`),
    )
  }
  parts.push('', `Output directory: ${ctx.outputDir}`, '', 'Record the demo of this task now.')
  return parts.join('\n')
}

export function prFailureSystemPrompt(): string {
  return [
    'You are recovering from a failed pull request creation by an autonomous coding agent.',
    'Investigate the failure, make a safe recovery action when possible, and summarize',
    'the result for the operator if recovery does not work.',
    '',
    'Rules:',
    '- Do not change project files, git history, branches, or remotes.',
    '- Do not commit or push, and do not create a pull request yourself; the runner will retry once.',
    '- You may use available tools to inspect the failure and safely correct its cause.',
    '- If you cannot resolve it, report the evidence, what failed, and the exact action',
    '  the operator must take to open the pull request manually.',
    '- Reply with a concise explanation in plain language.',
  ].join('\n')
}

/**
 * Pre-implement viability check: a read-only agent pass that catches tasks
 * already satisfied by the current repository before the full implement run
 * starts. The goal is to avoid launching a worker that produces a no-op PR.
 */
export function verifyViabilitySystemPrompt(): string {
  return [
    'You are a viability checker for an autonomous coding agent (amagi).',
    'You decide whether a task still needs work in the current repository, before any',
    'code is written.',
    '',
    'Rules:',
    '- You are read-only: inspect the repository freely, but do not modify, create or',
    '  delete any files, and do not run writing git commands (commit, push, add, checkout).',
    '- Check the code and git history for evidence the task is already done or no longer',
    '  needed: the feature already exists, the fix is already applied, or the work is',
    '  superseded.',
    '- Set viable to false only when the task is clearly already satisfied. When in',
    '  doubt, set viable to true: the check only stops tasks that are obviously done.',
    '',
    'Reply with exactly one JSON object and nothing else:',
    '{',
    '  "viable": true | false,',
    '  "reason": "one short sentence justifying the decision",',
    `  "verdict": ${NOT_VIABLE_VERDICTS.map((v) => `"${v}"`).join(' | ')}`,
    '}',
    'verdict is required when viable is false and says what should happen to the task:',
    ...VERDICTS.filter((v) => NOT_VIABLE_VERDICTS.includes(v.label)).map(
      (v) => `- ${v.label}: ${v.meaning}`,
    ),
  ].join('\n')
}

export function verifyViabilityPrompt(ctx: PromptContext): string {
  const parts = [
    `Decide whether task ${ctx.task.id}: ${ctx.task.title} still needs work in this repository.`,
    '',
    'The current directory is a worktree based on the base branch; the repository state',
    'here is what the task would be implemented against. Inspect it and report whether the',
    'task is still viable.',
  ]
  if (ctx.task.description.trim() !== '') parts.push('', ctx.task.description.trim())
  parts.push(...attachmentsBlock(ctx.attachments))
  parts.push('', 'Reply with the JSON object only.')
  return parts.join('\n')
}

/** The slice of an issue the triage decider sees, stripped of tracker plumbing. */
export type TriageTaskView = {
  id: string
  title: string
  description: string
  type: string | null
  status: string
  priority: number | null
  labels: string[]
  parent: string | null
  assignee: string | null
  childCount: number
}

export type TriagePromptContext = {
  task: TriageTaskView
  /** Child issues of a container, with their own statuses, or [] for a leaf. */
  children: TriageTaskView[]
  /** Issues this task is blocked by, when the tracker reports them. */
  dependencies: TrackerTask[]
}

export function triageSystemPrompt(): string {
  return [
    'You are the triage decider for an autonomous coding agent (amagi).',
    'You decide what to do with one unclaimed issue from the project issue tracker.',
    'You never write code or touch the repository; you only decide and report a decision.',
    'Reply with exactly one JSON object and nothing else, matching this schema:',
    '{',
    '  "action": "implement" | "decompose" | "close" | "ask" | "skip",',
    '  "reason": "one short sentence justifying the action",',
    '  "subtasks": [ { "title": "short title", "description": "what to do",',
    '                  "acceptanceCriteria": "how to know it is done" | null,',
    '                  "priority": 2 } ],',
    '  "question": "question for the operator when action is ask",',
    '  "options": ["answer option", "another"]',
    '}',
  ].join('\n')
}

export function triagePrompt(ctx: TriagePromptContext): string {
  const t = ctx.task
  const parts = [
    `Decide what to do with issue ${t.id}: ${t.title}`,
    '',
    `Type: ${t.type ?? 'unknown'}  Status: ${t.status}  Priority: ${t.priority === null ? 'none' : `P${t.priority}`}`,
    ...(t.assignee === null ? [] : [`Assignee: ${t.assignee}`]),
    ...(t.parent === null ? [] : [`Parent: ${t.parent}`]),
  ]
  if (t.description.trim() !== '') parts.push('', t.description.trim())

  if (ctx.children.length > 0) {
    const rows = ctx.children.map(
      (c) => `- ${c.id} [${c.type ?? 'task'}] [${c.status}] P${c.priority ?? '-'} ${c.title}`,
    )
    parts.push('', 'Child issues (do not duplicate work that already has children):', ...rows)
  }

  if (ctx.dependencies.length > 0) {
    const rows = ctx.dependencies.map((d) => `- ${d.id} [${d.status}] ${d.title}`)
    parts.push('', 'Blocked by:', ...rows)
  }

  parts.push(
    '',
    'Choose exactly one action:',
    '- implement: concrete, ready work with no blockers that nothing else already covers.',
    '  Recommend it for a manual implementation workflow.',
    '- decompose: a container (epic/milestone) with no concrete child issues yet; break it',
    '  into concrete, implementable subtasks. Never decompose a container that already has',
    '  open children.',
    '- close: all children are done, or the work is already satisfied (shipped, duplicated,',
    '  superseded). Closing a task requires operator confirmation unless it is an epic',
    '  with at least one child and every child is closed.',
    '- ask: genuinely ambiguous, and guessing wrong would waste the task. Give a focused',
    '  question with concrete answer options.',
    '- skip: not for amagi to do (human-only work, infra, out of scope, parked). Record a',
    '  clear reason.',
    '',
    'If the situation changed since a previous decision, prefer the action the current',
    'state calls for; do not repeat an earlier action that no longer applies.',
    '',
    'Do not use any tools. Reply with the JSON object only.',
  )
  return parts.join('\n')
}
