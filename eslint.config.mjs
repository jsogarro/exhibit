import js from "@eslint/js"
import tseslint from "typescript-eslint"

export default tseslint.config(
  {
    ignores: [
      ".next/**",
      "node_modules/**",
      "coverage/**",
      "reports/**",
      "data/**",
      "backups/**",
      "private/**",
      "tests/fixtures/**",
      "test-results/**",
      "playwright-report/**",
      "next-env.d.ts",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.{ts,tsx,mjs,js}"],
    languageOptions: {
      globals: {
        console: "readonly",
        process: "readonly",
        URL: "readonly",
      },
    },
    rules: {
      "no-restricted-properties": [
        "error",
        {
          object: "it",
          property: "retry",
          message: "Retries are disallowed in tests.",
        },
        {
          object: "test",
          property: "retry",
          message: "Retries are disallowed in tests.",
        },
      ],
    },
  },
)
