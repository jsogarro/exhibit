# Exhibit

Find, verify, and cite charts and tables buried inside local financial, economic, and policy PDFs. Exhibit indexes your reports on your own machine so you can review extraction costs before spending anything, search figures offline in milliseconds, check every crop against its source PDF page, and copy figures with embedded citations.

[Quick start](#quick-start) · [How it works](#how-it-works) · [Scope and limits](#feature-scope-and-preview-limitations) · [Configuration](#configuration) · [Security](#local-server-boundary) · [MCP](#mcp) · [CLI](#cli) · [Scripts](#scripts)

![Exhibit Lightbox in Original crop view displaying the dual-line chart "Inflation and Policy Rate Trajectory, 2021-2025" from Quarterly Economic Review (Q4 2025), zoom controls, Open PDF at p. 1 and Copy image + citation actions, and the Details rail with citation fields and labelled Core CPI observations](docs/screenshots/04-chart-lightbox.png)

Exhibit stores catalog metadata in SQLite (WAL mode), keeps original PDFs and rendered crops in a SHA-256 content-addressed directory on local disk (`CS_DATA_ROOT`), renders pages through an OS-sandboxed Poppler pipeline, and serves a loopback-only web UI, `/v1` HTTP and Server-Sent Events (SSE) API, and Model Context Protocol (MCP) interface.

> **Source preview status:** This repository is published as a public source preview rather than a final tagged release. Two evaluation datasets (`eval/calibration/strength.placeholder.json` and `eval/densities/placeholder.json`) carry `"placeholder": true` markers, `sample-corpus/manifest.json` ships empty pending public corpus measurements, and several milestone attestations in `criteria.milestones.json` remain open. On a public checkout, `npm run release:check -- --public-ci --smoke` passes in preview smoke mode, while `--final` release promotion stays blocked until those public evaluation runs are completed.

## How it works

> **About these screenshots:** All six screenshots capture the local web app running against synthetic macroeconomic PDFs (`Quarterly Economic Review`, `Financial Stability Report`, and `Energy and Grid Outlook`) and a pre-seeded local showcase catalog with zero live model calls. They illustrate the interface rather than outputs from a live remote model upload.

### 1. Add PDFs and approve extraction cost

Drop a PDF onto **Add PDFs** (`/sources`) or register a local folder under **Watch a folder**. Local Poppler preflight validates page counts and dimensions, hashes and stores the PDF once, and calculates a model call and USD cost range before calling any remote endpoint.

By default, `CS_INGEST_AUTO_APPROVE_USD` is `2` (`$2`), so small PDFs start automatically while larger estimates up to `CS_INGEST_MAX_USD_PER_DOCUMENT` (`$20` default) pause in **Waiting for your OK**. Lowering `CS_INGEST_AUTO_APPROVE_USD` (set to `0.05` below, or `0` to pause every upload) holds `quarterly-economic-review-2025-q4.pdf` (`3 pages · about 6 model calls · $0.02–$0.28`) until you click **Start** or **Cancel**.

![Exhibit Sources page showing quarterly-economic-review-2025-q4.pdf held in Waiting for your OK with a 3-page, 6-call, $0.02 to $0.28 cost estimate alongside Start, Cancel, and Details buttons and the Watch a folder form](docs/screenshots/01-sources-upload-approval.png)

### 2. Manage indexed reports in Library

Once indexed, editions appear under **Library** (`/library`) with item counts and **Ready** status (`Quarterly Economic Review` with 3 charts and tables, plus `Financial Stability Report` and `Energy and Grid Outlook` with 2 each). From each row you can jump to that report's figures via **View results**, update publisher/series/edition metadata via **Edit details**, open **Details** to trigger a live **Re-read** while keeping published items searchable, or click **Move to trash** to hide a report immediately with 30-day zero-reingestion recovery (`CS_TRASH_DAYS`) from the **Trash** tab.

![Exhibit Library page showing 3 active documents and 7 charts and tables across Quarterly Economic Review, Financial Stability Report, and Energy and Grid Outlook, each marked Ready with View results, Edit details, Move to trash, and Details buttons](docs/screenshots/02-library.png)

### 3. Search figures offline

Type `inflation` in **Search** (`/?q=inflation`). Keyword search, **Type** / **Publisher** / **Series** / **Report** facets, **Group by report**, and **Grid** / **List** views query local SQLite FTS5 directly with zero model gateway calls, narrowing the 7-item catalog to `3 charts and tables in 3 editions` (one cross-regional comparison table and two line charts).

![Exhibit Search page for the query "inflation" returning 3 charts and tables in 3 editions with Type, Publisher, Series, and Report facet counts in the left sidebar](docs/screenshots/03-search-results.png)

### 4. Verify on the source page and copy with citation

Clicking **Inflation and Policy Rate Trajectory, 2021-2025** opens the Lightbox in **Original crop** view (shown at the top of this page) with **Zoom out** / **Reset** / **Zoom in** controls and the **Details** rail. The **Figures in this chart** numerical panel (and **Redraw · approximate** tab) appears whenever structured series or table cells are stored for an item, as seeded on this chart for demonstration; under the default preview routing table (`config/routes/routes-2026-12-26.1.json`), newly ingested PDFs run Stage-1 figure and citation detection (`figures_only`) because Stage-2 structured extraction routes are disabled by default.

Switching to **On page** outlines the extracted region directly on rendered page 1 of `Quarterly Economic Review` so you can verify surrounding prose and footnotes in context. **Copy image + citation** copies (or downloads) the cropped PNG with embedded `Citation` and `ItemVersion` PNG `tEXt` metadata chunks, while **Open PDF at p. 1** opens the stored original PDF at that page.

![Exhibit Lightbox switched to On page view, highlighting the "Inflation and Policy Rate Trajectory, 2021-2025" chart box directly on rendered page 1 of Quarterly Economic Review alongside Open PDF at p. 1, Copy image + citation, Copy link, and the Details rail](docs/screenshots/05-source-page-highlight.png)

<details>
<summary>Responsive mobile catalog view (390×844)</summary>

<p>On narrow viewports, the catalog collapses facets behind <strong>Filters (0)</strong> and top navigation behind <strong>Menu</strong> while keeping search, report grouping, and two-column figure cards accessible.</p>

<img src="docs/screenshots/06-mobile-search.png" alt="Exhibit mobile Search view at 390 by 844 pixels showing Menu, Search charts and tables input, Filters (0), 7 charts and tables in 3 editions, and a two-column grid of chart and table cards" width="320" />

</details>

## Feature scope and preview limitations

- Browser navigation covers **Search** (`/`), **Library** (`/library` and `/library/trash`), **Add PDFs** (`/sources`), **Settings** (`/settings/appearance`), keyboard shortcuts (`?`), and the item Lightbox.
- Shipped routing (`config/routes/routes-2026-12-26.1.json`) runs Stage-1 page detection, second-read checks, and text embeddings (`figures_only` crops and citations). Stage-2 structured chart-series (`extract.chart.series`) and table-cell (`extract.table.cells`) routes remain disabled by default until public evaluation gates close, so newly ingested items omit numerical series/cell readouts and CSV/TSV export controls stay hidden in the web UI.
- Hybrid vector search, grounded answers (`/v1/asks`), collections and anchored comments (`/v1/collections`, `/v1/comments`), versioned dashboards (`/v1/dashboards`), and bounded speech endpoints (`/v1/voice`) are implemented in the `/v1` HTTP API and SQLite schema, while top-bar UI navigation stays focused on the core catalog routes above.
- Exhibit binds only to loopback hosts (`127.0.0.1`, `localhost`, or `::1`). The local OS user account is the trust boundary; do not expose the server directly to untrusted networks.

## Requirements

- Node 24 (`.nvmrc`, `>=24 <25`)
- `poppler-utils` (`pdftoppm`, `pdftotext`, `pdfinfo`)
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

You do not need `OPENROUTER_API_KEY` to start Exhibit, sign in, open the web UI, browse or keyword-search an existing `CS_DATA_ROOT` catalog, inspect **Original crop** and **On page** views in the Lightbox, use **Copy image + citation** or download original PDFs, edit document details, move documents to Trash, restore from Trash, or run the offline test suite (`npm test` and `npm run ci`).

### Ingesting new PDFs (external data and cost controls)

Extracting charts and tables from new PDFs against the default remote gateway (`CS_MODEL_BASE_URL`, `https://openrouter.ai/api/v1`) requires `OPENROUTER_API_KEY`, supplied either in the environment or via a `<VAR>_FILE` secret path. Keep that secret file outside the repository checkout and private to your OS user (for example, `mkdir -p -m 700 "$HOME/.config/exhibit"` and `chmod 600 "$HOME/.config/exhibit/openrouter-key"`):

```bash
CS_INGEST_AUTO_APPROVE_USD=0 \
OPENROUTER_API_KEY_FILE="$HOME/.config/exhibit/openrouter-key" \
./bin/chart-search start --role all
```

Keep two operational boundaries in mind before uploading PDFs:

- During remote extraction, Exhibit renders non-blank PDF pages locally with Poppler and sends rendered page images, extracted page text, and short item metadata strings (for text embeddings) to `CS_MODEL_BASE_URL` under `CS_PRIVACY_LEVEL` (`no_train` by default). Only upload PDFs you are authorized to send to your configured endpoint, or point `CS_MODEL_BASE_URL` at a loopback-hosted OpenAI-compatible server (loopback endpoints do not require `OPENROUTER_API_KEY`).
- Setting `CS_INGEST_AUTO_APPROVE_USD=0` overrides the `$2` auto-approve default (`CS_INGEST_AUTO_APPROVE_USD` `2`) and holds every uploaded PDF in **Waiting for your OK** after local preflight so zero model calls run until you review the USD estimate and click **Start**. Documents estimated above `CS_INGEST_MAX_USD_PER_DOCUMENT` (`$20` by default) are refused. You can also set daily and monthly workspace `block` caps via `PUT /v1/usage/limits`, inspect spend via `GET /v1/usage`, and pair them with provider-side API key limits.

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
| `CS_CHAT_MAX_USD_PER_TURN` | unset | Finite positive USD cap across all model attempts for a single chat turn. Both limits are required for billable Chat requests (in development). |
| `CS_CHAT_MAX_USD_PER_THREAD` | unset | Finite positive cumulative USD cap across all turns in one chat thread. |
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
