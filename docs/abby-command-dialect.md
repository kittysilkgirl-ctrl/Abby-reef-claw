# Abby Reef — Global Command Dialect (D-059 / D-061)

Location: `~/projects/abbyreef/docs/abby-command-dialect.md`
Edit this file anytime to update local help output. Zero API keys live on the ThinkPad; all calls authenticate to `claw-vm` using `~/.config/abby-reef/edge.token`.

## 1. `Abbey` — Direct Chat With Abby Only (OpenClaw on `claw-vm`)
- `Abbey "<message>"` — Sends `<message>` strictly to Abby (`POST /abby-edge/query` -> OpenClaw `127.0.0.1:18789`) with zero raw-AI fallback.
- `Abbey help` | `Abbey --help` | `Abbey dialect` — Prints this local dialect file immediately without a network call.
- `Abbey --json "<message>"` — Returns raw JSON response + SurrealDB `D-028` commit receipt.
- `Abbey --jira-list` — Prints active `AR-*` tickets as bullet lines via `GET /abby-edge/v1/jira/issues`. `GW-n` keys remain accepted as aliases of `AR-n`.

## 2. `aiall` — Multi-Engine Fan-Out, 3-Stage CR Gate & Drive Asset Upload
- `aiall "<question>"` — Parallel fan-out across Qwen + Gemini + Grok (`POST /abby-edge/fanout`).
- `aiall --with-browser "<question>"` — Adds the 4th Cloud Run browser leg.
- `aiall --save-drive <rel-path> [--save-leg qwen|gemini|grok] "<question>"` — Saves stitched or single-leg reply into `Abby Reef — Assets/<rel-path>`.
- `aiall --cr "<cr-or-@file>" "<req-or-@file>" [--out FILE] [--save-drive <rel-path>] [--repair]` — Runs the 3-stage `Gemini Pre-Pass -> Qwen Coder -> Gemini Gate` pipeline.
- `aiall --save-asset <local-file-or-text> <rel-path>` — Uploads a local file or text directly into jailed `Abby Reef — Assets/<rel-path>`.

## 3. `Qwen` — Self-Hosted Colab G4 Qwen Only
- `Qwen "<prompt>"` — Calls `legs=["qwen"]` with unconstrained vLLM token context.
- Optional flags: `--qwen-max-tokens <int>`, `--save-drive <rel-path>`, `--json`.

## 4. `Gem` — Gemini Only
- `Gem "<prompt>"` — Calls `legs=["gemini"]` (`defaultMaxTokens=4096`).
- Optional flags: `--max-tokens <int>`, `--save-drive <rel-path>`, `--json`.
- `Gem --jira AR-6 [--post] [--note "..."]` — Runs a live Gem ticket audit through `POST /abby-edge/v1/jira/issues/AR-6/gem-review`. `GW-6` is accepted as an alias of `AR-6`. Preview is the default; `--post` writes the ADF verdict onto the ticket.

## 5. `GK` — Grok Chat Only
- `GK "<prompt>"` — Calls `legs=["grok"]` (`defaultMaxTokens=4096`).
- Optional flags: `--max-tokens <int>`, `--save-drive <rel-path>`, `--json`.

## 6. `GKimage` — Deprecated Grok Image Renderer
- `GKimage "<image prompt>"` — Calls `POST /abby-edge/v1/images/grok` on `claw-vm`. That route now returns `HTTP 410 Gone` and points at `/abby-edge/api/render/*`.
- Use `/ARC01` Studio / Render, or `POST /abby-edge/api/render/command`, for Wan 2.2 stills and clips on `comfy-render-1`.
- Optional flags: `--aspect <1:1|16:9|9:16|4:3|3:4>`, `--model <slug>`, `--json`.
