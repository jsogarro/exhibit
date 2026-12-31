import { defineConfig } from "@playwright/test"

const playwrightConfig = defineConfig({
  testDir: "tests/browser",
  retries: 0,
  timeout: 30_000,
  reporter: [["json", { outputFile: "reports/playwright.json" }], ["list"]],
  projects: [
    {
      name: "browser",
      use: {
        browserName: "chromium",
        headless: true,
        launchOptions: {
          chromiumSandbox: true,
        },
      },
    },
  ],
})

export default playwrightConfig
