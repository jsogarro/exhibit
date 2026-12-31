import { rmSync } from "node:fs"

import { assertFreshBuild, buildSeededRoot, createUiFixtureConfig } from "./start"

export default async function globalSetup(): Promise<() => Promise<void>> {
  const repoRoot = process.cwd()
  assertFreshBuild(repoRoot)

  const templateRoot = await buildSeededRoot(repoRoot)
  const fixtureConfig = createUiFixtureConfig(repoRoot)

  process.env.EXHIBIT_UI_TEMPLATE_ROOT = templateRoot
  process.env.EXHIBIT_UI_CONFIG_DIR = fixtureConfig.configDir

  return () => {
    rmSync(templateRoot, { recursive: true, force: true })
    fixtureConfig.cleanup()
    return Promise.resolve()
  }
}
