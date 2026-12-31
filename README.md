# Exhibit

Exhibit is a local-first catalog for charts and tables extracted from financial, economic, and policy PDFs. It stores catalog metadata in SQLite (WAL mode), keeps original PDFs and rendered crops in a SHA-256 content-addressed directory on local disk (`CS_DATA_ROOT`), renders pages through an OS-sandboxed Poppler pipeline, and serves a loopback-only web UI, `/v1` HTTP and Server-Sent Events (SSE) API, and Model Context Protocol (MCP) interface.

> **Source preview status:** This repository is published as a public source preview rather than a final tagged release. Two evaluation datasets (`eval/calibration/strength.placeholder.json` and `eval/densities/placeholder.json`) carry `"placeholder": true` markers, `sample-corpus/manifest.json` ships empty pending public corpus measurements, and several milestone attestations in `criteria.milestones.json` remain open. On a public checkout, `npm run release:check -- --public-ci --smoke` passes in preview smoke mode, while `--final` release promotion stays blocked until those public evaluation runs are completed.

## What it does

- Runs a local Poppler preflight pass on uploaded PDFs and watched local folders before calling any model, deduplicating files by SHA-256, checking page limits, estimating USD extraction cost, and holding documents above `CS_INGEST_AUTO_APPROVE_USD` for manual approval.
- Indexes extracted charts and tables into local SQLite so FTS5 keyword search (`/?q=...`), publisher/series/edition/year facets, cropped previews, highlighted full-page views, and original PDF downloads work offline with zero network calls.
- Attaches source metadata and page coordinates to every figure. Copying or downloading a PNG from the Lightbox embeds `Citation` and `ItemVersion` PNG `tEXt` metadata chunks directly in the image file.
- Keeps library edits non-destructive in `/library`, supporting metadata updates, live **Re-read** and single-page retries while published items stay searchable, and a 30-day soft Trash (`CS_TRASH_DAYS`) that hides items immediately and restores them without re-ingesting.

## Feature scope and preview limitations

- Browser navigation covers Search (`/`), Library (`/library` and `/library/trash`), Add PDFs (`/sources`), Settings (`/settings/appearance`), keyboard shortcuts (`?`), and the item Lightbox.
- Shipped routing (`config/routes/routes-2026-12-26.1.json`) runs Stage-1 page detection, second-read checks, and text embeddings (`figures_only` crops and citations). Stage-2 structured chart-series (`extract.chart.series`) and table-cell (`extract.table.cells`) routes remain disabled by default until public evaluation gates close, and CSV/TSV export controls are hidden in the web UI.
- Hybrid vector search, grounded answers (`/v1/asks`), collections and anchored comments (`/v1/collections`, `/v1/comments`), versioned dashboards (`/v1/dashboards`), and bounded speech endpoints (`/v1/voice`) are implemented in the `/v1` HTTP API and SQLite schema, while top-bar UI navigation stays focused on the core catalog routes above.
- Exhibit binds only to loopback hosts (`127.0.0.1`, `localhost`, or `::1`). The local OS user account is the trust boundary; do not expose the server directly to untrusted networks.

## Requirements

- Node 24 (`.nvmrc`, `>=24 <25`)
- `poppler-utils` (`pdftoppm`, `pdftotext`, `pdfinfo`; Poppler 24+ with Cairo 1.18+ for vector inspection)
- `ffmpeg` (`ffprobe`, used for bounded audio duration checks and integration tests)
- `unzip` (used by ZIP export integration tests)
- `gitleaks` (for `npm run check:secrets`)
- Playwright browsers for browser and UI test suites (`npx playwright install chromium-headless-shell chrome`)

## Quick start

Install dependencies, build the production Next.js bundle, and start the supervised web server and background worker against a local data directory:

```bash
npm ci
npm run build
./bin/chart-search start --role all
```

On first launch, Exhibit initializes `./data` (`CS_DATA_ROOT`) with `catalog.db`, `blobs/`, `index/`, `inbox/`, and `secrets/local-token`, binds `127.0.0.1:3000` (override the port with `--port <port>`), and prints a sign-in link:

```text
Open exhibit: http://127.0.0.1:3000/auth/local?token=<local-token>
```

