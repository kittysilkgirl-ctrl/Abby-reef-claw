---
okf_version: "0.1"
artifact: "decision-log"
project: "abby-reef"
priority: "critical"
updated_at: "2026-12-27T19:47:00Z"
---

# Abby Reef — Clean-Sheet Decision Log (Mandatory)

## Baseline Governance References (Inherited from Clean-Sheet Specs)
- **`D-028` (Referenced in `D-039`, `D-043`):** History (`8812`) write-before-Cache (`8811`) ordering rule for durable event persistence.
- **`D-034`, `D-035`, `D-038` & Master Development & Infrastructure Protocol (Referenced across `D-039`–`D-043`):** Clean Architecture + MVVM + UDF, DataStore + Tink AES-256 (never `EncryptedSharedPreferences`), strongly typed models (no raw `JsonObject`), strictly zero tables/grids in docs/logs, and 1:1 unit tests passing before commit.
- **Legacy Snapshot Exclusion (`2026-12-20`):** `gdrive:Abby Reef — OKF Contract Snapshot (19 Dec 2026)` corresponds to the failed prototype build; `gdrive:Abby Reef — Clean-Sheet Rebuild (OKF v0.1)` is the canonical source of truth.

## Clean-Sheet Draft Specifications Indexed (`draft_pending_review`)

### D-039 — Loopback Architect-AG IDE Bridge
- **Date:** `2026-12-20`
- **Status:** `draft_pending_review`
- **Artifact:** `okf/requirements/architect-ag-ide-bridge.yaml`
- **Summary:** Establish a `127.0.0.1` ThinkPad orchestrator coordinating a Gemini Architect and AG IDE Runner with canonical repo jailing, secret redaction, turn/timeout/budget caps, deterministic test-hash verification, public-repo leak scanning, Explicit Check-In Refusal Gate, and SHA-256 hash-chained `.bridge/audit-ledger.jsonl`.

### D-040 — Mobile Client Bridge Console
- **Date:** `2026-12-20`
- **Status:** `draft_pending_review`
- **Artifact:** `okf/requirements/abby-reef-mobile-client-bridge-console.yaml`
- **Summary:** Expose `D-039` gates on Android (`BridgeConsoleScreen`, `BridgeDiffInspectorSheet`, `BridgeGateLauncherSheet`) over private tunnels with DataStore+Tink bearer tokens, `last_event_id` SSE/WS resume, lazy diffs, `> 500 KB` log pagination, crimson `Halt Gate`, and `BiometricPrompt` single-use `GateApprovalPayload` with TOCTOU `working_tree_hash` enforcement.

### D-041 — Mobile Multimodal Upload & Artifact Viewing
- **Date:** `2026-12-20`
- **Status:** `draft_pending_review`
- **Artifact:** `okf/requirements/abby-reef-mobile-multimodal-and-artifacts.yaml`
- **Summary:** Implement zero-permission `PickVisualMedia` image/chunked-video uploads, XSS-hardened offline Mermaid/SVG `WebView`, Media3 authenticated progressive/HLS video playback, and SAF/`MediaStore.Downloads` 64 KB streamed file artifacts with upfront `StatFs` / `ENOSPC` handling and mandatory SHA-256 verification.

### D-042 — Mobile Mode Switch, Voice Input & Agent Matrix (CONFLICT / MERGE REQUIRED)
- **Date:** `2026-12-20`
- **Status:** `draft_pending_review` (two overlapping files exist and must be reconciled before implementation)
- **Artifacts:**
  - `okf/requirements/abby-reef-mobile-modes-and-multi-agent.yaml` (`14:00:00Z`)
  - `okf/requirements/abby-reef-mobile-mode-switch-and-agents.yaml` (`14:03:00Z`)
- **Open Conflict Details:**
  - `modes-and-multi-agent.yaml` specifies multi-agent fan-out checkboxes (`GK`, `Gem API`, `Muse API`, `Web Augmentation`) in `CHAT`/`RES` and locks `VIDEO` strictly to `GK`.
  - `mode-switch-and-agents.yaml` specifies a single `Abby` (`Gemini Core`) agent with `MODE OPTIONS • NONE` in `CHAT`, fixed `RES` roles (`Lead Researcher`, `Fact Auditor`, `Diagrammer`), and `Director/Video Synth/Media3 Streamer` in `VIDEO`, while adding the Deep Reef dark-mode palette, 200 ms scrub debounce, `OFFLINE` agent gating, and `ON_PAUSE`/`ON_STOP` mic release.
  - Note: Concept Image `04 — Chat Mode (Switch, Single Agent, No Options & Live Jobs Bar).jpg` aligns with the `14:03:00Z` single-agent `CHAT` design. Final merged contract awaits SK sign-off.

### D-043 — Multi-Job Scheduler, Dispatcher & Jobs Deck
- **Date:** `2026-12-20`
- **Status:** `draft_pending_review`
- **Artifact:** `okf/requirements/abby-reef-multi-job-scheduler-and-dispatcher.yaml`
- **Summary:** Support concurrent multi-job dispatch across modes with bounded pools, per-repo mutex/worktree isolation, DAG `depends_on` validation, durable SQLite/WAL schedules (`MisfirePolicy`), atomic shared `TokenBudgetLedger`, selective `Halt` vs global `HALT ALL`, UUIDv4 idempotency, `(job_id, working_tree_hash, nonce)` approval isolation, and `JobsDeckScreen` / `DispatchScheduleSheet`.

