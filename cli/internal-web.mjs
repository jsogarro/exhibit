import { createRequire } from "node:module"
import * as path from "node:path"
import { setTimeout } from "node:timers"
import { fileURLToPath } from "node:url"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

function parseArgs(argv) {
  let host = "127.0.0.1"
  let port = 3000
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const next = argv[i + 1]
    if (arg === "--host" && next) {
      host = next
      i += 1
    } else if (arg === "--port" && next) {
      port = Number(next)
      i += 1
    }
  }
  return { host, port }
}

function handleSignal() {
  if (process.env.NEXT_MANUAL_SIG_HANDLE !== "true") return
  if (process.listenerCount("SIGTERM") > 1) {
    setTimeout(() => {
      process.exit(0)
    }, 25_000).unref()
    return
  }
  process.exit(0)
}

process.on("SIGTERM", handleSignal)
process.on("SIGINT", handleSignal)

const { host, port } = parseArgs(process.argv.slice(2))
const { nextStart } = createRequire(import.meta.url)("next/dist/cli/next-start.js")
await nextStart({ hostname: host, port }, REPO_ROOT)
await new Promise(() => {
  // Keep child alive until signal
})
