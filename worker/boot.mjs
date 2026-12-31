let stopRequested = false
let starting = false
let running = null

const onSignal = () => {
  if (stopRequested) return
  stopRequested = true
  if (running) {
    void running.stop().then(() => {
      process.exit(0)
    })
  } else if (!starting) {
    process.exit(0)
  }
}

process.on("SIGTERM", onSignal)
process.on("SIGINT", onSignal)

const { register } = await import("tsx/esm/api")
if (stopRequested) {
  process.exit(0)
}
register()

const { startWorkerProcess } = await import("./index.ts")
if (stopRequested) {
  process.exit(0)
}
starting = true
running = await startWorkerProcess()
if (stopRequested) {
  await running.stop()
  process.exit(0)
}