Open that URL in your browser to set the local `HttpOnly` session cookie and load the gallery UI at `/`. You can inspect resolved settings (with secrets redacted) at any time:

```bash
./bin/chart-search config print
```

### What works without an API key

You do not need `OPENROUTER_API_KEY` to start Exhibit, sign in, open the web UI, browse or keyword-search an existing `CS_DATA_ROOT` catalog, inspect crops and highlighted source pages in the Lightbox, copy citations or metadata-tagged PNGs, download original PDFs, edit document details, move documents to Trash, restore from Trash, or run the offline test suite (`npm test` and `npm run ci`).

### Ingesting new PDFs (external data and cost controls)

Extracting charts and tables from new PDFs against the default remote gateway (`CS_MODEL_BASE_URL`, `https://openrouter.ai/api/v1`) requires `OPENROUTER_API_KEY`, supplied either in the environment or via a `<VAR>_FILE` secret path. Keep that secret file outside the repository checkout and private to your OS user (for example, `mkdir -p -m 700 "$HOME/.config/exhibit"` and `chmod 600 "$HOME/.config/exhibit/openrouter-key"`):

```bash
CS_INGEST_AUTO_APPROVE_USD=0 \
OPENROUTER_API_KEY_FILE="$HOME/.config/exhibit/openrouter-key" \
./bin/chart-search start --role all
```

Keep two operational boundaries in mind before uploading PDFs:

- During remote extraction, Exhibit renders non-blank PDF pages locally with Poppler and sends rendered page images, extracted page text, and short item metadata strings (for text embeddings) to `CS_MODEL_BASE_URL` under `CS_PRIVACY_LEVEL` (`no_train` by default). Only upload PDFs you are authorized to send to your configured endpoint, or point `CS_MODEL_BASE_URL` at a loopback-hosted OpenAI-compatible server (loopback endpoints do not require `OPENROUTER_API_KEY`).
- Setting `CS_INGEST_AUTO_APPROVE_USD=0` holds every uploaded PDF in **Waiting for your OK** after local preflight so zero model calls run until you review the USD estimate and click **Start**. Documents estimated above `CS_INGEST_MAX_USD_PER_DOCUMENT` (`$20` by default) are refused. You can also set daily and monthly workspace `block` caps via `PUT /v1/usage/limits`, inspect spend via `GET /v1/usage`, and pair them with provider-side API key limits.

## Example workflow

1. Start `./bin/chart-search start --role all` with `CS_INGEST_AUTO_APPROVE_USD=0` and `OPENROUTER_API_KEY_FILE="$HOME/.config/exhibit/openrouter-key"` set, then open the printed `http://127.0.0.1:3000/auth/local?token=<local-token>` URL. On an empty `CS_DATA_ROOT`, `/` shows the empty-library onboarding card linking to **Add PDFs** (`/sources`).
2. Drop a public report PDF (such as a quarterly GDP or inflation release) onto `/sources`. Local Poppler preflight validates page counts and dimensions, stores the content-addressed PDF blob once, and displays the page count and estimated USD range under **Waiting for your OK** with zero remote model calls.
3. Click **Start** to approve extraction. Live status moves from **Reading…** to **Searchable now; full ranking in about a minute** once the local FTS5 keyword index commits, and reaches **Ready** when vector embeddings finish. If a page is skipped, expand **Details** to retry that page or trigger **Re-read**.
4. Return to `/` and search for report terms or numbers (such as `Real GDP` or `2.4%`). Keyword search, facets, and cursor pagination run locally in SQLite without calling any model. Open a result in the Lightbox, toggle **On page** to check the crop against the highlighted full page, or click **Copy image and citation** to copy or download a PNG with embedded `Citation` and `ItemVersion` chunks.
5. Open `/library` to edit title, publisher, series, or edition fields, scope search results to one report via **View results**, or move older reports to Trash and restore them from the **Trash** tab (`/library/trash`) within `CS_TRASH_DAYS` without re-ingesting.

## Configuration

All configuration is read from environment variables (or `<VAR>_FILE` paths pointing to a file).

