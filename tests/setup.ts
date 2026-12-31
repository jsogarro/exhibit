import { existsSync } from "node:fs"
import * as path from "node:path"

export default function requireBuild(): void {
  const buildIdPath = path.join(process.cwd(), ".next", "BUILD_ID")
  if (!existsSync(buildIdPath)) {
    throw new Error("Missing .next/BUILD_ID: run npm run build first")
  }
}
