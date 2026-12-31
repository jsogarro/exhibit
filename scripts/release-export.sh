#!/usr/bin/env bash
set -euo pipefail

if [ $# -lt 1 ]; then
  echo "Usage: bash scripts/release-export.sh <target-dir> [--smoke] [--final] [--source-repo <dir>] [--attest <dir>] [--public-ci]" >&2
  exit 1
fi

TARGET_DIR="$1"
shift

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
TOOL_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
SOURCE_REPO="$PWD"
FORWARD_ARGS=()

while [ $# -gt 0 ]; do
  case "$1" in
    --source-repo)
      SOURCE_REPO="$2"
      FORWARD_ARGS+=("--source-repo" "$2")
      shift 2
      ;;
    --attest)
      FORWARD_ARGS+=("--attest" "$2")
      shift 2
      ;;
    --smoke|--final|--public-ci)
      FORWARD_ARGS+=("$1")
      shift
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

SOURCE_REPO="$(cd "$SOURCE_REPO" && pwd)"

has_source_flag=0
for arg in "${FORWARD_ARGS[@]:-}"; do
  if [ "$arg" = "--source-repo" ]; then
    has_source_flag=1
    break
  fi
done
if [ "$has_source_flag" -eq 0 ]; then
  FORWARD_ARGS+=("--source-repo" "$SOURCE_REPO")
fi

rm -rf "$TARGET_DIR"
mkdir -p "$TARGET_DIR"

# shellcheck disable=SC2016
node -e '
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const [srcRoot, dstRoot] = process.argv.slice(1);
const allowPath = path.join(srcRoot, "release/allowlist.txt");
const patterns = readFileSync(allowPath, "utf8")
  .split(/\r?\n/)
  .map((l) => l.trim())
  .filter((l) => l.length > 0 && !l.startsWith("#"))
  .map((p) => {
    const escaped = p
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*\*\//g, "\uE000")
      .replace(/\*\*/g, "\uE001")
      .replace(/\*/g, "[^/]*")
      .replaceAll("\uE000", "(?:.+/)?")
      .replaceAll("\uE001", ".*");
    return new RegExp(`^${escaped}$`);
  });

const skipDirs = new Set([".git", "node_modules", ".next", "coverage", "reports", "data", "backups", "private", "test-results", "playwright-report"]);

function walk(relDir = "") {
  const full = path.join(srcRoot, relDir);
  if (!existsSync(full)) return;
  for (const entry of readdirSync(full, { withFileTypes: true })) {
    if (skipDirs.has(entry.name)) continue;
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      walk(rel);
    } else if (entry.isFile() && patterns.some((re) => re.test(rel))) {
      const dst = path.join(dstRoot, rel);
      mkdirSync(path.dirname(dst), { recursive: true });
      copyFileSync(path.join(srcRoot, rel), dst);
    }
  }
}

walk();
' "$SOURCE_REPO" "$TARGET_DIR"

# Derive author from first CS_RELEASE_AUTHORS entry if GIT_AUTHOR_NAME is unset
if [ -n "${CS_RELEASE_AUTHORS:-}" ] && [ -z "${GIT_AUTHOR_NAME:-}" ]; then
  FIRST_AUTHOR="${CS_RELEASE_AUTHORS%%,*}"
  FIRST_AUTHOR="$(echo "$FIRST_AUTHOR" | sed 's/^ *//;s/ *$//')"
  if [[ "$FIRST_AUTHOR" =~ ^(.+)\ \<([^>]+)\>$ ]]; then
    export GIT_AUTHOR_NAME="${BASH_REMATCH[1]}"
    export GIT_AUTHOR_EMAIL="${BASH_REMATCH[2]}"
    export GIT_COMMITTER_NAME="${BASH_REMATCH[1]}"
    export GIT_COMMITTER_EMAIL="${BASH_REMATCH[2]}"
  fi
fi

git -C "$TARGET_DIR" init -b main >/dev/null
git -C "$TARGET_DIR" add -A
git -C "$TARGET_DIR" commit -m "Initial release export" >/dev/null

exec "$TOOL_ROOT/node_modules/.bin/tsx" "$TOOL_ROOT/scripts/release-check.ts" \
  --initial-export "$TARGET_DIR" \
  "${FORWARD_ARGS[@]}"
