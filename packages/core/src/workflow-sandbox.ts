import { CommandError, type Exec, type ExecOptions, execOk } from './exec.ts'

export class WorkflowSandbox {
  private current: { image: string; name: string } | undefined

  constructor(private readonly exec: Exec) {}

  close(): Promise<string> | undefined {
    const { current } = this
    if (current === undefined) return
    this.current = undefined
    return execOk(this.exec, ['podman', 'rm', '--force', '--time=0', '--ignore', current.name], {
      timeoutMs: 10_000,
    })
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close()
  }

  async run(image: string, command: string, options: ExecOptions) {
    const began = performance.now()
    if (this.current?.image !== image) {
      const closing = this.close()
      if (closing) await closing
      options.signal?.throwIfAborted()
      const name = `amagi-workflow-${crypto.randomUUID()}`
      const start = [
        'podman',
        'run',
        '--detach',
        '--rm',
        '--network=none',
        '--pull=never',
        '--http-proxy=false',
        '--image-volume=ignore',
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges',
        '--pids-limit=256',
        '--name',
        name,
        '--entrypoint',
        '/bin/sleep',
        '--',
        image,
        'infinity',
      ]
      const result = await this.exec(start, {
        timeoutMs: Math.max(
          1,
          Math.min(10_000, (options.timeoutMs ?? Infinity) - (performance.now() - began)),
        ),
        ...(options.signal && { signal: options.signal }),
      })
      this.current = { image, name }
      options.signal?.throwIfAborted()
      if (result.exitCode !== 0) throw new CommandError(start, result)
    }
    options.signal?.throwIfAborted()
    const { env, timeoutMs } = options
    const remaining = timeoutMs === undefined ? undefined : timeoutMs - (performance.now() - began)
    if (remaining !== undefined && remaining <= 0) {
      await this.close()
      return { exitCode: 124, stdout: '', stderr: 'Sandbox step timed out before execution\n' }
    }
    const result = await this.exec(
      [
        'podman',
        'exec',
        ...Object.keys(env ?? {}).map((name) => `--env=${name}`),
        '--',
        this.current.name,
        '/bin/sh',
        '-c',
        command,
      ],
      { ...options, ...(remaining !== undefined && { timeoutMs: remaining }) },
    )
    if (result.exitCode !== 0) await this.close()
    return result
  }
}