## Locked Infrastructure & Multi-AI Routing Decisions (`2026-12-25`)
*(Note: `D-044` and `D-045` are reserved by `abby-reef-master-client-and-bridge-spec.yaml` and `abby-reef-rag-prototype-harness-and-boundary-logging.yaml`.)*

### D-046 — Persistent Core VM Sizing & Spend Cap (`e2-medium` on GCP)
- **Date:** `2026-12-25`
- **Who:** `SK & AI (Gemini) — Approved by SK`
- **Code / Artifact Touched:** `infra/gcp-vm`, `claw.codebabe.dev`
- **Decision:** Host OpenClaw and Abby Reef on a Google Cloud `e2-medium` (2 vCPU, 4 GB RAM) with an attached persistent disk and a 2–4 GB swap file on disk. Do not provision Oracle or Hetzner VMs.
- **Why:** Stays strictly inside existing loaded Google VM credits (~£11 through 11 Jan 2027) with £0 extra out-of-pocket cash, while the swap file prevents OOM crashes under heavy parallel payloads.

### D-047 — Abby Reef Permanent Non-Relational Backing Store
- **Date:** `2026-12-25`
- **Who:** `SK & AI (Gemini) — Approved by SK`
- **Code / Artifact Touched:** `abby-reef/storage`, `surrealdb`
- **Decision:** Abby Reef is permanent memory, never temporal or in-memory-only. Back it with a high-capacity, non-relational store (SurrealDB / SurrealKV) on the attached persistent disk, using RAM strictly as a capped optional hot cache. Offload heavy media blobs (images, video, audio) to the 20 TB Google Drive and store only their SHA-256 hash, URI pointer, and adhesive tokens in the Reef.
- **Why:** Guarantees zero memory loss across VM reboots, matches the non-relational object/graph model, and keeps the active token graph lean on 4 GB RAM.

### D-048 — Stateless Colab G4 Coding Worker (Qwen over Tailscale)
- **Date:** `2026-12-25`
- **Who:** `SK & AI (Gemini) — Approved by SK`
- **Code / Artifact Touched:** `colab/g4-worker`, `openclaw/models.providers`
- **Decision:** Run Qwen (`Qwen4-35B-A3B` or `Qwen3.8-27B`) on a Google Colab G4 (96 GB RTX PRO 6000) via vLLM with prefix caching enabled, connected privately to the `e2-medium` VM over Tailscale. Treat Colab strictly as stateless compute; store zero persistent data on Colab.
- **Why:** Qwen handles all code development and local inference faster and cleaner than Llama, funded 100% by existing Ultra compute units, while staying stateless makes the 24-hour Colab reset painless.

### D-049 — Four-Leg Multi-AI Role Split
- **Date:** `2026-12-25`
- **Who:** `SK & AI (Gemini) — Approved by SK`
- **Code / Artifact Touched:** `openclaw/routing`, `openclaw.json`
- **Decision:** Lock explicit roles across all four legs wired off OpenClaw:
  - Qwen (Colab G4): All code development and heavy local inference.
  - Gemini (AI Studio) & Antigravity (AG): Project management, architecture, OKF specs, and automatic cloud fallback if Colab sleeps.
  - Grok (xAI API): Research cross-checks and audio/video workflow (prompts capped under 200K tokens to avoid 2x long-context billing).
  - Web Browser VM: Dedicated fourth leg for live online web research.
- **Why:** Uses existing pre-purchased credits (£30 AI Studio, £20 Grok, Ultra units, existing Browser VM) with clean separation of concerns so coding never drifts from architecture.

### D-050 — Parallel Correlation-ID Fan-Out & Branch Timeouts
- **Date:** `2026-12-25`
- **Who:** `SK & AI (Gemini) — Approved by SK`
- **Code / Artifact Touched:** `openclaw/orchestrator`
- **Decision:** OpenClaw splits queries and subqueries across the four legs in parallel and reassembles results via correlation IDs, enforcing hard per-branch timeouts (especially on the Web Browser VM).
- **Why:** Keeps total latency bound to the fastest returning branches and prevents a hanging website on the Browser VM from stalling the entire turn.

### D-051 — Hard Output & Diagram Rules
- **Date:** `2026-12-25`
- **Who:** `SK & AI (Gemini) — Approved by SK`
- **Code / Artifact Touched:** All docs and session outputs
- **Decision:** Never use ASCII art, grids, or tables. Render all architecture diagrams as proper visual graphics.
- **Why:** User preference and readability.

