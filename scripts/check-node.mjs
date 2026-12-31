try {
  const { default: Database } = await import("better-sqlite3")
  new Database(":memory:").close()
} catch (error) {
  console.error(
    [
      `Cannot start under Node ${process.version}: ${error instanceof Error ? error.message : error}`,
      "This project needs Node 24 (see .nvmrc). To fix it:",
      "  1. Run `nvm use`, or put Node 24 on your PATH.",
      "  2. If dependencies were installed under another Node version, run `npm rebuild better-sqlite3`.",
    ].join("\n"),
  )
  process.exit(1)
}
