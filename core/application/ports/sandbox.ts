export type SandboxLevel = "full" | "limited"

export type SandboxErrorCode =
  | "sandbox_timeout"
  | "sandbox_exec_failed"
  | "sandbox_output_limit"
  | "sandbox_binary_missing"

export interface SandboxErrorOpts {
  readonly code: SandboxErrorCode
  readonly command: string
  readonly message: string
  readonly errnoCode?: string
  readonly stderr?: string
}

export class SandboxError extends Error {
  readonly code: SandboxErrorCode
  readonly command: string
  readonly errnoCode?: string
  readonly stderr?: string

  constructor(opts: SandboxErrorOpts) {
    super(opts.message)
    this.name = "SandboxError"
    this.code = opts.code
    this.command = opts.command
    this.errnoCode = opts.errnoCode
    this.stderr = opts.stderr
  }
}

export interface SandboxLimits {
  readonly timeoutMs: number
  readonly maxBufferBytes: number
  readonly cpuSeconds?: number
  readonly memoryBytes?: number
  readonly fileSizeBytes?: number
  readonly maxProcs?: number
}

export interface SandboxExecOptions {
  readonly cwd?: string
  readonly outDir?: string
  readonly limits?: Partial<SandboxLimits>
  readonly extraEnv?: Readonly<Record<string, string>>
}

export interface SandboxExecResult<T extends string | Uint8Array = string> {
  readonly stdout: T
  readonly stderr: string
  readonly exitCode: number
  readonly sandboxLevel: SandboxLevel
}

export interface SandboxRunner {
  probe(): Promise<SandboxLevel>
  exec(bin: string, args: readonly string[], options?: SandboxExecOptions): Promise<SandboxExecResult>
  execBuffer(
    bin: string,
    args: readonly string[],
    options?: SandboxExecOptions,
  ): Promise<SandboxExecResult<Uint8Array>>
}

export interface FakeSandboxOptions {
  readonly level?: SandboxLevel
  readonly handler?: (
    bin: string,
    args: readonly string[],
    options?: SandboxExecOptions,
  ) => Promise<{ readonly stdout: string | Uint8Array; readonly stderr?: string; readonly exitCode?: number }>
}

export function createFakeSandboxRunner(options: FakeSandboxOptions = {}): SandboxRunner {
  const level: SandboxLevel = options.level ?? "limited"

  async function run(bin: string, args: readonly string[], execOpts?: SandboxExecOptions) {
    if (options.handler) {
      const res = await options.handler(bin, args, execOpts)
      return {
        stdout: res.stdout,
        stderr: res.stderr ?? "",
        exitCode: res.exitCode ?? 0,
        sandboxLevel: level,
      }
    }
    if (bin === "/bin/echo" || bin === "echo") {
      return { stdout: `${args.join(" ")}\n`, stderr: "", exitCode: 0, sandboxLevel: level }
    }
    throw new SandboxError({
      code: "sandbox_binary_missing",
      command: bin,
      message: `Fake binary not configured: ${bin}`,
      errnoCode: "ENOENT",
    })
  }

  return {
    probe: () => Promise.resolve(level),
    async exec(bin, args, execOpts) {
      const r = await run(bin, args, execOpts)
      const stdout = typeof r.stdout === "string" ? r.stdout : Buffer.from(r.stdout).toString("utf8")
      return { stdout, stderr: r.stderr, exitCode: r.exitCode, sandboxLevel: r.sandboxLevel }
    },
    async execBuffer(bin, args, execOpts) {
      const r = await run(bin, args, execOpts)
      const stdout = typeof r.stdout === "string" ? new Uint8Array(Buffer.from(r.stdout, "utf8")) : r.stdout
      return { stdout, stderr: r.stderr, exitCode: r.exitCode, sandboxLevel: r.sandboxLevel }
    },
  }
}