### D-052 — Live Bring-Up Verification: 4-Leg Routing, Parallel Fan-Out, D-028 SurrealDB Hook, Failover & Colab Bounce (`[E2E-PROVEN]`)
- **Date:** `2026-12-26`
- **Who:** `SK & AI (Gemini) — Approved by SK`
- **Code / Artifact Touched:** `/opt/abby-edge/server.js`, `/etc/systemd/system/abby-edge.service.d/abby-reef.conf`, `/etc/abby-reef/.env`, `/etc/abby-reef/surrealdb.env`, `abby-edge/server.js`
- **Decision:** Promote the clean-sheet `claw-vm` (`e2-medium`, 4 GiB swap, 58 GB disk) and `abby-edge` gateway to `[E2E-PROVEN]` across Blocks 1–6: persistent SurrealKV (`abby_reef.reef`, table `adhesive_token` on `127.0.0.1:8000`), four active legs (`qwen4-35b-a3b` on Colab G4 over userspace Tailscale, Gemini AI Studio, Grok xAI with 200K-token guard, and Cloud Run `gemini-browser-agent`), concurrent `X-Correlation-Id` fan-out (`POST /fanout`, 25s Browser / 30s LLM hard timeouts, proven on `corr-block5-20261226T125141Z`), strict `D-028` persistence ordering (`sequence: 1` History `8812` committed before `sequence: 2` Cache `8811` and `sequence: 3+` subject-first adhesive fact tokens with SHA-256 + Drive URI pointers only), automatic Leg 2 Gemini failover (`corr-failover-20261226T125934Z`), and zero-config Colab G4 bounce recovery in 714 ms (`corr-bounce-20261226T130102Z`).
- **Why:** Locks a reproducible, disk-durable four-leg orchestration baseline within existing credits before wiring the Wire Contract v1.2 mobile endpoints and auditing the post-`0059947` Android client pass.

### D-053 — Pre-`/v1/*` Edge & SurrealDB Hardening: Parameterized `/rpc` Writes, Single-Table Indexes, Dedicated SSE Pool, Qwen Fast-Probe Circuit Breaker & Configurable `maxTokens`
- **Date:** `2026-12-26`
- **Who:** `SK & AI (Gemini) — Approved by SK`
- **Code / Artifact Touched:** `AG/okf/.okf/decision-log.md`, `abby-edge/server.js`, `abby-edge/test_d053_slice.js`, `/opt/abby-edge/server.js`, SurrealDB `abby_reef.reef` (`adhesive_token` indexes), `/usr/local/bin/abbey`
- **Decision:** Harden `abby-edge` and SurrealDB ahead of full Wire Contract v1.2 mobile routing while keeping `D-028` single-table (`adhesive_token`) and History-first invariants intact: (1) replace raw JSON string concatenation in `CREATE adhesive_token CONTENT` with bound variables over SurrealDB `POST /rpc`, normalize indexable fields across `history` (`8812`), `cache` (`8811`), and `subject_fact`, and define single-table B-tree indexes plus BM25 `reef_analyzer` full-text index `idx_reef_ft` on `searchText` (rejecting separate relational/normalized tables and multi-facet rollback transactions that would risk losing `8812` history); (2) carve `GET /v1/events` SSE streams onto a dedicated `sseInFlight` counter (`MAX_SSE_CLIENTS=4`, 20s heartbeat, live `reef.turn.committed` events) completely separate from `MAX_INFLIGHT=8`; (3) add a 2.5s TCP connect probe and 2-failure / 60s cooldown circuit breaker on Colab Leg 1 (`qwen`) so an offline Colab runtime fails fast without stalling worker slots for 30s; and (4) raise default `maxTokens` from 512 to 1024 (configurable `[64, 4096]`) across Qwen, Gemini, and Grok.
- **Why:** Closes the four real failure modes surfaced by the 26 Dec multi-engine architecture assessment (raw SurrealQL JSON interpolation, SSE slot starvation under `MAX_INFLIGHT=8`, 30s Colab Tailscale stalls, and 512-token mid-word truncation) with 1:1 local automated tests and zero credit bloat.

### D-054 — Pre-`/v1/*` Runtime Polish: SSE Dirty-Drop Socket Reclaim, HTTP `/health` Colab Probe & Deadline-Aware LLM Timeout Scaling
- **Date:** `2026-12-26`
- **Who:** `SK & AI (Gemini) — Approved by SK`
- **Code / Artifact Touched:** `AG/okf/.okf/decision-log.md`, `abby-edge/server.js`, `abby-edge/test_d054_slice.js`, `/opt/abby-edge/server.js`, `/usr/local/bin/abbey`
- **Decision:** Close the three concrete runtime polish items surfaced by the 3-engine `D-053` checkpoint audit before opening `D-055` (`/v1/*` mobile routes): (1) harden `/v1/events` SSE streams against dirty mobile radio drops (5G/Wi-Fi transitions without TCP `FIN`) by arming `req.socket.setKeepAlive(true, 15000)` + `setNoDelay(true)` and forcing `!res.write(...)` heartbeat flush failures or socket write errors to invoke `res.destroy()` and immediately decrement `sseInFlight` once; (2) replace the raw TCP connect probe on Colab Leg 1 (`qwen`) with a 2.5s HTTP `GET /health` check against `colab-qwen-g4:8000/health` (falling back to `/v1/models` only on HTTP 404) so wedged vLLM/CUDA processes or proxy edges with open TCP ports still fail fast into the 60s circuit breaker; and (3) scale per-leg LLM timeouts deterministically from `30000ms` (`<=1536` tokens) up to `60000ms` (`4096` tokens) while scaling the ThinkPad `abbey` CLI socket timeout to match.
- **Why:** Prevents zombie mobile sockets from exhausting the 4-slot SSE pool, eliminates tunnel/open-port false positives when Colab vLLM is unhealthy, and stops high-token (`>1536..4096`) decode runs from clipping against a fixed 30s timeout.

