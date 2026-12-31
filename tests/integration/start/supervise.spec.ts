import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { CONFIG_KEYS } from "../../../core/config/schema"
import { spawnGuardedAsync } from "../../helpers/spawn"

async function waitForFileMatch(filePath: string, needle: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!readFileSync(filePath, "utf8").includes(needle)) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${needle}`)
    await new Promise((r) => setTimeout(r, 25))
  }
}

describe("supervisor --role all failure propagation", () => {
  it("AC-23: under --role all, killing either child stops the other and exits non-zero within 30 s", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-supervise-"))
    try {
      const driverPath = path.join(tmp, "supervise-driver.mts")
      writeFileSync(
        driverPath,
        `
        import { runStartSupervisor } from ${JSON.stringify(path.resolve(process.cwd(), "cli/start.ts"))};

        const [dataRoot, killTarget, traceFile] = process.argv.slice(2);
        const childCode = (role: string) =>
          \`const fs = require("node:fs"); fs.appendFileSync(\${JSON.stringify(traceFile)}, \${JSON.stringify(role + ":start\\n")}); process.on("SIGTERM", () => { fs.appendFileSync(\${JSON.stringify(traceFile)}, \${JSON.stringify(role + ":sigterm\\n")}); process.exit(0); }); setInterval(() => {}, 1000);\`;

        const sup = await runStartSupervisor({
          dataRoot,
          role: "all",
          host: "127.0.0.1",
          port: 0,
          spawnWeb: () => ({ command: process.execPath, args: ["-e", childCode("web")] }),
          spawnWorker: () => ({ command: process.execPath, args: ["-e", childCode("worker")] }),
          waitForWebReady: () => Promise.resolve(),
        });

        const { readFileSync } = await import("node:fs");
        const bothStarted = setInterval(() => {
          const trace = readFileSync(traceFile, "utf8");
          if (!trace.includes("web:start") || !trace.includes("worker:start")) return;
          clearInterval(bothStarted);
          const target = killTarget === "web" ? sup.children.web : sup.children.worker;
          target?.kill("SIGKILL");
        }, 50);

        const code = await sup.waitForExit();
        process.exit(code);
        `,
        "utf8",
      )

      const tsxBin = path.resolve(process.cwd(), "node_modules/.bin/tsx")
      for (const target of ["web", "worker"] as const) {
        const other = target === "web" ? "worker" : "web"
        const traceFile = path.join(tmp, `trace-${target}.log`)
        writeFileSync(traceFile, "", "utf8")
        const startedAt = Date.now()
        const exitCode = await new Promise<number | null>((resolve, reject) => {
          const child = spawnGuardedAsync(tsxBin, [driverPath, tmp, target, traceFile], {
            cwd: process.cwd(),
            stdio: ["ignore", "pipe", "pipe"],
          })
          child.on("error", reject)
          child.on("exit", (code) => { resolve(code) })
        })
        const trace = readFileSync(traceFile, "utf8")
        expect(trace).toContain("web:start")
        expect(trace).toContain("worker:start")
        expect(trace).toContain(`${other}:sigterm`)
        expect(exitCode, `killing ${target} must cause supervisor to exit non-zero`).not.toBe(0)
        expect(Date.now() - startedAt).toBeLessThan(30_000)
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("tooling: children started under --role all carry no CS_ variable outside the config schema", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-supervise-env-"))
    try {
      const driverPath = path.join(tmp, "env-driver.mts")
      const envFile = path.join(tmp, "child-env.txt")
      const dataRoot = mkdtempSync(path.join(tmp, "root-"))
      writeFileSync(
        driverPath,
        `
        import { runStartSupervisor } from ${JSON.stringify(path.resolve(process.cwd(), "cli/start.ts"))};
        const dump = \`require("node:fs").appendFileSync(${JSON.stringify(envFile)}, Object.keys(process.env).filter((k) => k.startsWith("CS_")).join(" ") + " ")\`;
        const sup = await runStartSupervisor({
          dataRoot: ${JSON.stringify(dataRoot)},
          role: "all",
          host: "127.0.0.1",
          port: 0,
          spawnWeb: () => ({ command: process.execPath, args: ["-e", dump] }),
          spawnWorker: () => ({ command: process.execPath, args: ["-e", dump] }),
          waitForWebReady: () => Promise.resolve(),
        });
        await sup.waitForExit();
        process.exit(0);
        `,
        "utf8",
      )
      writeFileSync(envFile, "", "utf8")
      const tsxBin = path.resolve(process.cwd(), "node_modules/.bin/tsx")
      await new Promise<void>((resolve, reject) => {
        const child = spawnGuardedAsync(tsxBin, [driverPath], { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] })
        child.on("error", reject)
        child.on("exit", () => { resolve() })
      })
      const keys = new Set(readFileSync(envFile, "utf8").split(" ").filter(Boolean))
      expect(keys).toContain("CS_DATA_ROOT")
      const known = new Set<string>(CONFIG_KEYS)
      expect([...keys].filter((k) => !known.has(k) && !known.has(k.replace(/_FILE$/, "")))).toEqual([])
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("AC-23: SIGTERM during supervisor startup before readiness exits 0 and stops spawned children", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-early-sigterm-"))
    try {
      const driverPath = path.join(tmp, "early-sigterm-driver.mts")
      const traceFile = path.join(tmp, "trace.log")
      const webCode = [
        'const fs = require("node:fs");',
        `process.on("SIGTERM", () => { fs.appendFileSync(${JSON.stringify(traceFile)}, "web:sigterm\\n"); process.exit(0); });`,
        `fs.appendFileSync(${JSON.stringify(traceFile)}, "web:start\\n");`,
        "setInterval(() => {}, 1000);",
      ].join(" ")
      writeFileSync(traceFile, "", "utf8")
      writeFileSync(
        driverPath,
        `
        import { runStartCli } from ${JSON.stringify(path.resolve(process.cwd(), "cli/start.ts"))};
        const code = await runStartCli(["--role", "web", "--host", "127.0.0.1", "--port", "0"], {
          dataRoot: ${JSON.stringify(tmp)},
          spawnWeb: () => ({
            command: process.execPath,
            args: ["-e", ${JSON.stringify(webCode)}],
          }),
          waitForWebReady: (_url, _child, signal) =>
            new Promise((resolve) => {
              if (signal?.aborted) { resolve(); return }
              signal?.addEventListener("abort", () => { resolve() }, { once: true })
            }),
        });
        process.exit(code);
        `,
        "utf8",
      )

      const tsxLoader = path.resolve(process.cwd(), "node_modules/tsx/dist/loader.mjs")
      const child = spawnGuardedAsync(process.execPath, ["--import", tsxLoader, driverPath, traceFile], {
        cwd: process.cwd(),
        env: { ...process.env, CS_DATA_ROOT: tmp },
        stdio: ["ignore", "pipe", "pipe"],
      })
      const exitPromise = new Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>(
        (resolve, reject) => {
          child.on("error", reject)
          child.on("exit", (code, signal) => { resolve({ code, signal }) })
        },
      )

      try {
        await waitForFileMatch(traceFile, "web:start", 15_000)
        child.kill("SIGTERM")
        const res = await exitPromise
        expect(res).toEqual({ code: 0, signal: null })
        expect(readFileSync(traceFile, "utf8")).toContain("web:sigterm")
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL")
          await exitPromise
        }
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("AC-23: bin/chart-search runs directly under node without a tsx wrapper child process", () => {
    const cliBin = path.resolve(process.cwd(), "bin/chart-search")
    const script = readFileSync(cliBin, "utf8")
    expect(script).not.toContain("node_modules/.bin/tsx")
    expect(script).toContain("tsx/dist/loader.mjs")
  })

  it("AC-23: SIGTERM sent immediately after spawning the worker child exits 0 cleanly", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-early-worker-sigterm-"))
    try {
      const driverPath = path.join(tmp, "early-worker-driver.mts")
      writeFileSync(
        driverPath,
        `
        import { runStartSupervisor } from ${JSON.stringify(path.resolve(process.cwd(), "cli/start.ts"))};
        const sup = await runStartSupervisor({
          dataRoot: ${JSON.stringify(tmp)},
          role: "worker",
        });
        await new Promise((r) => setTimeout(r, 80));
        const code = await sup.shutdown("SIGTERM");
        process.exit(code);
        `,
        "utf8",
      )
      const tsxLoader = path.resolve(process.cwd(), "node_modules/tsx/dist/loader.mjs")
      const child = spawnGuardedAsync(process.execPath, ["--import", tsxLoader, driverPath], {
        cwd: process.cwd(),
        env: { ...process.env, CS_DATA_ROOT: tmp },
        stdio: ["ignore", "pipe", "pipe"],
      })
      let stderr = ""
      child.stderr?.on("data", (c: Buffer) => { stderr += c.toString("utf8") })
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        child.on("error", reject)
        child.on("exit", (code) => { resolve(code) })
      })
      expect(exitCode, `stderr: ${stderr}`).toBe(0)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
