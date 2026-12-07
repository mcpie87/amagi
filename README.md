<p align="center">
  <img src="banner.png" alt="amagi" width="480">
</p>

# amagi

Runs operator-defined workflows as standalone tasks or against tracker issues. A ready Beads issue with a configured label can trigger a workflow. For tracker-backed coding workflows, Amagi isolates the work in a git worktree, waits for plan approval, reviews the change, and opens a pull request.

## How it works

- **Tracker** (`beads`, `github`, `forgejo`): Manual starts work with every supported tracker. Ready Beads issues can start automatically when a repository has an enabled trigger.
- **Harness** (`claude`, `codex`, `opencode`, `omp`): Choose the harness and model for a manual task. A trigger uses the repository's configured implementation harness and model when the workflow needs an agent.
- **Workflow**: The saved graph defines the steps. Coding workflows close the tracker issue after merge. Issue workflows can explicitly close it earlier.
- **Server**: an HTTP + SSE event feed (`amagi serve`) so tools and humans can watch and steer runs, backed by a dashboard.

## Install

Requires [bun](https://bun.sh). Agent runs require `bwrap` on Linux or `sandbox-exec` on macOS; on Linux, project setup and checks also need `pasta` (from passt) for their private network. Other tools (`git`, `beads`, `claude`, `gh`/`tea`) are resolved at runtime, only as needed by the trackers and harnesses you configure.

```bash
bun install
just check   # lint + typecheck + tests
```

For development, run `bun serve`. It starts the API with source watching and
the dashboard Vite server with hot module replacement. Open the dashboard at
the URL Vite prints (normally `http://localhost:5173`); `/api` requests proxy
to the API at `http://127.0.0.1:7777`. Open the single-use login link printed by
`amagi serve` to authenticate the dashboard.

### Dashboard browser tests

`just test-e2e` builds the dashboard and runs Playwright in headless WebKit
against an isolated local fixture. It does not start the Amagi API or run
agents, and it is separate from `just check`. Have Node.js 22.12 or newer on
your `PATH` in addition to Bun and `just`.

On a platform supported by Playwright, install its pinned WebKit build and run:

```bash
bun install --frozen-lockfile
node node_modules/@playwright/test/cli.js install webkit
just test-e2e
```

On supported Linux distributions that are missing system libraries, use
`node node_modules/@playwright/test/cli.js install --with-deps webkit` instead.

On NixOS or another platform that needs a patched build, use a WebKit launcher
compatible with Playwright 1.63.0, such as the Nix `playwright-webkit` package's
`pw_run.sh`. Skip the browser download and point the test runner at the launcher:

```bash
bun install --frozen-lockfile
PLAYWRIGHT_WEBKIT_EXECUTABLE_PATH=/absolute/path/to/pw_run.sh just test-e2e
```

### Dashboard

The dashboard is the shared control room for the connected server. A persistent sidebar navigates between the pages; the header shows the live connection status (streaming, reconnecting, or connecting), the runner status indicator (how many capacity slots are busy), and a **Search** command palette (`Ctrl/Cmd+K`) that jumps to any page or task. On narrow screens the sidebar collapses behind a menu button, and the page content is inert while it is open. The repo selector and the button to register another repository live at the bottom of the sidebar. Six pages, plus a per-task detail:

Choose **All repositories** in the bottom-left selector to see tasks, runs, inbox items, activity, sessions, seat usage, and Git history across the workspace. Rows and actions keep their own repository. Choose a repository to start a chat.

The **Chat** page's harness and model controls open with curated, configured and cached choices immediately, without waiting for harness CLIs. Only the selected harness's model catalog refreshes in the background; cached choices and custom model IDs remain usable while it loads. The model picker includes fuzzy search, so typing part of a model name filters the available models.

- **Overview** shows active runs, seat usage, needs-attention tasks, open questions and background watcher activity.
- **Tasks** loads issues for the repository selected in the sidebar by default. Use the Tasks repository filter to browse another repository or choose **All repositories**. Tasks are grouped by stage, with search, stage filters, and create/edit modals. Clicking an issue opens its description, acceptance criteria, and tracker fields.
  Existing `/board` bookmarks redirect to **Tasks**.
- **Inbox** shows readiness blockers, open questions, tasks needing attention, and human-only issues. The page opens without waiting for readiness checks; blockers appear when those checks finish. Its sidebar badge counts blockers, open questions, and tasks needing attention in the current repository scope.
- **Activity** is a feed of everything that happened across runs - claims, state changes, checks, commits, PRs, questions, retries, and errors - newest first, linked to the task.
- **Sessions** accounts for agent usage: total sessions, average duration, tokens used and cached, a breakdown by model and harness, and the recent sessions.
- **Seats** shows the selected repository's seat activity alongside shared fleet capacity. Use **Show all repositories** to see who is using or waiting for seats across the fleet.
- **Workflows** shares a workflow library across repositories.
- **Settings** manages repository configuration, agent profiles, seats and watchers.
- **Task detail** shows the issue, worktree, live workflow steps, logs, review and PR. On wide screens, the **Run** tab places workflow steps, selected step output, and run details side by side. The step list shows each step's type, such as Agent, Human, or Terminal. Task state changes are recorded in **Activity**. Start a ready task with a saved workflow. Approve or reject the reviewed plan on the task page or in the Inbox.

The dashboard streams events for a single repository and polls the board in **All repositories** mode. An open task detail still receives live events.

## Usage

```bash
bun run packages/cli/src/index.ts <command>
```

| Command | Description |
| --- | --- |
| `run <task-id>` | Start a named task with `--harness`, `--model` and `--workflow <file>`. Optionally set `--effort`. See [Workflows](#workflows). |
| `continue <task-id>` | Start the named task in its recorded worktree with the same required flags as `run`. |
| `new` | Draft a Beads issue with an agent. Review it before filing it, filing and queueing it, or canceling. |
| `triage` | Inspect an unclaimed task and recommend what to do. Does not start implementation. |
| `stop <task-id>` | Interrupt a running task: park it in `cancelled` so its agent process is killed, then `continue` it (see [Interrupting and restarting a task](#interrupting-and-restarting-a-task)) |
| `attach <task-id> [paths...]` | Snapshot files or directories as task attachments; no paths lists them, `--remove <name>` drops one. Run inside the repo checkout (see [Task attachments](#task-attachments)) |
| `status` | Show the run queue and any open questions |
| `ask` | Ask the human a question and block for the answer |
| `answer <id> "<text>"` | Answer a waiting question shown by `status` |
| `check-prs` | List GitHub PRs and dispatch an agent to resolve any conflicts against the base branch |
| `respond-to-mentions` | Watch open PRs for @agent mentions; the LLM classifies each one and responds by fixing, explaining, logging a task, or asking for clarification |
| `clean` | Remove worktrees and branches for terminal tasks (dry run by default) |
| `config` | Print the resolved configuration and where it came from |
| `repos` | List registered repositories and their readiness diagnostics |
| `add <path>` | Register a repository with the orchestration workspace |
| `remove <key>` | Unregister a repository |
| `serve` | Serve the HTTP + SSE API and the built dashboard for every registered repo |
| `node register <id> --repo <key> --worker <id> --token-file <path>` | Enroll a node on the controller and write its bearer token to a new private file. |
| `node start --config <path>` | Run the execution node service in the foreground on Linux. |
| `node revoke <id>` | Revoke a node's access to new work on the controller. |
| `tui` | Terminal view of the queue, task detail, and pending questions (needs `amagi serve` running) |

### The repository registry

Amagi manages any number of repositories from one orchestration workspace. Repos are
registered in a registry (`~/.local/state/amagi/registry.json`) with `amagi add <path>` or
through the dashboard's onboarding form; each entry is scoped by a key (the repo directory
name unless you pass `--key`). `amagi repos` shows every registered repo and its readiness
(git root, config, tracker/forge CLIs on PATH, worktree root), and `amagi remove <key>`
drops one.

`amagi serve` hosts the dashboard and API for every registered repo. The dashboard's
tasks, tokens, logs and run actions are scoped per repo, so identical issue ids
in different repos never collide.
Adding a repo while the server runs takes effect immediately, without a restart: the
server re-reads the registry on demand.

For the repo being served, its own `.amagi/config.toml` (merged with the global config)
picks the tracker, forge, harness and checks. The CLI (`run`, `status`, `clean`, `tui`,
`ask`) resolves the repo from your current working directory with
`git rev-parse --show-toplevel`, reads and writes that repo's own store, and addresses the
server's repo-scoped routes by that key.

The runner needs write access to create git worktrees next to the repo (`repo.worktreeRoot`, `~/.cache/amagi/worktrees` by default). Forge access is token-only: add the bot's token once under Settings, Repositories, Forge tokens, or export it into the Amagi process environment (`GH_TOKEN`/`GITHUB_TOKEN` for `github`, `GITLAB_TOKEN` for `gitlab`, `FORGEJO_TOKEN` for `forgejo`). Dashboard tokens are shared by every repository: a repo uses the token it picked under Forge for pull requests, else the only token for its forge, else the env var, so rotating a token reaches every repo using it. Dashboard tokens live in `$XDG_STATE_HOME/amagi/forge/tokens.json` (mode 0600), never in the repo config. Amagi uses the token for `gh`, `glab`, `tea` and the unattended `git push`/`fetch` with no `gh auth login`, `glab auth login` or `tea login` step. Harness agents never inherit forge credentials: token env vars are stripped and their `gh`/`glab`/`tea` are pointed at empty Amagi-owned config dirs, so an agent that reaches for the forge fails closed instead of using the operator's stored login.

For a GitLab [fine-grained personal access token](https://docs.gitlab.com/auth/tokens/fine_grained_access_tokens/), also grant **Work Item: Write** (`write_work_item`) at the project boundary. Amagi uses this permission to upload demo videos through GitLab's [`POST /projects/:id/uploads`](https://docs.gitlab.com/api/project_markdown_uploads/) Markdown uploads API and link them in the merge request description. Without it, demo videos cannot be attached.

## The task state machine

Every task moves through a fixed set of states (`packages/core/src/events.ts`), recorded as `task.state` events in the store. Any state can fall to a terminal state (an unrecoverable error), so only forward progress is listed below:

| State | Meaning | Can advance to |
| --- | --- | --- |
| `claimed` | Task taken from the tracker; lease heartbeat started | `worktree_ready` |
| `worktree_ready` | Git worktree and branch created (and `repo.setupCmd` run, if set) | `implementing` |
| `implementing` | The runner is drafting a plan or implementing approved work | `awaiting_answer`, `checks` |
| `awaiting_answer` | The runner is waiting for plan approval or an answer to an agent question | `implementing` |
| `checks` | Verifying that the worktree did not change protected tooling | `reviewing`, `committed` |
| `reviewing` | A read-only agent reviews the current change | `fixing` (blocking findings), `checks` (review acceptable) |
| `fixing` | The implementer answers findings and updates the change | `checks` |
| `committed` | Changes committed to the branch | `pr_open` |
| `pr_open` | Pull request opened against `repo.baseBranch` | `pr_flagged` |
| `pr_flagged` | The PR's diff against base is empty; flagged with `amagi/needs-closing` and parked for the operator to close. Non-terminal: the watcher clears it back to `pr_open` if real commits arrive | `pr_open` |
| `done` | Terminal: task complete | — |
| `no_pr` | Terminal: the agent produced no changes, so the task looks already done or needs no PR. The reason is the agent's own explanation (asked of it when it left none), so the operator knows why. Surfaced to the user and **not closed until a human verifies and closes it explicitly** | — |
| `needs_human` | Terminal: stuck, needs manual attention (failed workflow step, unresolved review, PR creation failure, agent crash, etc.) | - |
| `abandoned` | Terminal: the operator explicitly withdrew the task | - |
| `cancelled` | Terminal: the operator interrupted the run (`amagi stop` or the dashboard's stop action); the agent process was killed, the tracker lease released, and the worktree preserved for the reclaim path (`amagi continue`) | — |

The runner stops before publishing when a required workflow step fails, protected tooling changes, or blocking review findings remain unresolved. It leaves the tracker task open if a run produces no change or if its PR closes unmerged. An unmerged PR normally leaves the worktree intact for manual rework. Apply `amagi/rework` before closing the PR to discard the worktree and branch and return the task to the ready queue.

## The runner service

`amagi serve` reports runner availability (`GET /api/repos/:repo/runner`). To start a local task, send `POST /api/repos/:repo/runs` with `taskId`, `harness`, `model`, and either a saved `workflowId` or an inline `workflow`. `effort` is optional. For a saved issue-action workflow or one with declared inputs, send `taskId`, `workflowId`, and `inputs` instead. For an explicitly assigned run, see [Execution nodes](#execution-nodes). Only an enabled ready-issue trigger starts tasks without this request.

`POST /api/repos/:repo/runs/:id/stop` stops a run owned by the server, kills its agent and releases the claim. A local run keeps its worktree for an explicit restart. A node run cleans up its attempt; it cannot resume that workspace. The server checks PR and MR status even when optional watchers are disabled.

If GitHub or another forge rejects its credentials, Amagi logs one warning
per retry and backs off for that repository and remote, up to 15 minutes.
Other remotes keep polling. After updating the token under **Settings >
Repositories > Forge tokens**, use **Check PR status now** on the task to check it
without waiting for the background retry.

The repo-scoped runner endpoint also carries per-task resource usage, summed
over each running task's whole agent process tree from `/proc` on Linux: resident
memory (`rssBytes`), CPU time (`cpuMs`), and process count (`processes`), keyed
by task id under `resources` plus the repo `name` the runner is bound to. The
dashboard's Workers section shows these numbers as a per-runner summary strip
and per busy slot, so the operator can see which runner is eating the machine.

Beyond stopping, the task detail page offers **instant close** (`POST
/api/repos/:repo/tasks/:id/close`): it retires any in-flight or parked task by
killing the worker if the runner owns it, deleting the task's worktree and
branch, closing the tracker ticket, and parking the task in the terminal
`abandoned` state. It is the operator's way to kill an in-flight task outright —
unlike stop, which preserves the worktree for the reclaim path.

Capacity is enforced per server process: each `amagi serve` owns the runs it
launches. Launching the same task from a second server or from the CLI (`amagi
run`) relies on the tracker's atomic claim to avoid double-claiming.

## Execution nodes

The controller runs `amagi serve`, owns the tracker claim, workflow state, operator questions and GitLab credentials, and publishes merge requests. A Linux execution node runs the assigned workspace, project commands and native subscription agents. It makes outbound HTTPS requests to the controller and needs no inbound listener. Run the node under a dedicated unprivileged user with local rootless Podman and private state. Use the same Amagi version on both hosts.

### Enroll and start

This example uses repository key `project`, Worker ID `codex-node` and node ID `linux-1`. On the controller, configure the GitLab token and set the repository's `.amagi/config.toml` to match its checked-out project:

```toml
[repo]
baseBranch = "main"

[tracker]
kind = "beads"

[forge]
kind = "gitlab"
remote = "origin"
```

For CLI enrollment, add an enabled implementation Worker to the controller's global `config.toml`:

```toml
[server]
host = "127.0.0.1"
port = 7777

[[worker]]
id = "codex-node"
name = "Node Codex"
kind = "codex"
model = "gpt-5.2-codex"
seat = "codex-node-seat"
roles = ["implement"]
enabled = true
```

Choose a model available to the login you will use. If the repository overrides `[[worker]]`, the Worker must also be present in its resolved list. Use the same expanded seat ID for every Worker that uses the same subscription so the controller can enforce exclusivity.

Run these commands as the controller service user with the same XDG state as `serve`. Here and on the node, run `amagi` as shown in [Usage](#usage) if you do not have a command on `PATH`.

```bash
amagi add /srv/project --key project
install -d -m 700 "$HOME/amagi-enrollment"
amagi node register linux-1 --repo project --worker codex-node \
  --token-file "$HOME/amagi-enrollment/linux-1.token"
AMAGI_NODE_TRUST_LOOPBACK_PROXY=1 AMAGI_HTTPS_PROXY_HOST=amagi.example.org amagi serve
```

Put a TLS reverse proxy on the controller host. Forward to `127.0.0.1:7777`, preserve the external `Host` exactly as configured in `AMAGI_HTTPS_PROXY_HOST`, and overwrite `X-Forwarded-Proto` with `https` on the TLS listener. Do not forward a client-supplied value for that header. Do not expose the backend listener or share its loopback trust with untrusted local processes. Allow the node's 25-second long polls through the proxy and do not buffer dashboard SSE. Open the controller's printed single-use login path on the HTTPS origin to establish the dashboard session. The node verifies the TLS certificate and rejects redirects. Do not enable HTTP in production. For local testing only, both `AMAGI_NODE_ALLOW_HTTP=1` on the controller and `allow_http = true` on the node are required, with literal loopback addresses.

Instead of CLI enrollment, start the controller first and use **Settings > Workers > Execution nodes** to enroll a node and download its one-time token. The panel shows allowed repositories and Workers, last heartbeat, capacity, readiness reasons and active assignments. Edit permissions or revoke there. The corresponding operator-session API is `GET` or `POST /api/fleet/nodes`, `PUT /api/fleet/nodes/:id/permissions`, and `DELETE /api/fleet/nodes/:id`.

On the node, create a private directory and provision a standalone Git mirror:

```bash
install -d -m 700 "$HOME/.config/amagi-node" "$HOME/.config/amagi-node/login"
git clone --mirror "$PROJECT_MIRROR_SOURCE" "$HOME/.config/amagi-node/project.git"
```

Set `PROJECT_MIRROR_SOURCE` to a trusted local copy or to a source you can read with separate provisioning credentials. Do not copy the controller's forge token. Update the mirror outside the node service; it advertises local branch and remote-tracking tips instead of fetching them. The controller's pinned base commit must be among those tips. The mirror must have its own object store, without Git alternates.

Transfer the bearer token through a secure channel to a private staging path on the node. As the node service user, set `STAGED_NODE_TOKEN` to that path and install the token:

```bash
install -m 600 "$STAGED_NODE_TOKEN" "$HOME/.config/amagi-node/linux-1.token"
```

The installed token must be a regular, non-symlink file owned by the node service user with mode `0400` or `0600`. Remove temporary copies. Save this as `~/.config/amagi-node/node.toml`, using trusted images already present in the service user's local Podman image store:

```toml
id = "linux-1"
controller = "https://amagi.example.org"
token_file = "linux-1.token"
slots = 1
state_dir = "state"
image = "localhost/amagi-project-tools:1"

[repos]
project = "project.git"

[workers]
codex-node = "native-codex"

[profiles.native-codex]
kind = "codex"
image = "localhost/amagi-codex:1"
login_dir = "login"

[projects.project]
# setup = "make setup" # Set only if controller repo.setupCmd is exactly "make setup".
checks = ["make test"]

[limits]
cpu = 2
memory_mib = 2048
pids = 256
```

Relative paths are relative to `node.toml`. The project image supplies `/bin/sh` and the commands needed for setup, checks and agent tools. Optional `[projects.project.services.<name>]` tables take `image`, `env` and optional `command` as an argument array. Use the service name as its DNS name inside the attempt network; no host ports are published. Bake in dependencies that cannot be fetched on the internal network. Setup must match controller `repo.setupCmd` exactly, including whether it is omitted. Checks and service definitions are local to the node.

Use the native CLI to sign in on the node outside the service. Put Codex's ChatGPT login file `auth.json` in `login_dir`. For `kind = "claude"`, use a Claude image and the native `.credentials.json` file from a personal Pro, Max or Ultra login. Managed and unidentified Claude plans are rejected. The login file must be private, owned by the service user, regular and not linked. The provider image needs the appropriate CLI, `/usr/bin/socat` and the shell utilities used by the offline probe. Claude Code must be version 2.1.285 or a later 2.1 release. Neither `OPENAI_API_KEY` nor an Anthropic API key substitutes for a native login.

```bash
amagi node start --config "$HOME/.config/amagi-node/node.toml"
```

The service reconciles owned resources at startup and checks local sandbox isolation. It never pulls container images for a run. Codex and Claude readiness probes run without networking and verify CLI and isolation requirements, the private tool socket, and native login status. A profile with `kind = "agy"` is valid TOML but always reports **Not ready** because Antigravity CLI tool isolation has not been qualified for native subscription credentials. The executor refuses it and the controller cannot assign it. There is no API-key or local fallback.

Google documents [streamed JSON and cached login](https://antigravity.google/docs/cli/headless/), but its [terminal sandbox](https://antigravity.google/docs/sandbox/) covers shell commands and `--sandbox` has no effect on unsupported hosts. The CLI also discovers [workspace MCP configuration, hooks and plugins](https://antigravity.google/docs/settings/?tab=cli). The inspected CLI (`agy` 1.5.6) did not expose a flag to restrict all model-facing tools to Amagi's private bridge. Amagi tests stream decoding offline without starting `agy` or reading a login cache.

### Assign a task

In the controller dashboard, open a ready tracker issue and choose a saved coding Task workflow under **Start task**. Choose the node and Worker under **Execution location**. The Worker supplies the harness, model, effort and seat. The run request is `POST /api/repos/:repo/runs` with `taskId`, `workflowId` and `assignment: { nodeId, workerId }`. Inspect eligibility with `GET /api/repos/:repo/node-workers?workflowId=<id>`. There is no CLI node assignment flag. With no node selected, the dashboard uses the controller; a rejected node assignment never silently falls back to local execution. Ready-issue triggers do not dispatch to nodes.

Use the built-in coding stages and route clean review directly to **Pull request** for publication, or to a supported park step without publication. Node runs do not support workflow inputs, one-off workflows, custom steps, Discussion or demo recording, bypass permissions or extra harness arguments. The controller requires an enrolled, online, non-draining node allowed to use the repository and enabled implementation Worker, a matching ready native profile, an advertised base and matching setup, a free node slot and seat, and no active usage hold. It rechecks before claiming the issue. Review and approve the plan on the controller as usual. The implementation agent can ask a blocking question through the private tools; answer it in the task page or Inbox. The controller relays the answer only to the matching live agent and applies the configured question timeout. The slot and seat stay reserved while waiting.

Node requests use a node-scoped bearer token and a separate `/api/node/v1/:node/` API. A lease binds the node, repository, task attempt, Worker, seat, base and workspace. Presence and leases each expire after 60 seconds without renewal. Stop, disconnection, permission removal, revocation or controller restart can fence an active lease. Once fenced, the controller accepts no further work or publication from it. An offered lease that never started can free its reservation; an active lease retains the seat in quarantine until the node cleans up and acknowledges stop. A reconnect or restart of the node with its original state can finish cleanup, not resume the old attempt. Do not share that seat elsewhere to bypass quarantine. Stop the foreground service with `SIGTERM` or `Ctrl-C`. To retire it, stop it cleanly and run `amagi node revoke linux-1` on the controller, or revoke it in Fleet. Revocation does not make the ID available for reuse.

### Isolation and publication

The provider container has its own private, task-scoped login state and only the tool bridge, not a mount of the project checkout. Project commands run in separate containers that do not receive the provider login, controller environment, operator cookie, node token or host runtime socket. Planning and review tools use a read-only workspace with networking disabled. Writable commands and optional services use a private internal network per attempt, and Git metadata stays read-only to the tools. Podman applies CPU, memory and PID limits, drops capabilities and disallows new privileges. The provider container has separate network access for the native CLI. Treat the node host, local images and provisioning account as trusted.

The node returns a patch of at most 16 MiB against the pinned base, not its Git metadata. The controller applies it to a disposable publication worktree with hooks and filters disabled. It rejects protected paths and tooling changes, symlink or submodule changes and invalid or oversized patches. An empty change produces no merge request. The controller alone authors the publication commit, pushes without a force update and opens the GitLab merge request. It checks for an existing request within the same project and can reconcile an ambiguous response by matching the branch, base, head and `amagi` label. A failed check, rejected plan, unsafe patch or lost lease does not authorize publication.

### Offline fixture and live qualification

```bash
nix develop -c bun test packages/server/src/node-workflow.test.ts
```

This offline fixture runs a separate node process against an isolated loopback controller with temporary state and a local mirror. It substitutes the sandbox, provider, tracker and GitLab write, while exercising approval, lease and event handling, checks, patch import and the publication boundary. No subscription calls or GitLab writes occur.

Live qualification is an operator action. On a disposable GitLab project, follow the enrollment and assignment sequence above with an actual native subscription and trusted local Podman images. Confirm readiness in Fleet, approve the plan, answer an implementation question, and verify that the controller alone creates the commit and merge request. Then check that a stopped or disconnected attempt does not publish and that its seat is not offered again before cleanup. The offline fixture and the offline readiness probe do not qualify a live provider session, a live push, or Antigravity.

## The triage worker

The runner only claims the named ready task. The triage role (`amagi triage`) can inspect issues that are not ready, including blocked tasks, epics and orphans:

- **implement**: recommend an explicit workflow launch without claiming or starting the task.
- **decompose**: the task is a container (epic/milestone) with no concrete
  children: break it into implementable subtasks under it.
- **close**: recommend closure when all children are done or the work is already satisfied. The operator confirms it.
- **ask**: genuinely ambiguous: post a question on the task (surfaced in the
  dashboard inbox) and park it; once the operator answers, the next pass acts
  on that answer.
- **skip**: not for amagi to do: record the reason as a comment on the task.

Every decision is recorded as a `triage.decision` event in the store. Leaf
tasks are triaged once; a decomposed container is re-triaged only once all its
children have closed.
`amagi serve` also exposes `POST /api/repos/:repo/triage` to trigger a pass for
a repo through the dashboard.

While `amagi serve` runs, a per-repo epic-close sweep closes beads epics that
`bd epic close-eligible` reports eligible, using the reason `All children
completed`. The dashboard's Eligible epics panel remains available to preview
and manually close epics. Set `watchers.epicClose.enabled = false` to restore
operator-only closure for a repo.

A per-repo **stall watcher** (`loop.stallWatchIntervalSec`, default 5 minutes)
runs inside `amagi serve`. If a runner stops reporting liveness, the watcher releases its tracker claim after `loop.stallTimeoutSec` (default 1h). The user can start it again in the recorded worktree. `pr_open` tasks are not stalled runs.

Server shutdown (`SIGINT` or `SIGTERM`, including development watch reloads)
terminates child processes synchronously, so an agent cannot outlive its runner
and keep a seat occupied. At startup, interrupted runs are reclaimed with their recorded worktree preserved for a manual restart. Restarting a workflow requires a new plan approval.

A per-repo **PR conflict watcher** (`loop.prCheckIntervalSec`, default 5
minutes) is the same idea as the mention watcher but for the `check-prs` flow:
each interval it lists open PRs, and any that conflict with `repo.baseBranch`
get a resolution agent dispatched on the same code path the `check-prs` CLI
uses. Ticks are sequential, and a PR is only attempted once per head SHA (the
attempted head is kept on disk), so an unresolvable conflict is not retried
until its head changes. Both watchers appear in the dashboard Workers section
with their own last-run stamp and counters.

The stall watcher's inactivity signal only sees a dead worker, not a stuck
one. A **doom-loop guard** (`loop.doomEnabled`, default on) runs on the same
tick and scans the agent event stream of every task with a live worker for
signs of busy-but-not-progressing work: repeated near-identical tool calls
(same command or file within `loop.doomToolWindowSec`, e.g. re-running the
same failing test forever) or a worktree diff that has not changed
for `loop.doomDiffWindowSec` despite a live worker. When one trips, the guard
releases the tracker claim (stopping the run) and parks the task in the
terminal `needs_human` state with the reason, so a human looks instead of the
next worker re-burning budget on the same loop. Set `doomEnabled = false` to
turn it off.

## Configuration

Amagi is configured per-repo (`.amagi/config.toml`) and globally (`~/.config/amagi/config.toml`, or `$XDG_CONFIG_HOME/amagi/config.toml`); later sources win and are merged key by key (arrays are replaced wholesale, never concatenated). Run `amagi config` to print the fully resolved configuration and which files it came from, or `amagi config --json` for machine-readable output.

Define reusable profiles and named credential seats in the global config. Define
workers for each repository in its `.amagi/config.toml` or in repository settings.
Each seat
has one slot by default. Set a worker's `seat` to a named seat and `count` to
create replicas of the same profile. Replicas use separate slots when available
and share slots, serializing, when replicas or workers outnumber the capacity:

```toml
[[seats]]
name = "claude"
count = 1

[[seats]]
name = "codex_main"
count = 2

[[seats]]
name = "codex_alt"
count = 1

[[profiles]]
profile_name = "Careful"
harness = "codex"
model = "example-model"
effort = "high"
```

In the repository config:

```toml
[[worker]]
id = "worker-a"
name = "Worker A"
profile = "Careful"
kind = "codex"
seat = "codex_main"
count = 2
enabled = true
```

Local manual workflow launches do not select a fleet Worker. The selected harness uses its configured seat, or its harness kind when none is set. Amagi serializes agent processes that share a seat. Chat replies ignore seats. An explicitly assigned [execution node](#execution-nodes) run uses the chosen Worker's seat.

Separately, `harness.maxProcesses` caps how many agent processes run at once
across every amagi on the host, chats included; a launch past the cap waits for
one to exit. Seat and process-slot waits have no default timeout: capacity
contention does not park a task in `needs_human`, and stopping a queued launch
still cancels it.

Watcher settings use `[watchers.<kind>]` tables. Set defaults globally and
override them in a repo's `.amagi/config.toml` when needed. The `mention`,
`prConflict`, `stall`, and `epicClose` kinds default to enabled; the first two
can override their harness kind, model, effort, and seat. The
registered-repository registry separately controls whether the server starts
watchers for each repo.

Every key below is optional; the table
below gives the schema and defaults.

| Key | Type | Default | Notes |
| --- | --- | --- | --- |
| `worker[]` | array | `[]` | Fleet defined with `[[worker]]`; a repository list overrides the global list. At most 16 expanded Workers. Worker IDs are unique and limited to lowercase letters, digits, and hyphens. CLI node enrollment checks the global list. |
| `worker[].id` | string | required | Stable worker identity, unique across the fleet. |
| `worker[].name` | string | required | Display name. |
| `worker[].kind` | `"claude"` \| `"codex"` \| `"opencode"` \| `"omp"` | required | Harness used by this worker. |
| `worker[].model` | string | *(harness default)* | Model passed to the harness. |
| `worker[].effort` | string | *(harness default)* | Reasoning effort passed to the harness. |
| `worker[].seat` | string | `worker[].kind` | Named credential seat used by the worker; replicas and workers share its configured slots. |
| `worker[].count` | integer | `1` | Number of independently schedulable instances created from this profile. Instance IDs append `-1`, `-2`, and so on. |
| `worker[].enabled` | boolean | `false` | Saved fleet profile status. It does not control manual workflow starts. |
| `seats[]` | table array | `[]` | Named credential seats, configured with `[[seats]]`; existing string entries remain one-slot seats. |
| `seats[].name` | string | required | Stable seat identifier referenced by `worker[].seat`. |
| `seats[].count` | integer | `1` | Number of concurrent slots provided by the credential seat. |
| `harness.maxProcesses` | integer | `5` | Global-only hard cap (1 to 64) on agent processes running at once on the host: workers, watchers and chats. Editable from the dashboard fleet page. |
| `watchers.mention.enabled` | boolean | `true` | Enable the per-repository agent-mention watcher. |
| `watchers.mention.allowedAuthors` | string[] | `[]` | Exact forge usernames whose mentions may trigger responses. Empty or omitted disables mention-triggered responses. |
| `watchers.mention.kind` | harness kind | `harness.implement.kind` | Harness for mention responses. |
| `watchers.mention.model` | string | `harness.implement.model` | Model for mention responses. |
| `watchers.mention.effort` | string | `harness.implement.effort` | Reasoning effort for mention responses. |
| `watchers.mention.seat` | string | `harness.implement.seat`, then kind | Seat used for mention responses. |
| `watchers.prConflict.enabled` | boolean | `true` | Enable the per-repository PR conflict watcher. |
| `watchers.prConflict.kind` | harness kind | `harness.implement.kind` | Harness for conflict resolution. |
| `watchers.prConflict.model` | string | `harness.implement.model` | Model for conflict resolution. |
| `watchers.prConflict.effort` | string | `harness.implement.effort` | Reasoning effort for conflict resolution. |
| `watchers.prConflict.seat` | string | `harness.implement.seat`, then kind | Seat used for conflict resolution. |
| `watchers.stall.enabled` | boolean | `true` | Enable the per-repository stall watcher. It does not spawn an agent and has no harness fields. |
| `watchers.epicClose.enabled` | boolean | `true` | Enable automatic closure of beads epics whose children are all complete while `amagi serve` runs. |
| `repo.baseBranch` | string | `"main"` | Branch new worktrees and PRs are based on. |
| `repo.worktreeRoot` | string | `~/.cache/amagi/worktrees` (`$XDG_CACHE_HOME/amagi/worktrees`) | Where per-task worktrees are created. `~` is expanded. |
| `repo.setupCmd` | string \| null | `null` | Shell command run once in a fresh worktree (e.g. `"bun install"`) before the agent starts. |
| `repo.persona` | string \| null | `null` | Git persona for commits/PRs: the name of a gitconfig fragment under `~/.config/git/personas/<name>.gitconfig` (e.g. `"agent-chise"`), included in each fresh worktree's own config so its `user.name`/`user.email` apply there without touching the main repo. |
| `tracker.kind` | `"beads"` \| `"github"` \| `"forgejo"` | `"beads"` | Issue source. `github`/`forgejo` use the `gh`/`tea` CLIs and label an issue `amagi-claimed` in place of a real lease. |
| `forge.kind` | `"github"` \| `"gitlab"` \| `"forgejo"` | `"github"` | Where pull requests are opened; exactly one per repo, also pickable in the dashboard's repository settings. `github` uses `gh`; `gitlab` uses `glab` (merge requests, `glab api` for state, notes and labels); `forgejo` uses `tea` to create pull requests and post comments, with API reads for PR state and metadata. All are token-only and never require an interactive login. |
| `forge.remote` | string | `"origin"` | Git remote pushed before opening the PR. |
| `forge.agentHandle` | string | `"chise-maru"` | Forge handle (without the `@`) the agent is pinged under on PRs; `respond-to-mentions` responds to mentions of it. |
| `harness.implement.kind` | `"claude"` \| `"codex"` \| `"opencode"` \| `"omp"` | `"claude"` | Fallback harness configuration for runs not routed through a worker. |
| `harness.implement.model` | string | *(harness default)* | Model name passed through to the harness, e.g. `"claude-opus-5"`. |
| `harness.implement.effort` | string | *(harness default)* | Reasoning effort passed through (e.g. `low`/`medium`/`high`/`xhigh` for claude). |
| `harness.implement.permissions` | `"workspace-write"` \| `"bypass"` | `"workspace-write"` | Least blast radius that still lets an unattended agent work. `bypass` disables the harness's own permission system entirely — a worktree is isolation, not a sandbox. |
| `harness.implement.extraArgs` | string[] | `[]` | Extra argv appended to the harness invocation. |
| `harness.triage.kind` | `"claude"` \| `"codex"` \| `"opencode"` \| `"omp"` | `"claude"` | Harness that decides what to do with unclaimed tasks the runner skips. It reads task context and reports a structured decision; it never touches the repository. |
| `harness.triage.model` | string | *(harness default)* | Same shape as `harness.implement.model`. |
| `harness.triage.effort` | string | *(harness default)* | Same shape as `harness.implement.effort`. |
| `harness.triage.permissions` | `"workspace-write"` \| `"bypass"` | `"workspace-write"` | Same shape as `harness.implement.permissions`. |
| `harness.triage.extraArgs` | string[] | `[]` | Same shape as `harness.implement.extraArgs`. |
| `loop.prCheckIntervalSec` | integer >= 1 | `300` | How often the PR conflict watcher scans open PRs and dispatches a resolution agent per one conflicting with `repo.baseBranch`. Each PR is only attempted once per head SHA, so the default 5 minutes stays inside GitHub REST rate limits. |
| `loop.stallWatchIntervalSec` | integer >= 1 | `300` | How often the stall watcher scans in-progress tasks for a worker that stopped heartbeating. Only reads the local store, so the default 5 minutes is cheap. |
| `loop.epicCloseIntervalSec` | integer >= 1 | `300` | How often `amagi serve` closes beads epics eligible under `bd epic close-eligible`. |
| `loop.stallTimeoutSec` | integer >= 60 | `3600` | How long a task may sit in an in-progress state with no worker heartbeat before the stall watcher reclaims it: it releases the tracker claim so the issue is ready again and parks the task back to `claimed`, keeping the worktree for the next worker to resume. |
| `loop.doomEnabled` | boolean | `true` | Doom-loop guard: the stall watcher also scans tasks with a live worker for busy-but-not-progressing agents and stops the run. Set false to disable. |
| `loop.doomToolWindowSec` | integer >= 1 | `600` | Repeated near-identical tool calls (same command or file) within this many seconds trip the guard. |
| `loop.doomToolRepeat` | integer >= 2 | `20` | How many near-identical tool calls within the window trip the guard. |
| `loop.doomDiffWindowSec` | integer >= 60 | `1800` | A live worker whose worktree diff has not changed for this many seconds trips the guard. |
| `loop.questionTimeoutSec` | integer >= 10 | `540` | How long `amagi ask` itself blocks for an answer before returning control to the agent. Kept under the 600s Bash timeout harnesses impose on tool calls. |
| `loop.questionParkTimeoutSec` | integer >= 1 | `3600` | How long the runner waits, with the agent parked, for a human to answer via the dashboard or CLI before escalating to `needs_human`. |
| `loop.contextWarnTokens` | integer >= 0 | `160000` | Input context (input + cached tokens) at which a run is flagged: the runner appends a `context.warn` event once the run's peak context reaches it. Kept under `loop.contextMaxTokens`. |
| `loop.contextMaxTokens` | integer >= 0 | `200000` | Input context at which a run is stopped: crossing it kills the current agent process and restarts it with a fresh session in the same worktree instead of letting the harness degrade. |
| `loop.contextMaxRestarts` | integer >= 0 | `1` | How many fresh-context restarts a task gets after a run trips `loop.contextMaxTokens`, before escalating to `needs_human`. Each restart reuses the worktree and claim and hands the new session a synthesized handoff of what was done. `0` keeps the hard-kill behavior. |
| `loop.contextOverrides.<harness>.warnTokens` | integer >= 0 | *(falls back to `loop.contextWarnTokens`)* | Per-harness soft limit, keyed by harness kind (`claude`/`codex`/`opencode`/`omp`), for harnesses whose context window differs. |
| `loop.contextOverrides.<harness>.maxTokens` | integer >= 0 | *(falls back to `loop.contextMaxTokens`)* | Per-harness hard limit, keyed by harness kind, for harnesses whose context window differs. |
| `services.start` | string \| null | `null` | Shell command that starts containers for worktree setup and Terminal steps (database, queue). Runs on the host from the repository checkout, so it must be idempotent (`compose up -d --wait`). Linux only. |
| `services.stop` | string \| null | `null` | Shell command that removes them again (`compose down -v`), run when the worktree is removed. Required with `services.start`. |
| `services.ports` | integer[] | `[]` | Ports available to setup and worktree Terminal steps on `127.0.0.1`. Each is forwarded to the host port in `AMAGI_PORT_<port>`, where `services.start` must publish it. |
| `notify.desktop` | boolean | `true` | Send desktop notifications via `notify-send` (best effort; a missing binary is silently ignored). |
| `notify.ntfyTopic` | string \| null | `null` | [ntfy](https://ntfy.sh) topic to publish task events to. Unset disables ntfy notifications. |
| `notify.ntfyServer` | string | `"https://ntfy.sh"` | ntfy server base URL, for self-hosted instances. |
| `server.host` | string | `"127.0.0.1"` | Bind address for `amagi serve` and the address the CLI (`amagi ask`) talks to. |
| `server.port` | integer | `7777` | Port for `amagi serve`. |

Repository setup does not require check commands. Existing `[checks]` tables
are ignored. To keep running a command, add a Terminal step in each workflow
that needs it. See [Workflows](#workflows) for where to connect it.

In the dashboard, choose **Add repository**, enter an existing server checkout,
and follow Connection, Tracker, then Activation. Readiness errors link to the
relevant settings. Repository settings share a single selection; Global,
Credentials, Workers, and Profiles apply across repos.

**Warnings** below **Live** shows failed readiness checks for the current
repository scope and links to repository settings. A missing Beads database
appears here instead of as a load error in Tasks or Inbox.
**Hide banner** remembers the choice in this browser without dismissing the
warnings or unblocking work. Open **Warnings** and choose **Show banner** to
restore it.

The server's registered-repository list is stored in
`$XDG_STATE_HOME/amagi/registry.json` (or `~/.local/state/amagi/registry.json`).
Each new entry starts with `workers` and `watchers` paused until explicitly
activated. Existing entries retain their participation flags; legacy entries
without flags still default to `true`. `workers` controls whether that repository's tasks can be dispatched by
the automatic queue; `watchers` controls whether its background pollers and
watchers run. Change these flags in the dashboard's repository controls.

`loop.maxParallel` no longer sets capacity or creates that many workers. On
the first `amagi serve` run when the global config has no worker table, Amagi
uses the old `harness.implement` kind, model, effort, and seat to create one
enabled worker. Add or remove worker entries to change the fleet;
`amagi config` reports when the ignored old setting is still present.

`server.host`/`server.port` are read from the global config only: `serve` hosts every
registered repo, so there is no single repo config to draw them from.

### Example

```toml
# .amagi/config.toml
[repo]
baseBranch = "main"
setupCmd = "bun install"

[tracker]
kind = "beads"

[forge]
kind = "github"
remote = "origin"
```

### Services

On Linux, setup and Terminal steps in coding workflows run in their own network namespace: they have
outbound internet access, but no host loopback port is reachable from inside,
so parallel tasks cannot share or collide on a database. Agents stay on the
host network. A repository that needs containers declares how to start them;
`start` and `stop` see `COMPOSE_PROJECT_NAME` (one per worktree) and
`AMAGI_PORT_<port>` (a free host port per entry of `ports`), which works with
both `docker compose` and `podman-compose`:

```toml
[services]
start = "DB_PORT=127.0.0.1:$AMAGI_PORT_5432 docker compose -p $COMPOSE_PROJECT_NAME -f compose.test.yml up -d --wait db"
stop = "docker compose -p $COMPOSE_PROJECT_NAME -f compose.test.yml down -v"
ports = [5432]
```

with `compose.test.yml` publishing `"${DB_PORT:-5432}:5432"`. Checks then
connect to `127.0.0.1:5432` as they would locally. The services live from the
worktree's first setup or check until the worktree is removed.

### Other environment variables

| Variable | Effect |
| --- | --- |
| `GH_TOKEN` / `GITHUB_TOKEN` | The bot's GitHub token, exported into the Amagi process environment. Used for the `github` tracker/forge: `gh` runs against an Amagi-owned `GH_CONFIG_DIR` with this token (no `gh auth` state) and the remote is rewritten to push/fetch over HTTPS so an unattended run never prompts for an SSH passphrase. |
| `GITLAB_TOKEN` | The bot's GitLab token for the `gitlab` forge. `glab` runs against an Amagi-owned `GLAB_CONFIG_DIR` with this token (no `glab auth` state); the host comes from the repo's remote. |
| `FORGEJO_TOKEN` | The bot's Forgejo token for the `forgejo` tracker/forge. Amagi provisions a dedicated tea login from it into its own XDG config profile (no `tea login` step). `GITEA_SERVER_URL` (or the repo's origin remote) supplies the server URL. |
| `AMAGI_DB` | Overrides the SQLite store path (default: one per repo under `$XDG_STATE_HOME/amagi/repos/`). Mainly for tests and running multiple isolated instances. |
| `AMAGI_TASK_TOKEN` | Set by the runner in the harness's environment; `amagi ask` uses it to authenticate its request to the server. Not meant to be set by hand. |
| `XDG_CONFIG_HOME` / `XDG_STATE_HOME` / `XDG_CACHE_HOME` | Standard XDG overrides that relocate the global config, the SQLite store, and the default worktree root, respectively. |

Forge credentials never reach harness agents: token env vars are stripped from the agent's environment and `gh`/`tea` are pointed at empty Amagi-owned config dirs (`$XDG_STATE_HOME/amagi/forge/agents/`), so an agent that tries the forge fails closed instead of inheriting the operator's or the bot's stored login.

For OpenCode with a local provider, select the provider/model name OpenCode already knows and, when NixOS wraps the default executable, set `bin` to the unconfined wrapper:

```toml
[harness.implement]
kind = "opencode"
bin = "opencode-unconfined"
model = "local/deepseek-ai/DeepSeek-V4-Flash-0731"
permissions = "bypass"
```

`permissions = "bypass"` passes `--auto` to OpenCode. The agent runs in Amagi's dedicated worktree, but OpenCode's own permission checks are otherwise disabled.

`bin` also takes an argv prefix, so a wrapper that would otherwise live in a shell alias needs no script: `bin = ["bwrap", "--ro-bind", "/", "/", "claude"]`. Amagi spawns it without a shell and appends the harness arguments.

### Workflows

Open **Workflows** to see saved workflows in the **All workflows** tab. Select a name or click **Edit** in its row to open it in **Workflow editor**. Click **New workflow** to start with just Start. Saving or reopening a workflow preserves its steps and connections without running it.

In **Atoms**, browse groups by purpose and edit the selected atom on the right. Search by name or description, or filter by Built-in or Saved. To move a saved atom to another group, edit **Atom category** and save. Use an existing category, type a new one, or clear the field for **Uncategorized**. This does not change the workflow's Task or Chore category.

Click **New blank atom** to start without a template. Amagi saves a new atom as a Chore workflow with one Terminal step connected directly to Start and no outgoing wires. Saving does not run the command.

Use **Description (optional)** to add a note under the atom's name in the list. Clear the field and save to remove the description.

The built-in **Start Podman container** atom starts a named container without network access. **Start network-enabled Podman container** opts into a private Podman network. Both use a local image and pair with **Stop Podman container**. On their own they do not change where subsequent steps run. Select an atom to inspect its command and inputs, then click **Save as atom** to save a reusable copy.

To run a Terminal step in a workflow-owned sandbox, set its **Sandbox image** in the inspector. This also works for a Workflow step containing only Terminal steps. Choose an image already available to Podman on the Amagi host that provides `/bin/sh` and `/bin/sleep infinity`. Consecutive steps using the same image share a container. Amagi removes it on leaving the sandbox, command failure, cancellation, or workflow completion. Re-entering starts a fresh container.

Sandboxed commands get the declared workflow inputs, but no host mounts or network. They cannot see the host checkout. Step positions only affect display, not execution. Agent and Human steps keep their usual behavior. The workflow lab does not launch Podman containers.

The **Create Beads issue**, **Create GitHub issue**, **Create GitLab issue**, and
**Create Forgejo issue** atoms take `ISSUE_TITLE`, `ISSUE_BODY`, and an explicit
target: a local Beads workspace path, a GitHub repository, a GitLab project URL,
or a Forgejo login and repository. Install the matching CLI (`bd`, `gh`, `glab`,
or `tea`) where Amagi runs. The forge CLIs need their own authentication with
permission to create issues. Run the saved atom from **Workflow editor** or
include it in a workflow to create the issue.

The table counts nodes by type, excluding Start. Node totals include disconnected nodes. **Max steps** is the longest path from Start that does not visit a node twice.

See [ADR 0001](docs/adr/0001-workflow-editor-has-three-step-types.md) for the workflow composition rule.

Copy the editor URL to reopen a saved workflow directly or share it with another dashboard user. Use **Delete** in a row to remove one workflow, or select checkboxes and use **Remove selected** to remove several. Workflows with active triggers remain in the table until you disable their triggers.

Drag empty canvas to pan, use the zoom controls or **Fit** to see all visible steps, and drag a step to move it. Arrow keys move a focused step. Select a step to edit its title and instructions.

Drag the divider between the canvas and inspector to resize the right column, or focus it and use the Left and Right arrow keys. Step instructions fill the remaining inspector height. Scroll the inspector on short screens to reach the controls below.

Use **+ Add step** to create a node with no outgoing connections. It appears to the right of the selected node on the same row when space allows. Choose **Terminal**, **Human**, **Agent**, **Workflow**, or **Atom** in the inspector.

Choose **Atom** for a built-in or saved atom, or **Workflow** for a saved workflow. The Atom picker uses the same categories as the Atoms view. Both step types save a copy of the source as one node and add its required inputs to Start. Later edits to the source do not change the copy. Connect the node's outcomes to continue when the copied steps finish or fail. The Run tab records the steps it actually executes.

Workflows that need their own built-in task pipeline or demo action cannot be nested. One-off coding workflows cannot use sources that require inputs or issue actions.

**Add connection** adds a name field. The node previews the name as you type. Double-click a connection label or click the pencil on its right to edit the name in the inspector. Click **Save** beside **Remove**, or press **Enter** in the field, to apply that name. Click an output and then its destination, or drag an output to the destination's input. Wires determine execution order.

A one-shot Agent with no named connections has one default output. Wire it to continue to the next step whether the Agent succeeds or fails. The Run tab still records failures. Adding a named connection replaces the default output. Cancellation and time or cost limits still stop the run.

Select a wire and click **Delete connection** or press **Delete** to disconnect it without removing either step. Use **Undo** or **Ctrl+Z** (**Cmd+Z** on macOS) to undo edits in the current draft. Reconnect any required built-in outcomes before saving or running the workflow.

New steps default to `Agent #1`. Changing the type updates the default title, and selecting a source uses its name. You can rename a step in the inspector.

Select an outcome and use **Insert workflow** to copy a compatible saved workflow into that connection. Copied steps keep their internal branches, and successful exits resume the original destination. On a canvas with only Start, insert at Start to replace the graph with a copy of a saved workflow. Copies do not change when the source is edited.

Start, plan review, either plan approval outcome, implementation, review fixes, and PR preparation can lead to custom steps. A connected custom path must return to the next required built-in step or park the task. Routes cannot bypass approval, worktree safety, or review on the way to publishing.

Output from steps between **Approve** and **Implement** gives the implementer context without changing the approved plan.

To run tests or lint, add a **Terminal** step after **Implement**, with its successful output connected to **Worktree safety**. Connect **Fix findings** to the same step to run it after review fixes. Connect Start to a Terminal step that leads to **Draft plan** for a baseline command. A nonzero exit follows the step's failure connection or parks the task when it is unwired. A Terminal step reached from Start can also end a standalone workflow by leaving its completed outcome unwired.

To print an input, declare `XYZ` on Start, connect Start to a Terminal step, and set its command to `printf '%s\n' "$XYZ"`. Leave the Terminal step's outputs unwired and save. **Run workflow** lets you supply the values for a standalone terminal workflow and displays its output. Amagi passes values as environment variables without inserting them into the command text. Each run is limited to 30 seconds and 64 KiB of combined output.

Saving preserves step instructions, positions and connections. You can keep editing while a workflow runs. Switching workflows or leaving with unsaved edits asks whether to discard them.

Workflows are shared across repositories. Open **Start task** on a ready task and pick a saved workflow or customize one. Coding workflows require a harness and model, and still stop for plan approval. Saved workflows with inputs or issue actions run without an agent; supply any declared inputs before starting. Their Terminal steps run in the repository checkout, not a coding worktree.

The task's **Run** tab follows the steps actually taken, including repeated visits after review fixes. Select a visit to read its own output while the run continues. Step outcomes and logs remain available after the run ends or the page reloads.

Set a custom Agent step's **Execution mode** to **Discussion**. When the workflow reaches it, open the task's **Run** tab and send an opening message in the chat window. The agent does not start before you send it, so no separate Human step is needed. Replies resume the same session without holding a seat while waiting for you. Open **Review handoff summary**, write or edit the summary, then select **Finish discussion** to send it to the next step. Expand **Step log** below the chat to see agent output. The conversation remains in the run history, but a server restart interrupts the live step.

Discussion is read-only unless you choose the writable mode in a standalone task workflow. In writable mode the agent can edit files in the workflow's checkout, but the workflow does not commit or publish those edits. Harness slash commands are still disabled. Describe the interview you want in **Agent instructions**.

#### Start a standalone task

Open **Tasks → New task**, select a repository and a saved Task workflow, then click **Start task**. Connect Start to the first step before launching. The task runs the connected Agent, Human and Terminal steps in the selected checkout. To isolate changes in a new Git worktree, enable **Create a separate worktree** on Start in the workflow editor. The **Execution profile** fields use the repository's harness, model, and effort by default. Override them before starting if needed. When choosing a different harness, leave model or effort blank to use that harness's defaults. A Discussion keeps the launch profile across replies.

If the workflow declares a `TOPIC` input, the launch form shows it as an optional **Title**.
Leave it blank to use the first six words of `DESCRIPTION`, if provided, or the workflow name.

The **Run** tab shows the workflow steps, their outcomes and their output. Amagi does not create an issue.

To file a tracker issue instead, select **File an issue instead** in the workflow picker. Filing alone does not run the workflow or prepare a workspace.

#### Run a Codex Agent in Podman

Create a standalone Task workflow with this order:

1. **Prepare worktree** Atom.
2. **Start network-enabled Podman container** Atom.
3. One-shot **Agent**.
4. **Stop Podman container** Atom.
5. **Remove worktree** Atom.

Use the built-in atoms without changing their commands. Leave **Create a separate worktree** off, since the first atom prepares the worktree. Connect the success outcomes in order and leave the last atom's output unwired. At launch, select **Codex** and the model you want, for example `gpt-6-luna`.

Provide `REPO_PATH` for the selected repository, `WORKTREE_PATH` for a new absolute path beneath `repo.worktreeRoot`, and `WORKTREE_REF` for a local commit or ref. Set `SANDBOX_IMAGE` to a trusted local image with `/bin/sh`, `sleep`, and `codex` on `PATH`. `SANDBOX_NAME` labels the container. Amagi generates a unique container name for the run.

Run Amagi with rootless Podman. On the Amagi host, as the user running Amagi, create a Podman secret from an API-key-only Codex `auth.json`. Set `CODEX_AUTH_FILE` in your shell to the absolute path of that file, then run:

```bash
podman secret create amagi-codex-auth "$CODEX_AUTH_FILE"
```

Use a dedicated key and only workflows and images you trust. Code inside the container can read the mounted credential. Do not put the credential in a workflow input. The Agent runs with the worktree mounted read-only and writes its native output to the task's **Run** tab. Amagi removes the container before removing the worktree, including if the Agent fails or the task is stopped.

#### Run on ready Beads issues

To enable a trigger, send `PUT /api/workflows/triggers/{repo}` with `{"workflowId":"<saved workflow ID>","label":"amagi:implement"}` for a Beads repository with workers enabled. Get repository keys from `GET /api/workflows/triggers` and workflow IDs from `GET /api/workflows`. Only ready issues with the exact label can start, including matching issues already in the backlog. An older trigger without a label stays paused. Send `DELETE /api/workflows/triggers/{repo}` to stop new claims without interrupting work already started.

Use a routing label only if everyone who can apply it is trusted to queue work for that repository.

Use **Tasks → New task → File an issue instead** to file and queue a Beads issue. Choose **File issue** to leave the issue unqueued or **File and queue** to apply the trigger label in the same Beads create. The worker starts the saved workflow once Beads marks the issue ready. Coding workflows still wait for plan approval before implementation.

If the workflow declares inputs on Start, **File and queue** asks for their values. **File issue** does not require or save them. Amagi stores the values as Beads metadata in the same create call as the routing label. Do not put secrets in workflow inputs.

To queue an issue outside Amagi, include the required label and `workflowInputs` metadata:

```bash
bd create "Print a greeting" --labels amagi:implement --metadata '{"workflowInputs":{"XYZ":"hello"}}'
```

If a required input is missing or invalid, `GET /api/workflows/triggers` reports the issue ID and input name. The issue stays unclaimed while other queued issues can run. Correct its `workflowInputs` with `bd update <id> --metadata <json>` (include any other existing metadata keys). The worker picks it up on a later poll.

For an existing workflow with **Open merge request**, declare `BRANCH` on Start and set it to the name of a prepared local branch. The action requires changes against the repository's configured base and publishes without force-pushing. If the workflow also has **Close issue**, wire it after **Open merge request** to close the Beads issue once the MR opens and record its URL. If the run opens no MR and does not close the issue, the worker releases its claim. The worker does not replay a recorded issue automatically.

Live standalone commands run in the Amagi server's working directory. Issue-triggered terminal commands run in the registered checkout. Run only trusted commands.

#### Try workflows locally

Run this from the Amagi checkout on Linux with bubblewrap (`bwrap`) and user namespaces:

```bash
just workflow-lab
```

Open the login URL it prints. The lab starts on a separate loopback port with a temporary Git repository, mock issues, and mock merge requests. It uses no registered repositories, tracker credentials, or agents. Terminal steps run inside the mock repository without network access or the host home directory.

1. Save a workflow and enable a trigger through the API using `workflow-lab` as the repository key. For API requests, send the operator key printed by the lab in the `X-Amagi-Secret` header.
2. Send `POST /api/workflows/triggers/workflow-lab/test` with `{"title":"Test run","label":"amagi:implement","inputs":{}}`, using your trigger label and any required inputs. Find the result in `runs` from `GET /api/workflows/triggers`.
3. For an MR workflow, use `demo/change` to open a mock MR with a real Git diff, or `main` to test the empty-diff failure. Click the mock MR link to inspect the diff.

Ctrl+C stops the lab and deletes its repository, saved workflows, and run history.

#### Run from the CLI

The CLI still accepts a prompt-only JSON file. Prompt-only files and older saved workflows get the same default layout and routes: an approved plan goes to implementation, retryable findings go to the fixer, and a clean review goes to the demo. To use edited routes on the CLI, pass the saved workflow object's `workflow` value, including its `graph`, in the JSON file.

```bash
amagi run bd-1234 --harness codex --model MODEL --workflow workflow.json
```

```json
{
  "plan": "Read the task and propose a plan with acceptance checks.",
  "planReview": "Review the plan against the task and repository. Return a revised plan if needed.",
  "implement": "Implement the approved plan. Keep existing behavior outside its scope.",
  "review": "Check the change against the approved plan and report blocking findings.",
  "maxReviewRounds": 3,
  "demo": "Record a short demo of the acceptance checks.",
  "pullRequest": "Describe what changed and how to verify it."
}
```

Planning and plan review are read-only. Read the proposal and select **Approve** or **Reject** before implementation starts. For a standalone CLI run, approve at the terminal prompt. For a server run, approve in the dashboard or use `amagi answer` with the question ID shown by `amagi status`.

The runner follows the workflow's outcomes and enforces approval, worktree safety, and review limits. A workflow may park an approved plan, park a clean review or retryable findings, or skip the demo after a clean review. If the demo runs, Amagi includes demo notes and links any clips the forge accepts. A failed demo parks the task without discarding its work. Amagi owns the commit, push and PR or MR creation. It does not merge the request.

### Interrupting and restarting a task

On a running dashboard workflow, select **Pause step** while the agent is active. Wait for **Paused**, then enter guidance and select **Resume step**. Amagi stops the agent before accepting guidance, keeps the worktree and completed steps, and resumes the same step in the existing session when available. It starts a fresh session in that worktree if the prior session is unavailable. The paused run retains its slot. Pause is for a live server run; it does not survive a server restart.

Stop and start again to reuse the task's worktree. The new start requires an explicit harness, model and workflow:

```bash
amagi stop bd-1234
amagi continue bd-1234 --harness codex --model MODEL --workflow workflow.json
```

In the dashboard, Reclaim releases the task for a new manual start, while Reset also discards its worktree. Both ask for confirmation before changing the task. Closing a task or its PR requires a reason. No restart skips plan approval.

### Task attachments

Attachments are operator reference files (an HTML mockup, a sample payload) that must stay out of the target repo. The agent's sandbox only sees the worktree, so amagi snapshots them into its own store, `$XDG_STATE_HOME/amagi/attachments/<repo-hash>/<task-id>/` (default `~/.local/state`; the hash is the first 16 hex of the sha256 of the main checkout's real path), and copies them into the worktree for the run.

Three ways to attach:

- **CLI**: `amagi attach bd-1234 mock.html assets/` copies files or directories as they are at that moment; `amagi attach bd-1234` lists; `amagi attach bd-1234 --remove mock.html` removes. Run it from inside the repo checkout.
- **Dashboard**: the task page's Spec tab has an Attachments section to upload ("Attach files"), download (always as a download, never rendered inline) and remove (×). It also lists paths declared in issue metadata. Over the API: `GET`/`POST /api/repos/:repo/tasks/:id/attachments` (list returns `{attachments: [{name, bytes, directory}], declared}`; POST is multipart, repeatable field `file`, operator session required) and `GET`/`DELETE /api/repos/:repo/tasks/:id/attachments/:name`.
- **Beads metadata**: an `attachments` key with paths relative to the main checkout, as a JSON array, a JSON-array string, or a comma/newline list:

  ```bash
  bd update bd-1234 --metadata '{"attachments":["docs/mock.html"]}'
  bd update bd-1234 --set-metadata attachments=docs/a.html,docs/b
  ```

  Declared paths are re-copied into the store at every run start, so edits are picked up on retries. A missing path, a path resolving outside the checkout (symlinks included), a path inside `.git`, or two paths with the same basename fail the run before any agent starts.

In the worktree, attachments live under `.amagi-attachments/<name>`, read-only (0444), excluded from git through the repo-local `info/exclude` (like `.amagi-tmp`), and never committed.

The implement, viability-check, review, and mention fix-PR prompts point the agent at them, including when the task names a same-named file elsewhere (e.g. `../docs/x.html`). Conflict resolution, pointless-PR, demo and redo-PR flows do not get attachments.

## Packages

| Package | Purpose |
| --- | --- |
| `@amagi/core` | Runner, drivers, store, and event feed |
| `@amagi/cli` | The `amagi` command line |
| `@amagi/server` | HTTP + SSE event server |
| `@amagi/dashboard` | Web dashboard (React) |
| `@amagi/tui` | Terminal dashboard (Ink) |
