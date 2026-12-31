import viteReact from "@vitejs/plugin-react"
import { defineConfig } from "vitest/config"

const NODE_SETUP = ["tests/setup-node.ts"]
const UI_SETUP = ["tests/setup-node.ts", "tests/setup-ui.ts"]

const vitestConfig = defineConfig({
  test: {
    retry: 0,
    coverage: {
      provider: "v8",
      reporter: ["json", "text-summary"],
      include: ["core/domain/**/*.ts", "core/application/**/*.ts"],
    },
    projects: [
      {
        test: {
          name: "unit",
          environment: "node",
          include: ["tests/unit/**/*.spec.ts", "tests/unit/**/*.spec.tsx"],
          exclude: ["tests/unit/ui/**"],
          setupFiles: NODE_SETUP,
          testTimeout: 30_000, // tooling specs spawn tsc, git and vitest subprocesses
        },
      },
      {
        plugins: [viteReact()],
        test: {
          name: "ui",
          environment: "jsdom" as const,
          include: ["tests/unit/ui/**/*.spec.ts", "tests/unit/ui/**/*.spec.tsx"],
          setupFiles: UI_SETUP,
          testTimeout: 30_000,
        },
      },
      {
        test: {
          name: "contract",
          environment: "node",
          include: ["tests/contract/**/*.spec.ts", "tests/contract/**/*.contract.ts"],
          setupFiles: NODE_SETUP,
          testTimeout: 15_000,
        },
      },
      {
        test: {
          name: "integration",
          environment: "node",
          include: ["tests/integration/**/*.spec.ts", "tests/integration/**/*.spec.tsx"],
          setupFiles: NODE_SETUP,
          testTimeout: 30_000,
        },
      },
      {
        test: {
          name: "api-e2e",
          environment: "node",
          include: ["tests/api-e2e/**/*.spec.ts"],
          setupFiles: NODE_SETUP,
          globalSetup: ["tests/setup.ts"],
          testTimeout: 30_000,
        },
      },
    ],
  },
})

export default vitestConfig