### D-055 — Three-Stage Gated CR Coding Workflow (Gemini Pre-Pass -> Qwen Coding -> Gemini Gate Review)
- **Date:** `2026-12-26`
- **Who:** `SK & AI (Gemini) — Approved by SK`
- **Code / Artifact Touched:** `AG/okf/.okf/decision-log.md`, `okf/requirements/abby-cr-gemini-qwen-gated-workflow.yaml`, `abby-edge/cr_workflow.js`, `abby-edge/server.js`, `abby-edge/test_d055_workflow.js`, `/opt/abby-edge/cr_workflow.js`, `/opt/abby-edge/server.js`, `/usr/local/bin/abbey`
- **Decision:** Add a single-pass gated CR development workflow (`POST /workflow/cr`, alias `POST /v1/workflows/cr`, 128 KB body limit, and `abbey --cr` CLI mode) executing three sequential stages under one shared `correlationId`: (1) Stage 1 (`gemini_prepass`, 35s cap) sends `(cr, requirement)` to Leg 2 Gemini (`responseMimeType: application/json`) for functional review, edge-case augmentation, and verifiable `acceptanceCriteria`; (2) Stage 2 (`qwen_coding`, 90s cap, default `4096` tokens, `<think>` stripped, unclosed `<think>` detected) sends `(cr, augmentedRequirement, acceptanceCriteria)` exclusively to Leg 1 Qwen on Colab G4 with automatic Gemini coder fallback disabled so Gemini never grades its own code; and (3) Stage 3 (`gemini_gate_review`, 40s cap, fail-closed JSON validation) audits Qwen's `codeArtifact` back through Leg 2 Gemini against `acceptanceCriteria`. Passing runs return `workflowStatus: "PASSED"` with the verified code; rejections or stage faults fail closed without hidden retry loops and return `workflowStatus: "STEP_FAILED"` (`failedStage` identified) bundled with the upgraded requirement, draft code, unmet criteria, defects, and remediation feedback, while committing the full turn to SurrealDB `adhesive_token` in strict `D-028` History-first (`8812` -> `8811` -> `subject_fact`) order.
- **Why:** Automates SK's Gemini-review + Qwen-coding pipeline end to end behind Abby while preserving reviewer independence, zero hidden token-burn loops, and an actionable failure dossier whenever a step fails.

### D-057 — Bind `Abby-reef-claw` GitHub Repository, Extract Standalone Python Modules, Snapshot Redacted Reef Configs & Enforce Pre-Commit Secret/OKF Gate
- **Date:** `2026-12-26`
- **Who:** `SK & AI (Gemini) — Directed by SK`
- **Code / Artifact Touched:** `.gitignore`, `.okf/decision-log.md`, `abby-edge/package.json`, `python/abbey_client.py`, `python/reef_config_redactor.py`, `python/test_abbey_python.py`, `cli/abbey`, `scripts/verify_okf_checkin_gate.py`, `infra/claw-vm/*`
- **Decision:** Bind the local `~/projects/abbyreef` workspace non-destructively to `https://github.com/kittysilkgirl-ctrl/Abby-reef-claw.git`, unify `.okf/decision-log.md` at the repository root, extract the embedded `abbey` Python client into standalone unit-tested Python modules (`python/abbey_client.py`, `python/reef_config_redactor.py`, `python/test_abbey_python.py`) backed by tracked launcher `cli/abbey`, export sanitized/redacted `claw-vm` Reef configurations (`Caddyfile`, systemd units, `openclaw.redacted.json`, `.env.example` templates) into `infra/claw-vm/`, and install `scripts/verify_okf_checkin_gate.py` as `.git/hooks/pre-commit` to block commits lacking ADR entries, passing Node/Python unit tests, or zero-secret verification.
- **Why:** Puts all Reef configuration, Python tooling, `abby-edge` workflow code, and OKF specs under clean GitHub version control in `Abby-reef-claw.git` without risking credential leaks or overwriting existing remote history.

