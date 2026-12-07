export const prepareWorktreeCommand = `git -C "\${REPO_PATH:?}" worktree add --detach -- "\${WORKTREE_PATH:?}" "\${WORKTREE_REF:?}"`
export const removeWorktreeCommand = `git -C "\${REPO_PATH:?}" worktree remove -- "\${WORKTREE_PATH:?}"`
export const stopSandboxCommand = `podman stop -- "amagi-atom-\${SANDBOX_NAME:?}"`
export const startNetworkSandboxCommand = `podman run --detach --rm --network=private --pull=never --name "amagi-atom-\${SANDBOX_NAME:?}" --entrypoint sleep -- "\${SANDBOX_IMAGE:?}" infinity`
