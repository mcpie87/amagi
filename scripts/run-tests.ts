/**
 * Runs `bun test` non-interactively with a stall watchdog so a hung test or
 * synchronous child process (`Bun.spawnSync`) cannot freeze `just check`
 * indefinitely.
 */
const STALL_MS = Number(process.env.AMAGI_TEST_STALL_MS ?? 60_000)
const args = process.argv.slice(2)

const proc = Bun.spawn(['bun', 'test', ...(args.length > 0 ? args : ['--parallel=8'])], {
  stdin: 'ignore',
  stdout: 'pipe',
  stderr: 'pipe',
  env: {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
  },
})

let lastOutput = Date.now()

async function pump(stream: ReadableStream<Uint8Array>, target: NodeJS.WriteStream) {
  for await (const chunk of stream) {
    lastOutput = Date.now()
    target.write(chunk)
  }
}

const pumps = Promise.all([pump(proc.stdout, process.stdout), pump(proc.stderr, process.stderr)])

const watchdog = setInterval(() => {
  const idleMs = Date.now() - lastOutput
  if (idleMs < STALL_MS) return
  clearInterval(watchdog)
  process.stderr.write(
    `\n[amagi] bun test produced no output for ${Math.round(idleMs / 1000)}s; aborting hung test run (pid ${proc.pid}).\n`,
  )
  const children = Bun.spawnSync(['pgrep', '-af', '-P', String(proc.pid)], {
    stdout: 'pipe',
    stderr: 'ignore',
  })
  const list = children.stdout.toString().trim()
  if (list !== '') process.stderr.write(`[amagi] child processes:\n${list}\n`)
  proc.kill('SIGKILL')
  process.exit(124)
}, 5_000)
watchdog.unref()

const exitCode = await proc.exited
clearInterval(watchdog)
await pumps
process.exit(exitCode)