### D-056 — Unleashed Local Qwen Context, Thinking-Mode CR Steering, 8192-Token Gemini JSON Gate & Safe `--out` Artifact Handling
- **Date:** `2026-12-26`
- **Who:** `SK & AI (Gemini) — Approved by SK`
- **Code / Artifact Touched:** `AG/okf/.okf/decision-log.md`, `okf/requirements/abby-cr-gemini-qwen-gated-workflow.yaml`, `abby-edge/cr_workflow.js`, `abby-edge/server.js`, `abby-edge/test_d056_workflow.js`, `/opt/abby-edge/cr_workflow.js`, `/opt/abby-edge/server.js`, `/usr/local/bin/abbey`
- **Decision:** Fix all four bottlenecks exposed by the live `CR-MAT-002` run: (1) remove artificial `max_tokens` rationing on self-hosted Colab G4 Qwen (`vLLM`) by omitting `max_tokens` unless explicitly overridden via `qwenMaxTokens`, letting vLLM dynamically allocate `max_model_len - prompt_tokens` while checking `finish_reason === "length"` and raising the Stage 2 coding wall-clock cap to `180s`; (2) steer Qwen with thinking-mode sampling (`temperature: 0.6`, `top_p: 0.95`), structured `<think>` dry-run verification, Stage 1 `deliverableMode` (`SINGLE_FILE_CODE` vs `MULTI_FILE_CODE`) + `implementationTraps` so Qwen does not invent unrequested extra files or trailing prose, and automatic outer code-fence extraction on `SINGLE_FILE_CODE`; (3) raise Gemini Stage 1 and Stage 3 `maxOutputTokens` from `2048` to `8192` (`60s` stage caps, `finishReason` check) so internal `gemini-3.8-flash` thinking tokens do not truncate the JSON gate response mid-string; and (4) update `abbey --cr --out FILE` so `STEP_FAILED` writes to `FILE.failed.txt` instead of polluting `FILE` with Markdown prose, plus add opt-in `--repair` (`maxRepairPasses: 1`) while keeping single-pass fail-closed as default.
- **Why:** Self-hosted Qwen on the 96 GB Colab G4 incurs zero per-token API cost and performs best with unconstrained reasoning headroom and `0.6 / 0.95` thinking sampling, while Gemini's shared thought+output token accounting required `8192` `maxOutputTokens` to complete Stage 3 JSON gate verdicts reliably.

### D-058 — Hardened Jailed Google Drive Asset Sink on `claw-vm` (`drive.file` REST-Only, Pinned `rootFolderId`, Byte/Base64 Secret Guard & `8812` Orphan Rollback)
- **Date:** `2026-12-26`
- **Who:** `SK & AI (Gemini) — Directed by SK (Tagged as Config Work)`
- **Code / Artifact Touched:** `.okf/decision-log.md`, `okf/requirements/abby-drive-asset-sink.yaml`, `abby-edge/drive_asset_sink.js`, `abby-edge/cr_workflow.js`, `abby-edge/server.js`, `abby-edge/package.json`, `abby-edge/test_d058_drive_sink.js`, `python/abbey_client.py`, `python/bootstrap_drive_oauth.py`, `python/test_abbey_python.py`, `cli/abbey`, `infra/claw-vm/openclaw-save-drive-skill.md`
- **Decision:** Implement an IoC-injected Google Drive Asset Sink (`abby-edge/drive_asset_sink.js`) on `claw-vm` hardened against all P0/P1 findings from the 3-engine `abbey-1798300446` red-team review: (1) drop the `rclone` fallback completely so every upload runs over Google Drive v3 REST using an OAuth2 `drive.file` refresh token stored `0600` on `claw-vm`; (2) pin `ABBY_DRIVE_ROOT_FOLDER_ID` for `Abby Reef — Assets` (persisted `0600` on bootstrap via `python/bootstrap_drive_oauth.py` or first-run lock) and serialize subfolder lookups behind per-path Promise locks; (3) scan `relativePath`, decoded raw bytes, embedded base64 spans, and live runtime env secrets (`AIza`, `ya29.`, `1//0`, `xai-`, `sk-ant-`, `sk-`, `AKIA`, `tskey-`, `ghp_`, JWTs, PEM keys, and `/etc/abby-reef/.env` secret literals), block opaque archive extensions (`.zip`, `.tar`, `.gz`, `.7z`, `.rar`), enforce a `25 MiB` cap, and return only the matched rule name on `HTTP 422`; (4) deduplicate `(relativePath, sha256)` via indexed `assetKeys` on SurrealDB `adhesive_token`, emit immutable `gdrive://file/<fileId>?path=...` URIs, and execute a compensating Drive `DELETE` if `sequence=1` (`8812` History) fails to commit; (5) expose `POST /v1/assets/drive` (+ `/usr/local/bin/abby-save-drive` & OpenClaw `SKILL.md`) alongside `saveToDrive` / `--save-drive` on `/workflow/cr` (strictly post-Stage-3 `PASSED`) and `/fanout`, while raising `/fanout` default cloud `maxOutputTokens` from `1024` to `4096`.
- **Why:** Gives OpenClaw ("Abby") and `abbey` CLI workflows a single auditable doorway to save generated code, reports, and media into SK's 20 TB Google Drive without exposing OAuth tokens to stateless Colab G4 (`D-048`), risking full-Drive access leaks, or leaving unindexed orphans outside `D-028` History.

