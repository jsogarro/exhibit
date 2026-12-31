#!/usr/bin/env bash
set -euo pipefail

LAST_TAG="$(git tag --list 'v*' --sort=-v:refname | head -n 1)"
if [[ -z "$LAST_TAG" ]]; then
  LAST_TAG="$(git tag --sort=-v:refname | head -n 1)"
fi

if [[ -z "$LAST_TAG" ]]; then
  IS_SHALLOW="$(git rev-parse --is-shallow-repository 2>/dev/null || echo false)"
  if [[ "$IS_SHALLOW" == "true" ]]; then
    REMOTE_NAME="$(git remote | head -n 1)"
    if [[ -n "$REMOTE_NAME" ]]; then
      REMOTE_TAGS="$(git ls-remote --tags "$REMOTE_NAME" 2>/dev/null || true)"
      if [[ -n "$REMOTE_TAGS" ]]; then
        echo "tags not fetched: shallow clone has no local release tag while remote has tags" >&2
        exit 1
      fi
    fi
  fi
  echo "no release tag"
  exit 0
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

DB_PATH="$TMP_DIR/head-migrated.db"
TAG_DIR="$TMP_DIR/tag"
mkdir -p "$TAG_DIR"

NODE_MODULES_SRC="${CS_COMPAT_NODE_MODULES:-$(pwd)/node_modules}"
if [[ -d "$NODE_MODULES_SRC" ]]; then
  ln -s "$NODE_MODULES_SRC" "$TAG_DIR/node_modules"
  ln -s "$NODE_MODULES_SRC" "$TMP_DIR/node_modules"
fi

# Migrate a fresh database using HEAD's numbered migrations
cat > "$TMP_DIR/migrate.mjs" <<'EOF'
import { readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import Database from "better-sqlite3";
const [migDir, dbPath] = process.argv.slice(2);
const db = new Database(dbPath);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");
const files = readdirSync(migDir).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
for (const f of files) {
  db.exec(readFileSync(path.join(migDir, f), "utf8"));
}
db.close();
EOF
node "$TMP_DIR/migrate.mjs" "$(pwd)/migrations" "$DB_PATH"

# Extract the tag's tests/contract directory and execute read-path checks against HEAD's DB
git archive "$LAST_TAG" tests/contract | tar -x -C "$TAG_DIR"

export CS_COMPAT_DB="$DB_PATH"
export NODE_PATH="$NODE_MODULES_SRC"

RAN=0
shopt -s nullglob
for f in "$TAG_DIR"/tests/contract/*.mjs "$TAG_DIR"/tests/contract/*.js; do
  node "$f"
  RAN=$((RAN + 1))
done

if [[ "$RAN" -eq 0 ]]; then
  if [[ -f "$TAG_DIR/tests/contract/catalog.contract.ts" ]] && [[ -x "$NODE_MODULES_SRC/.bin/vitest" ]]; then
    "$NODE_MODULES_SRC/.bin/vitest" run --project contract tests/contract/catalog.contract.ts
    RAN=1
  fi
fi

if [[ "$RAN" -eq 0 ]]; then
  echo "no contract read suite found in tag $LAST_TAG" >&2
  exit 1
fi
