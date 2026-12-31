import { describe, expect, it } from "vitest"

import { createPosixSandboxRunner } from "../../core/adapters/pdf-poppler/sandbox"
import { createFakeSandboxRunner, type SandboxRunner } from "../../core/application/ports/sandbox"

function runSandboxContract(name: string, create: () => SandboxRunner): void {
  describe(`SandboxRunner contract (${name})`, () => {
    it("probes sandbox level as full or limited", async () => {
      const runner = create()
      const level = await runner.probe()
      expect(["full", "limited"]).toContain(level)
    })

    it("executes a command and returns stdout with sandboxLevel", async () => {
      const runner = create()
      const res = await runner.exec("/bin/echo", ["hello-sandbox"])
      expect(res.exitCode).toBe(0)
      expect(res.stdout.trim()).toBe("hello-sandbox")
      expect(["full", "limited"]).toContain(res.sandboxLevel)
    })

    it("returns binary stdout via execBuffer", async () => {
      const runner = create()
      const res = await runner.execBuffer("/bin/echo", ["bin-ok"])
      expect(res.exitCode).toBe(0)
      expect(Buffer.from(res.stdout).toString("utf8").trim()).toBe("bin-ok")
    })
  })
}

runSandboxContract("fake", () => createFakeSandboxRunner())
runSandboxContract("posix", () => createPosixSandboxRunner({ mode: "limited" }))