### D-059 — Replace `abbey` With Six Global Shell Commands (`Abbey`, `aiall`, `Qwen`, `Gem`, `GK`, `GKimage`) & Local Dialect Help File
- **Date:** `2026-12-26`
- **Who:** `SK & AI (Gemini) — Directed by SK`
- **Code / Artifact Touched:** `.okf/decision-log.md`, `okf/requirements/abby-six-global-clis.yaml`, `docs/abby-command-dialect.md`, `abby-edge/grok_image.js`, `abby-edge/server.js`, `abby-edge/test_d059_gkimage.js`, `python/abbey_client.py`, `python/test_abbey_python.py`, `cli/Abbey`, `cli/aiall`, `cli/Qwen`, `cli/Gem`, `cli/GK`, `cli/GKimage` (removing `cli/abbey` and `/usr/local/bin/{abbey,abbey.sh,abby}`)
- **Decision:** Delete legacy `abbey` / `abby` wrappers and replace them one file at a time with six global commands in `/usr/local/bin/`: `Abbey` (strictly OpenClaw Abby via `/query` with no raw-AI fallback, syncing `OPENCLAW_GATEWAY_TOKEN` into `/etc/abby-reef/.env` and locking OpenClaw Qwen4 reasoning permanently to `high` and no multi-AI `--cr` flags, plus local `docs/abby-command-dialect.md` on `help`/`dialect`), `aiall` (multi-engine `/fanout`), `Qwen`, `Gem`, `GK` (single-leg `/fanout`), and `GKimage` (`POST /v1/images/grok` on `claw-vm` returning a rendered image download URL).
- **Why:** Keeps `Abbey` purely Abby with zero hidden raw-AI routing, gives direct one-word commands for each engine and Grok image rendering, and keeps API keys on `claw-vm`.

### D-060 — Abby Reef Temporary Mobile Web Supervision & Routing Console
- **Date:** `2026-12-27`
- **Who:** `SK + Grok (specked with Gem)`
- **Code / Artifact Touched:** `.okf/decision-log.md`, `abby-edge/server.js`, `abby-edge/console_ui.js`, `scripts/pair_mobile_console.sh`, `abby-edge/test_d060_console.js`, `abby-edge/package.json`, `infra/claw-vm/caddy/Caddyfile`
- **Decision:** Add a temporary, hardened, same-origin mobile web supervision console on `abby-edge` with full API-level routing parity with `e792b28` (`D-058` / `D-059`). SK overrode the original `/console` path for security hygiene: the console HTML is served at `GET /ARC01` and `GET /abby-edge/ARC01`, with `/arc01` and `/abby-edge/arc01` accepted case-insensitively so mobile browsers that lowercase the path still land cleanly. `GET /console` and `GET /abby-edge/console` return `HTTP 404` so automated scanners sweeping standard admin URLs miss the surface. The Web App Manifest (`GET /ARC01/manifest.json` and `/abby-edge/ARC01/manifest.json`, case-insensitive) uses `display: "standalone"`, dark theme `#0B0E14`, and `start_url` `/ARC01` (or `/abby-edge/ARC01` when served under `/abby-edge`). Session minting stays at `POST /v1/console/session` and `POST /abby-edge/v1/console/session`; logout stays at `POST /v1/console/logout` and `POST /abby-edge/v1/console/logout`. One-tap pairing uses `https://claw.codebabe.dev/ARC01#pair=...`; the page reads the token in memory and immediately scrubs the hash with `history.replaceState(null, '', window.location.pathname)`. `scripts/pair_mobile_console.sh` prints that `/ARC01` URL and renders a terminal QR via `qrencode -t ANSIUTF8` when installed, without placing the token on argv or in shell history. Auth is dual-mode: `Authorization: Bearer` remains primary for ThinkPad CLIs and Android; a stateless HMAC-SHA256 `abby_session` cookie (`HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000`, `Secure` omitted only for direct loopback HTTP tests, and kept `Secure` behind Caddy when `X-Forwarded-Proto` is `https`) unlocks `GET /health`, `GET /v1/events`, and cookie-authenticated mutating POSTs only when `X-Abby-Csrf: 1` and a verified `Origin` (`https://claw.codebabe.dev` or loopback in tests) are present. Session minting uses constant-time `timingSafeEqualStr` and per-IP rate limiting (5 failed attempts per 60s returns `HTTP 429`). `POST /v1/shape` wraps work-task text into the canonical `TL;DR / FACTS / DIRECTIVES / CONSTRAINTS` form via server-side `invokeGeminiCall` (6s timeout, temperature `0.1`, deterministic local fallback) and performs zero SurrealDB writes. The console hard-bypasses the shaper for `/v1/images/grok` and defaults the shaper OFF in `CHAT` mode. UI copy uses British English. `D-051` remains in force: zero HTML `<table>` elements, zero CSS grid matrix tables, and zero ASCII art.
- **Why:** Gives SK a phone-first supervision and routing surface with laptop-level `/query`, `/fanout`, CR workflow, Grok image, Drive upload, health, and SSE parity, without embedding `ABBY_EDGE_TOKEN` or provider keys in HTML, client JS, or Git, and without advertising a conventional `/console` admin path.