| Variable | Default | Purpose |
| --- | --- | --- |
| `CS_DATA_ROOT` | `./data` | Root directory for catalog data and blobs. |
| `CS_BACKUP_DIR` | unset | Directory for offline backups (outside the data root). |
| `OPENROUTER_API_KEY` | unset | OpenRouter credential (optional; keyword search and browsing work without it). |
| `CS_DB_BUSY_TIMEOUT_MS` | `5000` | Maximum wait in milliseconds for SQLite catalog write locks and write mutexes. |
| `CS_RETENTION_JOB_DAYS` | `30` | Retention period in days for finished jobs and job events. |
| `CS_RETENTION_AUDIT_DAYS` | `400` | Retention period in days for audit events. |
| `CS_RETENTION_PRE_MIGRATE_DAYS` | `30` | Retention period in days for `pre-migrate-*` backups (newest always kept). |
| `CS_JOB_LEASE_MS` | `60000` | Lease duration in milliseconds for claimed jobs and named leases. |
| `CS_BLOBS_LEASE_WAIT_MS` | `300000` | Maximum wait in milliseconds for the global `blobs` lease before requeuing. |
| `CS_WORKER_CONCURRENCY` | `2` | Maximum concurrent jobs run by one worker process. |
| `CS_JOB_MAX_RUNNING_PER_WORKSPACE` | `2` | Maximum concurrent leased jobs per workspace. |
| `CS_BIND_HOST` | `127.0.0.1` | Loopback address the HTTP server binds (`127.0.0.1`, `localhost`, or `::1`). |
| `CS_CONFIG_DIR` | unset | Directory for configuration files (defaults to the working directory). |
| `CS_MAX_UPLOAD_MB` | `100` | Maximum PDF upload size in MiB. |
| `CS_MAX_PAGES` | `1000` | Maximum page count per PDF accepted by preflight. |
| `CS_MAX_PAGE_POINTS` | `3000` | Maximum PDF page dimension in points on either side. |
| `CS_RENDER_BYTES_PER_PAGE` | `262144` | Estimated render disk reservation in bytes per PDF page. |
| `CS_INGEST_AUTO_APPROVE_USD` | `2` | High-estimate USD threshold at or below which ingestion auto-approves. |
| `CS_INGEST_MAX_USD_PER_DOCUMENT` | `20` | Maximum high-estimate USD allowed for manual approval of a document. |
| `CS_PARSER_SANDBOX` | `auto` | Parser sandbox mode (`auto`, `full`, or `limited`). |
| `CS_PRIVACY_LEVEL` | `no_train` | Model routing privacy policy (`any`, `no_train`, `zdr`, `local_only`). |
| `CS_MODEL_RULES_FILE` | unset | Path to a rule-table JSON file overriding the built-in `config/routes/` table. |
| `CS_MODEL_BASE_URL` | `https://openrouter.ai/api/v1` | OpenAI-compatible model gateway base URL (OpenRouter or a loopback local server). |
| `CS_VECTOR_STORE` | `sqlite-vec` | Vector store backend (`sqlite-vec` or `none`). |
| `CS_INDEX_IMAGES` | `false` | Whether image-embedding indexing is enabled (off by default). |
| `CS_INDEX_BATCH_SIZE` | `64` | Keyset batch size for bounded indexing jobs. |
| `CS_DASHBOARD_MAX_CALLS` | `8` | Maximum model attempts per dashboard, including retries and fallback hops. |
| `CS_DASHBOARD_MAX_WIDGETS` | `12` | Maximum widgets in a generated dashboard. |
| `CS_DASHBOARD_MAX_ROUNDS` | `5` | Maximum retrieval rounds per dashboard. |
| `CS_ASK_MAX_MODEL_CALLS` | `6` | Maximum model attempts per ask, including fallback hops. |
| `CS_ASK_MAX_RETRIEVAL_ROUNDS` | `3` | Maximum evidence retrieval rounds per ask. |
| `CS_ASK_MAX_RETRIES` | `2` | Maximum retries per answer model call. |
| `CS_ASK_TIMEOUT_MS` | `90000` | Wall-clock limit for an ask in milliseconds, including retry waits. |
| `CS_TRASH_DAYS` | `30` | Retention period in days before trashed documents are purged automatically. |
| `CS_PURGE_COMPACT_WAIT_S` | `300` | Maximum seconds `purge.compact` waits for leased jobs before deferring. |
| `CS_PURGE_COMPACT_MAX_S` | `3600` | Maximum seconds the catalog maintenance flag stays held before expiring. |
| `CS_PURGE_COMPACT_MAX_QUEUE_S` | `3600` | Maximum seconds a queued `purge.compact` waits behind queued purges before claiming. |
| `CS_PURGE_COMPACT_DEFER_MAX` | `24` | Maximum compaction deferrals before surfacing residue status. |
| `CS_ASSET_WIDTHS` | `320,480,640,960,1280,1920` | Comma-separated responsive width ladder for crop and page image variants. |
| `CS_SSE_MAX_PER_PRINCIPAL` | `5` | Maximum concurrent SSE streams allowed per principal. |

