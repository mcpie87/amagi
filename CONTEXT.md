# Amagi

Amagi runs operator-defined workflows. Operators start tasks directly in Amagi or run workflows on existing tracker issues. Beads issues can also trigger a workflow. Tracker-backed coding workflows run agents in isolated worktrees and open pull requests after plan approval and review.

## Language

### Work

**Task**:
A workflow execution in Amagi, including its steps, outputs and outcomes. A task may run on a tracker issue, but does not require one.
_Avoid_: job, ticket, bead

**Issue**:
A record owned by an external tracker, with its own title, description, priority, dependencies and status. An issue may be used to start a task.
_Avoid_: task (when only the tracker record is meant)

**Stage**:
Where a task sits on its path from backlog to merged pull request, derived from its tracker status and run state together. The single grouping the operator sees tasks in.
_Avoid_: column, status, state

**Workflow**:
An operator-defined graph of steps and outcome connections, with optional named inputs. A coding workflow includes plan approval, implementation, and review. Terminal steps let a workflow set its own verification. An issue workflow can run terminal commands, open a merge request from a prepared branch and close the issue.

**Issue trigger**:
A binding between a Beads repository, a required issue label, and a saved workflow. The server worker starts the workflow for ready issues it can claim that carry the exact label.

**Epic**:
An issue that groups tasks and is never leased itself, so it is not a task. It is finished once every child is closed, and its progress is the share of children closed.
_Avoid_: parent task, milestone, project

**Proposal**:
A follow-up an agent filed as out of scope for its own task, held out of the ready queue until a human accepts or dismisses it. A human decision, so it waits in the inbox, not among tasks.
_Avoid_: suggestion, follow-up issue

**Attachment**:
An operator reference file kept out of the repository, snapshotted into amagi's store and copied read-only into the task's worktree for each run. Never committed.
_Avoid_: asset, fixture

### Actors

**Execution profile**:
A named combination of harness, model and reasoning effort, shortened to profile. A profile describes how an agent runs, independently of its credential seat.
_Avoid_: worker, seat, harness definition

**Worker**:
A named fleet definition carrying one harness, model, effort and seat. A local manual launch does not select a Worker. A node assignment names one explicitly.
_Avoid_: slot, runner, thread

**Runner**:
Drives a coding workflow for one task from claim through pull request, owning its worktree while it runs.
_Avoid_: worker, task worker

**Watcher**:
A long-lived poller that sweeps forge state on a fixed tick and dispatches work in reaction to it. Configured once, globally, and instantiated per participating repository.
_Avoid_: worker, daemon, dedicated worker

**Seat**:
The credential an agent authenticates as, such as a single Claude subscription. Agent processes using a seat take turns. A node assignment reserves the seat for the attempt, including operator waits. Chat replies ignore seats but wait on the host-wide harness process cap.
_Avoid_: account, subscription, credential, lane

**Fleet**:
The Workers and Watchers managed by a controller across repositories, and the enrolled execution nodes that can run assigned work.
_Avoid_: pool, roster, worker list

**Agent**:
The harness LLM a runner or watcher spawns inside a worktree. It writes code and nothing else: git is read-only to it, it holds no forge credentials, and it never commits, pushes, labels, or comments.
_Avoid_: worker, model, harness

**Git request**:
An agent's only way to cause a git write: a single closed verb sent over the task channel, which the runner either performs or rejects. Never prose the runner interprets.
_Avoid_: git command, agent commit

**Orchestrator**:
Amagi's own process, as distinct from the agents it spawns. Sole holder of forge credentials and sole author of every forge write.

**Controller**:
The Amagi server that owns tracker claims, workflow state, operator questions and forge credentials. For a node run, only the controller can import a patch and publish it to GitLab.

**Execution node**:
An enrolled Linux host that polls the controller and runs an assigned workspace and native subscription agents. Repository commands and provider credentials live in separate containers. The node holds no controller forge credentials.

**Node assignment**:
An explicit choice of execution node and Worker for a ready tracker issue and a compatible saved coding Task workflow. It is not a trigger or a fallback to local execution.

**Node lease**:
An expiring authorization for one pinned task attempt, workspace, base commit, Worker and seat on an execution node. An active lease that loses authorization enters quarantine and keeps its seat reserved until the node acknowledges cleanup.

**Node question**:
A blocking implementation question sent through the node's private tool bridge. The controller records it and returns the operator's answer or timeout to the matching agent in the live lease.

**Review round**:
A reviewer pass, followed by a fix pass only when blocking findings remain and work is allowed to continue. A round can also end with blocking findings unresolved when work stops before a fix pass.

### Pull request lifecycle

**Pointless pull request**:
An open pull request whose diff against its base is empty, so merging it would change nothing. Determined mechanically from the diff, never by model judgement.
_Avoid_: empty PR, dead PR, stale PR

**Stale pull request**:
An open pull request with no recent activity. Orthogonal to pointlessness: a stale PR may still carry a real diff.

**Flagging**:
Marking a pull request as a candidate for closure by labelling it and writing the reasoning where a human will read it. Amagi flags; only a human closes.
_Avoid_: taking down, auto-closing, killing

**Verdict**:
A structured recommendation about a pull request, emitted by whichever agent was asked to judge it: a runner assessing its own work, or a mention-driven agent judging an existing pull request. A recommendation, never an action.

**Superseded pull request**:
An open pull request whose intent has already been achieved on the base branch, so its diff still applies but no longer buys anything. Unlike a pointless pull request this needs judgement, not a diff check, and it is orthogonal to staleness.
_Avoid_: obsolete PR, redundant PR

### Conflict checker

**Iteration**:
One conflict-resolution agent dispatch by the conflict checker against a single pull request. Counted per PR; a PR that keeps re-conflicting accumulates iterations and sinks in the dispatch order.
_Avoid_: attempt, pass

### Mentions

**Mention**:
A comment on a pull request naming the agent handle, written by anyone but the agent itself. The unit of work the mention watcher sweeps for.

**Mention kind**:
One response path a mention is routed to, drawn from a closed vocabulary that is the same list the classifier is shown and the same list the responder can act on. A mention gets every kind that applies, each handled in vocabulary order; `flag` and `ambiguous` always stand alone. A mention the vocabulary cannot name is not routed at all, so the vocabulary is the limit of what a human can ask for on a pull request.
_Avoid_: intent, category, mention type

### Worktree execution

**Worktree safety**:
The runner blocks protected tooling changes. This guard does not run repository commands; operators add verification commands as Terminal steps in the workflow.

**Services**:
The containers a worktree's setup and Terminal steps depend on (database, queue), started by amagi per worktree from a repository-declared command and reachable only from that worktree's private network. They live until the worktree is removed.
_Avoid_: infra, stack