### D-061 — Live Jira Panel (`GW`) and Gem Ticket-Audit Bridge on `abby-edge` + `/ARC01`
- **Date:** `2026-12-27`
- **Who:** `SK + Grok (specked with Gem)`
- **Code / Artifact Touched:** `.okf/decision-log.md`, `okf/requirements/abby-jira-gw-panel-and-gem-bridge.yaml`, `abby-edge/jira_bridge.js`, `abby-edge/server.js`, `abby-edge/console_ui.js`, `abby-edge/test_jira_bridge.js`, `python/abbey_client.py`
- **Decision:** Add a server-side Jira Cloud REST API v3 adapter and a live `GW` panel on `/ARC01` so SK, Grok, and Gem can work the same tickets without putting Atlassian credentials on the phone or ThinkPad. The build brief labelled this work `D-063` / `GW-7`; `D-061` is the immediate next unused sequential ADR after `D-060` `/ARC01`. Jira config is read only in `buildConfig()` from `/etc/abby-reef/.env`: `JIRA_BASE_URL` must be `https://<subdomain>.atlassian.net` with the trailing slash stripped (cleartext `http://` and non-Atlassian hosts are rejected to prevent SSRF), plus `JIRA_EMAIL`, `JIRA_API_TOKEN`, `JIRA_ALLOWED_PROJECTS` (default `GW`), and `ABBY_JIRA_TIMEOUT_MS` (default `15000`). `cfg.jiraApiToken` is appended to `driveSink.getRuntimeSecrets()` so the `D-058` scanner blocks Drive uploads that contain the raw token. `/v1/jira/*` uses the `D-060` dual-mode `authorised(req)` gate. Issue keys must match `/^[A-Z][A-Z0-9_]{1,15}-[0-9]{1,7}$/` and the project prefix must be in `cfg.jiraAllowedProjects` (`HTTP 403 jira_project_forbidden` otherwise). Listing uses `POST /rest/api/3/search/jql` with a bounded `project = "GW"` query, explicit fields, and `maxResults` clamped to `[1, 50]`; `/rest/api/3/search` is never called. Descriptions and comments are ADF v1 only. Transition comments are posted first, then the transition, because screenless workflows drop inline `update.comment`. `POST /v1/jira/issues/{issueKey}/gem-review` fetches the live ticket, asks Leg 2 Gemini for a strict JSON verdict, and posts the ADF audit only when `postToJira` is true. Optional `jiraIssueKey` on `POST /v1/workflows/cr` writes a concise ADF gate receipt after `D-028` commits. `/ARC01` gains a `JIRA (GW)` pill with stacked flex cards, live transitions, Gem preview-then-post, CR Gate preload, and SSE refresh. ThinkPad CLIs gain `Gem --jira GW-6` and `Abbey --jira-list`. `D-051` remains in force: zero HTML tables, zero CSS grid matrix layouts, zero Markdown tables, and zero ASCII art.
- **Why:** Lets SK supervise `GW` tickets from the phone, run Gem audits against live Jira state, and keep Grok CR receipts on the same ticket, while Jira tokens stay on `claw-vm` and never enter `/ARC01` client JS, browser storage, URLs, error payloads, or logs.

### D-064 — `/fanout` & `/ARC01` Chat Perimeter Hardening, Browser URL Guard, Reef Hygiene & Qwen Circuit Sync
- **Date:** `2026-12-27`
- **Who:** `SK + Gem (implemented & deployed on claw-vm by Grok)`
- **Code / Artifact Touched:** `.okf/decision-log.md`, `okf/requirements/abby-fanout-chat-perimeter-and-hygiene.yaml`, `abby-edge/chat_perimeter.js`, `abby-edge/server.js`, `abby-edge/console_ui.js`, `abby-edge/test_fanout_perimeter.js`
- **Decision:** Fix the 6 defects exposed in live `/fanout` trace `b7b537fd-ec43-41ff-8800-487e78a46168`: (1) inject SK's pinned trauma-informed Reef system contract (`abby-edge/chat_perimeter.js` + `/etc/abby-reef/chat-system-prompt.txt`) into `gemini` (`systemInstruction`), `grok` (`role: "system"`), `qwen` (`role: "system"`), and `Abby /query` `gemini-fallback` whenever `rawBypass !== true`; (2) delete the `https://example.com` fallback in `runSingleLeg('browser')`, fast-returning `status: "skipped"` (`<= 5ms`) when no valid HTTPS target URL is supplied and defaulting `/ARC01` `CHAT` fan-out to text legs (`qwen`, `gemini`, `grok`); (3) exclude failed-branch error tags from `8811` `cacheDoc.replyPreview`, normalize Reef domain typos (`indulin` -> `insulin`, etc.) in query-scoped `extractSubjectFacts`, skip `8811` / `subject_fact` writes when zero legs succeed, and expose `POST /v1/reef/quarantine` to quarantine poisoned `8811` `cache` / `subject_fact` rows while keeping `8812` `history` immutable (`D-028`); (4) fast-trip `qwenCircuit` on DNS/socket-refused failures (`EAI_AGAIN`, `ENOTFOUND`, `ECONNREFUSED`, `EHOSTUNREACH`, `ENETUNREACH`) and broadcast `qwen.circuit.updated` via SSE + `/fanout` / `/query` JSON; and (5) pass explicit `{ mode, rawBypass, maxTokens }` from `/ARC01` with `8192` selected by default and `ABBY_DEFAULT_MAX_TOKENS=8192` in `/etc/abby-reef/.env`. The sequential ADR ID is `D-064` as specified by the build brief; `D-062` and `D-063` remain unused in this log after `D-061`. Bearer `/query` stays OpenClaw-only per `D-059`; `/ARC01` cookie sessions and explicit `allowGeminiFallback` use Gemini fallback with the Reef contract. `buildConfig({})` keeps the `4096` cloud-token fallback when `ABBY_DEFAULT_MAX_TOKENS` is unset so legacy unit tests stay passing, while live `.env` supplies `8192`. The unclipped tail adds `BUG-07` browser `safety_blocked` classification (`browser_safety_confirmation_required`), extra typo normalisations (`mibile`/`realidtic`/`thd`), quarantine SSE `reef.turn.quarantined` with `{ ok, historyPreserved, historyId, correlationId, quarantinedCount }`, `/ARC01` `Text 3` defaults, `All 4 (+ Browser)`, healthy-leg guard, `2048`/`4096`/`8192` token pills, shaper typo cleanup, and hiding the bottom Send row while preview is open.
- **Why:** Stops stateless edge fan-out legs and OpenClaw fallback from dropping SK's trauma-informed perimeter, eliminates `25s` headless-browser stalls on URL-free chat turns, prevents typos and failed-leg strings from polluting SurrealDB Reef recall, and keeps `/ARC01` circuit and token controls accurate.