## Local Server Boundary

Opening the local token URL (`/auth/local?token=<token>`) sets an `HttpOnly`, `SameSite=Strict` cookie and redirects with `303` to `/`, loading the gallery UI. Every response carries `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, and a strict Content Security Policy with `frame-ancestors 'none'`.

Residual risk: a browser cookie is scoped to the host, not the port, so another server the same OS user runs on `localhost` receives the cookie. Pages on that other port cannot read responses or frame Exhibit pages, and `Origin` plus `Sec-Fetch-Site` checks refuse cross-port cookie requests other than top-level GET navigations (which change nothing). Because any process running as the same OS user can already read `secrets/local-token`, the local security boundary is the OS account.

## MCP

Exhibit exposes a read-only MCP surface over stdio (`chart-search mcp --stdio`, acting as the local user with no token) and over Streamable HTTP at `/mcp` (requiring the local Bearer token and a validated loopback `Origin`). Document-derived fields are flagged `x-untrusted`, and no tool accepts a file path or URL.

Residual risk: an external MCP client can be steered by untrusted document text it reads through MCP.

1. **Spend:** per-ask caps bound one ask, not how many asks a looping client issues. By default no spend cap is set — configure caps via `PUT /v1/usage/limits` to bound total spend, and inspect spend by source via `GET /v1/usage`.
2. **Exfiltration:** the local token gives an MCP client read access to the whole corpus; a client that also holds an outbound tool (such as web fetch or email) can be steered to exfiltrate corpus content. Do not give an MCP client outbound tools while it reads untrusted documents.

## CLI

| Command | Purpose |
| --- | --- |
| `chart-search config print` | Print resolved configuration with secrets redacted and value sources. |
| `chart-search start` | Start web and/or worker processes (`--role web\|worker\|all`). |
| `chart-search mcp` | Run the read-only MCP server over stdio (`--stdio`). |
| `chart-search rebuild --projection` | Rebuild the catalog's derived rows from canonical JSON and re-apply corrections (`--workspace <ws_id>` limits it to one workspace). |

## Scripts

- `npm run dev` — start the development server.
- `npm run build` — build the application.
- `npm run lint` — run ESLint.
- `npm run typecheck` — typecheck all source roots.
- `npm run check:boundaries` — verify module import and type boundaries.
- `npm run check:licences` — verify dependency licences and `THIRD_PARTY_LICENSES`.
- `npm run licences:write` — regenerate `THIRD_PARTY_LICENSES` from `package-lock.json`.
- `npm run check:secrets` — scan the working tree with `gitleaks`.
- `npm run check:compat` — verify SQLite schema compatibility against `migrations/schema.snapshot.sql` and the latest release tag.
- `npm run check:openapi` — verify the `/v1` OpenAPI snapshot and generated client types.
- `npm run check:coverage` — verify `core/domain` and `core/application` coverage meets the ratchet floor.
- `npm run check:criteria` — verify acceptance criteria titles, run reports, and milestone predicates.
- `npm run check:test-diff` — verify production diffs include matching tests.
- `npm run release:check` — run release hygiene checks on an export (pass `-- --public-ci --smoke` when checking a public source-preview checkout).
- `npm test` — run unit and contract test suites.
- `npm run test:unit` — run unit tests.
- `npm run test:contract` — run contract tests.
- `npm run test:integration` — run integration tests.
- `npm run eval:t1` — replay the offline T1 retrieval evaluation gate.
- `npm run test:api-e2e` — run built-server API end-to-end tests.
- `npm run test:browser` — run browser tests in Chromium headless shell.
- `npm run test:ui` — run multi-viewport Playwright UI and accessibility tests.
- `npm run ci` — run the full CI gate chain locally.
