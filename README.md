# Exhibit

Suppose you keep a folder of quarterly economic and policy PDFs on your computer and need one chart comparing inflation and policy rates for a memo, along with the report edition and page it came from. Searching inside a PDF reader matches every mention of the word in body text while skipping labels locked inside chart images. Taking a quick screen crop gets the picture into your draft, yet drops which file, edition, and page produced it.

**Exhibit** builds a local, searchable catalog of charts and tables from your PDFs under the Apache-2.0 license. When you add a PDF, Exhibit counts pages locally and estimates extraction cost upfront. Once approved (or auto-approved under your spend cap), it renders non-blank pages on your machine and sends page images and page text to your configured model endpoint to detect figures and build text embeddings, unless pointed at a local loopback model server.

After a document version is published and indexed on local disk, everyday catalog work runs locally in SQLite without an API key or model gateway requests. Today you can upload or watch local PDF folders with upfront cost checks, organize reports in Library with 30-day Trash recovery, search indexed figures offline by keyword or number, verify any crop highlighted on its source PDF page, and copy a PNG carrying an embedded citation. Exhibit also includes a pre-MVP **Chat** workspace (`/chat`) for multi-turn questions over explicitly selected PDFs, which ships disabled by default until verified answer routes and spending limits are configured.

[Quick start](#quick-start) · [How it works](#how-it-works) · [Chat preview](#scoped-pdf-chat-preview) · [Architecture](#architecture) · [Scope and limits](#pre-mvp-scope-and-limitations) · [Configuration](#configuration) · [Security](#local-server-boundary) · [MCP](#mcp) · [CLI](#cli) · [Scripts](#scripts)

> **Pre-MVP source preview** — Exhibit is unreleased pre-MVP software. The `/chat` workspace and `/v1/conversations` endpoints ship disabled by default because `answer.plan` and `answer.write` are omitted from the default route table (`POST /v1/asks` and `POST /v1/conversations/{id}/turns` return `503` and the MCP `ask` tool fails before any model call, and setting finite chat USD budgets alone does not activate Chat without verified route proofs). In addition, `--final` release checks remain blocked on placeholder evaluation datasets while `npm run release:check -- --public-ci --smoke` passes.

![Lightbox showing an inflation chart crop and citation details](docs/screenshots/04-chart-lightbox.png)

## How it works

```mermaid
flowchart TD
  Add["Add PDF report"] --> Estimate["Estimate extraction cost"]
  Estimate --> Approve["Approve remote extraction"]
  Approve --> Detect["Detect and crop figures"]
  Detect --> Publish["Publish document version"]
  Publish --> Index["Update local search index"]
  Index --> Search["Search catalog offline"]
  Search --> Page["Verify on source page"]
  Search --> Cite["Copy image and citation"]
```

All six screenshots capture the local web app running offline against three synthetic macroeconomic demo PDFs (`Quarterly Economic Review`, `Financial Stability Report`, and `Energy and Grid Outlook`) and a pre-seeded local showcase catalog with zero live model calls. They illustrate the interface rather than outputs from a live remote model upload.

### 1. Add PDFs and approve extraction cost

Drop a PDF onto **Add PDFs** (`/sources`) or register a local directory under **Watch a folder**. Local Poppler preflight validates page counts and dimensions, hashes and stores the PDF once, and calculates a model call and USD cost range before calling any model endpoint.

By default, `CS_INGEST_AUTO_APPROVE_USD` is `2` (`$2`), so small PDFs start automatically while larger estimates up to `CS_INGEST_MAX_USD_PER_DOCUMENT` (`$20` default) pause in **Waiting for your OK**. Lowering `CS_INGEST_AUTO_APPROVE_USD` (set to `0.05` below, or `0` to review every upload manually) holds `quarterly-economic-review-2025-q4.pdf` (`3 pages · about 6 model calls · $0.02–$0.28`) until you click **Start** or **Cancel**.

![Sources page holding a PDF for cost approval](docs/screenshots/01-sources-upload-approval.png)

### 2. Manage indexed reports in Library

Published reports appear under **Library** (`/library`) with figure counts and **Ready** badges (`Quarterly Economic Review` with 3 charts and tables, plus `Financial Stability Report` and `Energy and Grid Outlook` with 2 each). From each row you can jump to that report's figures via **View results**, select published reports to open in **Chat**, update publisher, series, or edition metadata via **Edit details**, open **Details** to trigger an in-place **Re-read** while keeping published items searchable, or click **Move to trash** to hide a report immediately with 30-day zero-reingestion **Restore** (`CS_TRASH_DAYS`) from the **Trash** tab.

![Library listing three indexed reports and seven figures](docs/screenshots/02-library.png)

### 3. Search figures offline

Type `inflation` in **Search** (`/?q=inflation`). Keyword search, **Type**, **Publisher**, **Series**, and **Report** filters, **Group by report**, and **Grid** or **List** views query local SQLite FTS5 directly without model gateway calls, narrowing the seven-figure catalog to three matching charts and tables across the three indexed reports.

![Search results for inflation with report filters](docs/screenshots/03-search-results.png)

### 4. Verify on the source page and copy with citation

Clicking **Inflation and Policy Rate Trajectory, 2021-2025** opens the Lightbox in **Original crop** view (shown near the top of this page) with **Zoom out**, **Reset**, and **Zoom in** controls and the **Details** rail. The **Figures in this chart** numerical table (and **Redraw · approximate** tab) renders whenever structured series or table cells are stored for an item, as seeded on that demo chart. Under default preview routing (`config/routes/routes-2026-12-26.1.json`), newly ingested PDFs run Stage-1 figure and citation detection (`figures_only`) without Stage-2 numerical series or cell extraction.

Switching to **On page** outlines the extracted region directly on rendered page 1 of `Quarterly Economic Review` so you can check surrounding prose and footnotes in context. **Copy image + citation** copies (or downloads) the cropped PNG with `Citation` and `ItemVersion` PNG `tEXt` metadata chunks embedded inside the file, while **Open PDF at p. 1** opens the stored original PDF at that page.

![Lightbox highlighting the chart on rendered page 1](docs/screenshots/05-source-page-highlight.png)

<details>
<summary>Responsive mobile catalog view (390×844)</summary>

<p>On narrow screens, facets fold behind <strong>Filters (0)</strong> and top navigation folds behind <strong>Menu</strong> above a two-column figure grid.</p>

<img src="docs/screenshots/06-mobile-search.png" alt="Mobile search view with a two-column chart grid" width="320" />

</details>

## Scoped PDF Chat preview

**Chat** (`/chat` and `/v1/conversations`) adds multi-turn question answering scoped strictly to one or more published PDFs that you select from Chat or Library.

- **Disabled by default** — shipped routing (`config/routes/routes-2026-12-26.1.json`) omits `answer.plan` and `answer.write`. On a default checkout, `/chat` keeps **Send** disabled (`GET /v1/chat/capabilities` reports `ready` `false`) and directs you to offline Search (`/`). Setting `CS_CHAT_MAX_USD_PER_TURN` and `CS_CHAT_MAX_USD_PER_THREAD` alone does not activate Chat. Enabling Chat also requires supplying a `CS_MODEL_RULES_FILE` rule table with both `answer.plan` and `answer.write` backed by verified local evaluation gate proofs matching the Chat write schema (plus `OPENROUTER_API_KEY` when using a remote gateway).
- **Pinned sources and cited evidence** — each conversation pins the exact published document versions selected at thread creation so citations remain reproducible. Retrieval filters both indexed figures and local page-text spans to those pinned versions before ranking, using at most three prior completed exchanges (capped at 2,048 UTF-8 bytes) for follow-up context. Released answers emit only verified structured numbers (when available), **verbatim source-page quotes** with deterministic framing (free paraphrase is disabled), controlled clarification choices when series or periods are ambiguous, and **inline original cropped charts or tables** (**Inspect**, **On page**, **Copy image + citation**, and **Open PDF at p. N**). Prose citations open a versioned page viewer (`/v1/documents/{id}/versions/{vid}/pages/{pageNo}`) that highlights matched Poppler word boxes or falls back to the full page image and exact quote when word geometry is unavailable.
- **Privacy disclosure, spend caps, and local storage** — before the first remote send (or whenever the model destination changes), `/chat` requires acknowledging what leaves the workstation. Only your question, bounded prior released context, and permitted evidence text and metadata from the selected PDFs are sent to `CS_MODEL_BASE_URL`, while source PDFs, full page images, and figure crops remain on local disk. Billable turns require finite `CS_CHAT_MAX_USD_PER_TURN` and `CS_CHAT_MAX_USD_PER_THREAD` limits, reserve micro-dollars atomically alongside any workspace or principal caps (`PUT /v1/usage/limits`) and `CS_ASK_*` call/round/retry/timeout limits, and hold quarantined spend if an interrupted dispatch awaits reconciliation. Conversations stay in local SQLite (`catalog.db`) until you click **Delete**. Moving a cited PDF to Trash immediately redacts affected claims and denies uncached page and crop requests (`Cache-Control` `private, no-store`).

## Architecture

```mermaid
flowchart TD
  subgraph Local["Local workstation"]
    Surfaces["Web UI, CLI, and MCP"] --> Core["Application and domain core"]
    Worker["Background ingest worker"] --> Core
    Core --> Storage["SQLite catalog and files"]
    Core --> PDF["Sandboxed PDF renderer"]
    Core --> Client["Model gateway adapter"]
  end
  subgraph Remote["Configured model endpoint"]
    Models["Vision and embedding service"]
  end
  Client -.->|"Approved extraction requests"| Models
```

### Module boundaries

Exhibit separates pure rules from storage, PDF tools, and network clients so every surface shares the same verified behavior (`npm run check:boundaries` enforces these import rules during `npm run ci`).

- `core/domain` keeps citation formatting, publication state rules, model routing and proof checks, and answer, quote, and exhibit verification pure and testable offline.
- `core/application` coordinates workflows across ingestion, publication, indexing, search, exports, deletion, usage limits, asks, and scoped conversations (`core/application/chat`).
- `core/adapters` connects those workflows to SQLite, local files, OS-sandboxed Poppler PDF rendering, FTS5, `sqlite-vec`, and page-span search indexes, and the configured model gateway.
- `core/compose.ts` wires the application once for the Next.js pages (`app/`), isolated React UI (`ui/`), `/v1` HTTP and SSE routes (`http/`), MCP server (`mcp/`), background worker (`worker/`), and command-line tool (`cli/`).

### Local disk storage (`CS_DATA_ROOT`)

Keeping everything under one local folder (`./data` by default) makes a catalog easy to inspect, back up, or discard without external infrastructure. `CS_DATA_ROOT` holds the SQLite catalog and conversation database (`catalog.db` in WAL mode), content-addressed PDFs, page text, and rendered crops (`blobs/`, deduplicated by SHA-256), derived keyword, vector, and page-span search files (`index/`), staged uploads (`inbox/`), and the local sign-in token (`secrets/local-token`).

### Background jobs and indexing

Running `./bin/chart-search start --role all` starts the loopback web server alongside a background worker (`worker/`) so PDF uploads, watched-folder scans, search indexing, conversation turns, and scheduled retention cleanup never block the browser UI. Jobs run from SQLite under bounded concurrency and leases (`CS_WORKER_CONCURRENCY`, `CS_JOB_MAX_RUNNING_PER_WORKSPACE`, and `CS_JOB_LEASE_MS`).

When extraction finishes, Exhibit publishes the new document version to the SQLite catalog first and then updates local SQLite FTS5 keyword tables, page-text span indexes, and optional `sqlite-vec` embeddings (`CS_VECTOR_STORE`, batched by `CS_INDEX_BATCH_SIZE`). Separately, `./bin/chart-search rebuild --projection` reconstructs derived SQLite catalog rows in `catalog.db` (pages, items, charts, tables, continuations, active user corrections, and corpus counts) from stored canonical JSON blobs offline without paid model calls. It does not rebuild the search index files under `index/`.

### HTTP API, SSE, and MCP permissions

`http/` serves the `/v1` JSON and Server-Sent Events API (bounded by `CS_SSE_MAX_PER_PRINCIPAL`) validated against the tracked OpenAPI snapshot (`tests/contract/openapi.snapshot.json`), from which `npm run gen:api` generates gitignored client TypeScript types (`ui/api/schema.d.ts`) automatically before `lint`, `typecheck`, and `build`. Routes declare permissions, scopes, and rate limits, with optional audit records and `Idempotency-Key` replay on write requests so retries do not duplicate work.

`mcp/` exposes a narrow subset of those routes to local MCP clients — read-only catalog and search tools (`read` scope) plus the separately permissioned standalone `ask` tool (`ask` scope and `ask` permission). Document-derived fields carry `x-untrusted` metadata, and MCP tools accept no file path or URL arguments.

### Privacy and network boundary

- **Local catalog work (no API key)** covers starting the server and worker, signing in, Poppler preflight and page rendering, browsing, FTS5 keyword search (`/?q=...`), filtering, Lightbox **Original crop** and **On page** views, **Copy image + citation** PNG export, PDF downloads, reading existing local conversation history, metadata edits, 30-day Trash and Restore, `./bin/chart-search rebuild --projection`, and `npm run ci`.
- **Opt-in model gateway calls** go to `CS_MODEL_BASE_URL` when you approve PDF extraction or send requests through enabled model-backed `/v1` routes. Routing enforces `CS_PRIVACY_LEVEL` (`no_train` by default, `zdr` for zero-data-retention providers, or `local_only` for local models with no remote fallback) and reserves micro-dollar budgets before dispatching calls.

## Pre-MVP scope and limitations

- **Chat and Ask disabled in default routing** — `/chat`, `/v1/conversations`, `/v1/asks`, and the MCP `ask` tool ship in code, while `config/routes/routes-2026-12-26.1.json` omits `answer.plan` and `answer.write` until public answer-evaluation gates close. By default `/chat` disables **Send**, `POST /v1/asks` and `POST /v1/conversations/{id}/turns` return `503` (`capability_unavailable`), and the MCP `ask` tool fails before any model call. Finite `CS_CHAT_MAX_USD_PER_TURN` and `CS_CHAT_MAX_USD_PER_THREAD` budgets are required for billable Chat turns, yet cannot activate Chat without verified `answer.plan` and `answer.write` route proofs.
- **Verbatim prose, pinned editions, and no OCR** — when Chat is enabled via `CS_MODEL_RULES_FILE`, prose claims use verbatim source-page spans plus deterministic framing (free paraphrase stays disabled), scanned image-only pages without a PDF text layer receive no OCR, changing selected PDFs starts a new conversation, and in-place re-reads or trashed editions pause follow-ups on existing threads until you start a new chat with current editions.
- **Figure-first default extraction (`figures_only`)** — shipped routing enables Stage-1 page detection (`extract.page.detect`), second-read checks (`extract.check.second`), and text embeddings (`embed.text`) while leaving Stage-2 chart-series (`extract.chart.series`) and table-cell (`extract.table.cells`) routes disabled by default. Newly ingested PDFs produce cropped figures, page highlights, and citations without numerical series/cell tables, CSV/TSV export controls stay hidden in the web UI, and Chat numerical claims rely on verbatim page text unless structured series or cells exist.
- **Unreleased preview evaluation placeholders and loopback boundary** — `eval/calibration/strength.placeholder.json` and `eval/densities/placeholder.json` carry placeholder markers, `sample-corpus/manifest.json` is empty pending public corpus runs, and open milestone attestations in `criteria.milestones.json` keep `--final` release promotion blocked while `npm run release:check -- --public-ci --smoke` passes. Top-bar navigation covers **Search** (`/`), **Library** (`/library` and `/library/trash`), **Chat** (`/chat`), **Add PDFs** (`/sources`), **Settings** (`/settings/appearance`), keyboard shortcuts (`?`), and the Lightbox over loopback (`127.0.0.1`, `localhost`, or `::1`), where the local OS user account is the trust boundary.

## Requirements

- Node 24 (`.nvmrc`, `>=24 <25`)
- `poppler-utils` (`pdftoppm`, `pdftotext`, `pdfinfo`)
- `ffmpeg` (`ffprobe`, used for bounded audio duration checks and integration tests)
- `unzip` (used by ZIP export integration tests)
- `gitleaks` (for `npm run check:secrets`)
- Playwright browsers for browser and UI test suites (`npx playwright install chromium-headless-shell chrome`)

## Quick start

Install dependencies, build the production Next.js bundle, and start the supervised web server and background worker against a local data directory.

```bash
npm ci
npm run build
./bin/chart-search start --role all
```

On first launch, Exhibit initializes `./data` (`CS_DATA_ROOT`) with `catalog.db`, `blobs/`, `index/`, `inbox/`, and `secrets/local-token`, binds `127.0.0.1:3000` (override the port with `--port <port>`), and prints a sign-in link.

```text
Open exhibit: http://127.0.0.1:3000/auth/local?token=<local-token>
```

Open that URL in your browser to set the local `HttpOnly` session cookie and load the gallery UI at `/`. You can inspect resolved settings (with secrets redacted) at any time.

```bash
./bin/chart-search config print
```

### What works without an API key

You do not need `OPENROUTER_API_KEY` to start Exhibit, sign in, open the web UI, browse or keyword-search an existing `CS_DATA_ROOT` catalog, inspect **Original crop** and **On page** views in the Lightbox, use **Copy image + citation** or download original PDFs, browse existing local conversations on `/chat`, edit document details, move documents to Trash, restore from Trash, or run the offline test suite (`npm test` and `npm run ci`).

### Ingesting new PDFs (external data and cost controls)

Extracting charts and tables from new PDFs against the default remote gateway (`CS_MODEL_BASE_URL`, `https://openrouter.ai/api/v1`) requires `OPENROUTER_API_KEY`, supplied either in the environment or via a `<VAR>_FILE` secret path. Keep that secret file outside the repository checkout and private to your OS user (for example, `mkdir -p -m 700 "$HOME/.config/exhibit"` and `chmod 600 "$HOME/.config/exhibit/openrouter-key"`).

```bash
CS_INGEST_AUTO_APPROVE_USD=0 \
OPENROUTER_API_KEY_FILE="$HOME/.config/exhibit/openrouter-key" \
./bin/chart-search start --role all
```

Keep two operational boundaries in mind before uploading PDFs.

- During remote extraction, Exhibit renders non-blank PDF pages locally with Poppler and sends rendered page images, extracted page text, and short item metadata strings (for text embeddings) to `CS_MODEL_BASE_URL` under `CS_PRIVACY_LEVEL` (`no_train` by default). Only upload PDFs you are authorized to send to your configured endpoint, or point `CS_MODEL_BASE_URL` at a loopback-hosted OpenAI-compatible server (loopback endpoints do not require `OPENROUTER_API_KEY`).
- Setting `CS_INGEST_AUTO_APPROVE_USD=0` overrides the `$2` auto-approve default (`CS_INGEST_AUTO_APPROVE_USD` `2`) and holds every uploaded PDF in **Waiting for your OK** after local preflight so zero model calls run until you review the USD estimate and click **Start**. Documents estimated above `CS_INGEST_MAX_USD_PER_DOCUMENT` (`$20` by default) are refused. You can also set daily and monthly workspace `block` caps via `PUT /v1/usage/limits`, inspect spend via `GET /v1/usage`, and pair them with provider-side API key limits.

## Configuration

All configuration is read from environment variables (or `<VAR>_FILE` paths pointing to a file).

| Variable | Default | Purpose |
| --- | --- | --- |
| `CS_DATA_ROOT` | `./data` | Root directory for catalog data and blobs. |
| `CS_BACKUP_DIR` | unset | Directory for offline backups (outside the data root). |
| `OPENROUTER_API_KEY` | unset | OpenRouter credential (optional, as keyword search and browsing work without it). |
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
| `CS_CHAT_MAX_USD_PER_TURN` | unset | Finite positive USD cap across all model attempts for one chat turn (required with `CS_CHAT_MAX_USD_PER_THREAD` for billable Chat turns alongside verified `answer.*` route proofs). |
| `CS_CHAT_MAX_USD_PER_THREAD` | unset | Finite positive cumulative USD cap across all turns in one chat thread (required with `CS_CHAT_MAX_USD_PER_TURN` for billable Chat turns alongside verified `answer.*` route proofs). |
| `CS_TRASH_DAYS` | `30` | Retention period in days before trashed documents are purged automatically. |
| `CS_PURGE_COMPACT_WAIT_S` | `300` | Maximum seconds `purge.compact` waits for leased jobs before deferring. |
| `CS_PURGE_COMPACT_MAX_S` | `3600` | Maximum seconds the catalog maintenance flag stays held before expiring. |
| `CS_PURGE_COMPACT_MAX_QUEUE_S` | `3600` | Maximum seconds a queued `purge.compact` waits behind queued purges before claiming. |
| `CS_PURGE_COMPACT_DEFER_MAX` | `24` | Maximum compaction deferrals before surfacing residue status. |
| `CS_ASSET_WIDTHS` | `320,480,640,960,1280,1920` | Comma-separated responsive width ladder for crop and page image variants. |
| `CS_SSE_MAX_PER_PRINCIPAL` | `5` | Maximum concurrent SSE streams allowed per principal. |

## Local Server Boundary

Opening the local token URL (`/auth/local?token=<token>`) sets an `HttpOnly`, `SameSite=Strict` cookie and redirects with `303` to `/`, loading the gallery UI. Every response carries `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, and a strict Content Security Policy with `frame-ancestors 'none'`.

As a residual risk, a browser cookie is scoped to the host, not the port, so another server the same OS user runs on `localhost` receives the cookie. Pages on that other port cannot read responses or frame Exhibit pages, and `Origin` plus `Sec-Fetch-Site` checks refuse cross-port cookie requests other than top-level GET navigations (which change nothing). Because any process running as the same OS user can already read `secrets/local-token`, the local security boundary is the OS account.

## MCP

Exhibit exposes an MCP surface over stdio (`chart-search mcp --stdio`, acting as the local user with no token) and over Streamable HTTP at `/mcp` (requiring the local Bearer token and a validated loopback `Origin`). Only read-only catalog and search tools (`read` scope) and the separately permissioned `ask` tool (`ask` scope and `ask` permission, currently disabled in default preview routing) are registered. Document-derived fields are flagged `x-untrusted`, and no tool accepts a file path or URL.

As a residual risk, an external MCP client can be steered by untrusted document text it reads through MCP.

1. **Spend** — per-ask caps bound one ask, not how many asks a looping client issues. By default no spend cap is set — configure caps via `PUT /v1/usage/limits` to bound total spend, and inspect spend by source via `GET /v1/usage`.
2. **Exfiltration** — the local token gives an MCP client read access to the whole corpus, creating an exfiltration path if that client also holds an outbound tool (such as web fetch or email) and is steered to forward corpus content. Do not give an MCP client outbound tools while it reads untrusted documents.

## CLI

| Command | Purpose |
| --- | --- |
| `chart-search config print` | Print resolved configuration with secrets redacted and value sources. |
| `chart-search start` | Start web and/or worker processes (`--role web\|worker\|all`). |
| `chart-search mcp` | Run the MCP server over stdio (`--stdio`) for read-only catalog tools and the separately permissioned `ask` tool. |
| `chart-search rebuild --projection` | Rebuild derived SQLite catalog rows (`catalog.db`) from canonical JSON blobs and re-apply corrections without rebuilding `index/` search indexes (`--workspace <ws_id>` limits it to one workspace). |

## Scripts

- `npm run gen:api` — generate gitignored `ui/api/schema.d.ts` client types from `tests/contract/openapi.snapshot.json`.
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
- `npm run test:browser` — run browser tests in sandboxed Chromium headless shell locally and packaged Chrome on GitHub Actions.
- `npm run test:ui` — run multi-viewport Playwright UI and accessibility tests.
- `npm run ci` — run the full CI gate chain locally.
