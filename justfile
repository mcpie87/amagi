# Run all checks (lint, typecheck, build, test)
default: check

# Show what each recipe does and when to run it
help:
    just --list

# Install dependencies (run first after cloning)
install:
    bun install

# Run all checks: lint, typecheck, build, test
check: lint typecheck build test

# Lint and format-check the code, the amagi commit messages not on main yet, and ADR numbering
lint:
    bun x biome check .
    bun run scripts/lint-commits.ts
    bun run scripts/lint-adrs.ts

# Auto-fix formatting and lint issues
fmt:
    bun x biome check --write .

# Type-check the TypeScript code without emitting
typecheck:
    bun x tsc --noEmit

# Build the dashboard package
build:
    cd packages/dashboard && bun run build

# serve.test.ts fetches real files under packages/dashboard/dist, which is
# gitignored build output, not checked-in source.
# Run the tests (builds dashboard dist first)
test: build-dashboard
    bun run scripts/run-tests.ts --parallel=8

# Run dashboard browser tests against the isolated fixture
test-e2e:
    VITE_API_BASE='' just build-dashboard
    node node_modules/@playwright/test/cli.js test

# Build dashboard dist (needed before test)
build-dashboard:
    bun run --filter @amagi/dashboard build

# Verify a clean-room install (fresh node_modules strictly from the lockfile)
# still builds the dashboard. Catches a dep added to package.json without a
# bun.lock update, or an import that only resolves because a stale node_modules
# happens to have the package. Run as part of merge validation, not local dev.
fresh-check:
    rm -rf node_modules packages/*/node_modules
    bun install --frozen-lockfile
    bun run --filter @amagi/dashboard build

# Show the bot's status
status:
    bun run packages/cli/src/index.ts status

# Serve the API and dashboard (dev, watch mode). With nix, always inside the
# flake dev shell: a stale direnv env would leave the server without pasta.
serve:
    if command -v nix >/dev/null 2>&1; then exec nix develop -c bun serve; else exec bun serve; fi

# Start a node from the TypeScript source while developing. With nix, inside
# the flake dev shell: Terminal and setup steps need pasta and bwrap.
node-start config:
    if command -v nix >/dev/null 2>&1; then exec nix develop -c bun run packages/cli/src/index.ts node start --config "{{config}}"; else exec bun run packages/cli/src/index.ts node start --config "{{config}}"; fi

# Build and run the isolated workflow lab (Linux with bubblewrap)
workflow-lab:
    exec bun --no-env-file run packages/server/src/workflow-lab.ts

# Terminal view of the queue, task detail, and pending questions
tui:
    bun run packages/cli/src/index.ts tui

# Start a named task with a workflow JSON file. Plan approval needs a terminal.
# `just run TASK --harness claude --model MODEL --workflow workflow.json`
[arg('model', long='model', help='model to pass to the harness')]
[arg('effort', long='effort', help='reasoning effort to pass to the harness')]
[arg('harness', long='harness', help='harness kind (claude/codex/opencode/omp)')]
[arg('workflow', long='workflow', help='path to a task workflow JSON file')]
run $task $harness $model $workflow $effort='':
    set -- "$task" --harness "$harness" --model "$model" --workflow "$workflow"; \
    if [ -n "$effort" ]; then set -- "$@" --effort "$effort"; fi; \
    exec bun run packages/cli/src/index.ts run "$@"

# List open PRs that are currently mergeable, for the configured forge
mergeable-prs:
    bun run packages/cli/src/index.ts mergeable-prs

# Interactively draft and create a task without starting implementation
new:
    bun run packages/cli/src/index.ts new
