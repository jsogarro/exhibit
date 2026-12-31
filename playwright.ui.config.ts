import * as path from "node:path"

import { defineConfig } from "@playwright/test"

const FAKE_AUDIO_PATH = path.resolve("tests/ui/harness/voice-fake.wav")

const CHROME_LAUNCH_ARGS = [
  "--use-fake-device-for-media-stream",
  "--use-fake-ui-for-media-stream",
  `--use-file-for-fake-audio-capture=${FAKE_AUDIO_PATH}`,
]

const SHARED_USE = {
  channel: "chrome" as const,
  headless: true,
  video: process.env.CI ? ("retain-on-failure" as const) : ("on" as const),
  trace: "retain-on-failure" as const,
  launchOptions: {
    chromiumSandbox: true,
    args: CHROME_LAUNCH_ARGS,
  },
}

const VOICE_GLOB = "**/voice/**"
const DESKTOP_VIEWPORT = { width: 1440, height: 900 }

const uiConfig = defineConfig({
  testDir: "tests/ui/browser",
  globalSetup: "./tests/ui/server/global-setup.ts",
  retries: 0,
  timeout: 45_000,
  workers: 2,
  reporter: [["json", { outputFile: "reports/playwright-ui.json" }], ["list"]],
  projects: [
    {
      name: "desktop-light",
      testIgnore: [VOICE_GLOB],
      grepInvert: /@narrow-only/,
      use: {
        ...SHARED_USE,
        viewport: DESKTOP_VIEWPORT,
        colorScheme: "light",
      },
    },
    {
      name: "desktop-dark",
      testIgnore: [VOICE_GLOB],
      grepInvert: /@narrow-only/,
      use: {
        ...SHARED_USE,
        viewport: DESKTOP_VIEWPORT,
        colorScheme: "dark",
      },
    },
    {
      // Option 2A: narrow runs in desktop pointer mode (no hasTouch in v1)
      name: "narrow",
      testIgnore: [
        VOICE_GLOB,
        "**/results/desktop/**",
        "**/dashboards/builder/desktop/**",
      ],
      grepInvert: /@desktop-only/,
      use: {
        ...SHARED_USE,
        viewport: { width: 390, height: 844 },
        colorScheme: "light",
      },
    },
    {
      name: "voice",
      testMatch: [VOICE_GLOB],
      use: {
        ...SHARED_USE,
        viewport: DESKTOP_VIEWPORT,
        colorScheme: "light",
      },
    },
  ],
})

export default uiConfig
