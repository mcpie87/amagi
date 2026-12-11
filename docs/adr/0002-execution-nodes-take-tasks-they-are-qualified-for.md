---
status: accepted
---

# Execution nodes take the tasks they are qualified for

Amagi is one controller and a set of execution nodes, each on its own machine. Tasks come from an issue
tracker (Beads, for example) or from the operator, and wait on the controller
until a node takes them.

- The controller owns tracker claims, workflow state, operator questions and
  forge writes. It does not run tasks, and there is no local execution path
  on the controller host.
- An execution node polls the controller, takes any queued task it is
  qualified for, and runs the task's whole workflow: Terminal, Agent and Human
  steps (ADR 0001). It runs at most one task per slot, and its slot count is
  capped by its RAM and CPU.
- A workflow carries at most one profile group. Every Agent step carries a
  role, and the group maps that role to the profile that runs it. A workflow
  with an Agent step but no group, or an Agent step without a role, is
  incomplete: this is derived when the workflow loads, not stored, and an
  incomplete workflow cannot start. A node is qualified when it meets what the
  workflow requires; the workflow is the only source of those requirements.
  There is no operator pin to a specific node.
- Agents on a node use that node's own harness skills and tools. Defining
  them from the controller is out of scope for now.
- A Human step, plan approval or agent question parks the task. The controller
  records the question and relays the reply back to the node. A parked task
  frees its slot but keeps its workspace: the worktree, the stopped sandbox
  container and the harness session stay on the node, which caps parked
  workspaces by disk. When an answer arrives, resuming that task comes before
  taking new work.
- Done work is not thrown away. The node snapshots the worktree to a hidden
  ref after every agent turn that changed files (debounced), at every step end
  and on park, and sends the controller an incremental bundle together with
  the harness session file. If the node's lease expires, the task returns to
  the queue and any qualified node restores the latest snapshot into its
  worktree (a fresh attempt directory; the session file is installed under
  that directory, so the path need not match the lost node's), resumes the
  session (or reruns the step on the snapshot code with a handoff when the
  session cannot resume) and continues from the first unfinished step. Each
  lease carries an epoch, and the controller rejects snapshots and results
  from an older one. The controller drops a task's snapshot when its run
  ends without requeueing.

## Consequences

The controller-driven execution paths go away: the Runner's separate local
and node branches, the controller sending individual workspace commands to a
node, and the server-side workflow runner for direct and issue-trigger runs.
One workflow executor runs on the node, and the other entry points only queue
tasks. Explicit node assignment goes away. A crash loses at most the work
since the last snapshot plus rebuildable caches and service containers.