### D-065 — `/ARC01` Sliding 30-Day Sessions and Native WebAuthn Pixel Fingerprint / Passkey Sign-In
- **Date:** `2026-12-27`
- **Who:** `SK + Grok`
- **Code / Artifact Touched:** `.okf/decision-log.md`, `abby-edge/passkey_auth.js`, `abby-edge/server.js`, `abby-edge/console_ui.js`, `abby-edge/test_d065_passkey_session.js`, `abby-edge/package.json`, `infra/claw-vm/env/abby-reef.env.example`, `infra/claw-vm/systemd/abby-edge.service.d/abby-reef.conf`
- **Decision:** Keep `D-060` `#pair=<ABBY_EDGE_TOKEN>` QR/token pairing and Bearer API auth as bootstrap and recovery, and add native WebAuthn passkey sign-in plus sliding sessions on `/ARC01`. `abby_session` stays a stateless HMAC-SHA256 cookie with `Max-Age=2592000`, `Path=/`, `HttpOnly`, and `SameSite=Lax`, plus `Secure` when the request is HTTPS or `X-Forwarded-Proto: https`. Authenticated cookie use reissues a fresh 30-day cookie on `/ARC01`, `GET /v1/auth/passkey/status`, and `/fanout`, and whenever remaining validity drops under 29 days, so active phone use does not expire. WebAuthn is implemented in `abby-edge/passkey_auth.js` with zero npm dependencies: a bounded CBOR decoder extracts `attestationObject.authData` (`rpIdHash`, `UP` flag, `signCount`, `credentialId`, COSE key), COSE ES256 (`-7`, P-256) and RS256 (`-257`) convert to SPKI PEM through Node `crypto.createPublicKey`, challenges are CSPRNG 32-byte base64url values with single-use consume, 5-minute TTL, and a bounded map, `clientDataJSON` must match type, challenge, and origin (`ABBY_WEBAUTHN_ORIGIN`, default `https://claw.codebabe.dev`, with localhost/test request origin), and `rpIdHash` must equal `SHA256(rpId)` (`ABBY_WEBAUTHN_RP_ID`, default `claw.codebabe.dev`, with localhost/`127.0.0.1` fallback). Assertion signatures verify over `authenticatorData || SHA256(clientDataJSON)` via `crypto.verify('sha256', ...)`. Android / Google Password Manager synced passkeys may return `signCount === 0`; rollback is rejected only when the stored counter is greater than 0 and the new counter is less than or equal to the stored value. Credentials persist at `ABBY_PASSKEYS_FILE` (default `/etc/abby-reef/passkeys.json`) with atomic `tmp` + `rename` and mode `0o600`. Public endpoints: `GET /v1/auth/passkey/status`, `POST /v1/auth/passkey/login/options`, `POST /v1/auth/passkey/login/verify`. Authenticated endpoints: `POST /v1/auth/passkey/register/options`, `POST /v1/auth/passkey/register/verify`, `DELETE /v1/auth/passkey/:id`. `/ARC01` shows **Sign in with Fingerprint / Passkey** above the edge-token field when passkeys exist and `PublicKeyCredential` is available, and a signed-in **Passkey** panel can register this device, list labels, and remove a credential. `D-051` remains in force: zero HTML tables, zero CSS grid, zero Markdown pipe tables, and flexbox mobile-first layout.
- **Why:** Lets SK unlock `/ARC01` on a Pixel 8 Pro with the device fingerprint or a synced passkey after the first token pairing, keeps the session alive across daily use, and preserves the existing Bearer / `#pair=` recovery path without adding npm packages to `abby-edge`.
