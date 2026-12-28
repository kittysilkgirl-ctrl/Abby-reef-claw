# Hemmingway-1.5 Writer

Hemmingway-1.5 runs on `colab-qwen-g4`, the same Colab G4 card as `qwen4-35b-a3b`. The two models never occupy the 96 GB GPU together.

`comfy-render-1` is ComfyUI only. Writer requests, mode switches, and Hemmingway health checks do not wake or call that box.

## Routing

`abby-edge` sends `/v1/writer/*` and `/abby-edge/api/writer/*` through `qwenLifecycle`.

1. Resolve the live `100.x.x.x` Tailscale address of `colab-qwen-g4`.
2. Wake the host if it is stopped.
3. Switch the mode daemon to `hemmingway` under a single-flight lock.
4. Forward the OpenAI-compatible chat request to port `8001`.

A Qwen chat turn that arrives while the card is in `hemmingway` mode returns immediately to Gemini, then Grok, and switches back to `qwen` in the background.

A Writer turn that finds Hemmingway switching or unavailable, or that asks for `gemma-4-31b` while `GEMMA_VLLM_URL` is empty, falls back to the configured Gemini route. Writer fallback does not use xAI or Grok. If neither `GEMMA_VLLM_URL` nor `GEMINI_API_KEY` is configured, the edge returns HTTP 503 with `writer_fallback_not_configured`.

`GET /abby-edge/api/qwen/status` and `GET /v1/writer/status` report `activeMode` as `qwen`, `hemmingway`, `switching`, or `stopped`.

## Weights on wake

Colab clears local disk when the runtime stops. `ops/qwen-colab-bootstrap.sh` pulls weights again on wake.

- If `HEMMINGWAY_GCS_URI` is set and `gcloud` or `gsutil` is authenticated, pull from that private EU bucket.
- Otherwise pull `HemmingwayAI/Hemmingway-1.5` from Hugging Face. Set `HF_HUB_ENABLE_HF_TRANSFER=1` when `hf_transfer` is installed.
- `QWEN_GCS_URI` uses the same GCS-then-Hugging-Face path for Qwen.
- `HEMMINGWAY_PREPULL_ON_WAKE=true` (default) pre-pulls Hemmingway on wake. Set `false` to pull on the first switch to `hemmingway`.

## Mode daemon

`ops/qwen-mode-daemon.py` listens on `QWEN_MODE_DAEMON_PORT` (default `8792`).

- `GET /health`
- `GET /mode`
- `POST /mode` with `{ "mode": "qwen" }` or `{ "mode": "hemmingway" }`

Optional bearer token: `QWEN_MODE_DAEMON_TOKEN` or `GPU_MODE_DAEMON_TOKEN`.

A switch always stops the running vLLM process with `SIGTERM`, waits for exit and VRAM release, uses `SIGKILL` if needed, confirms no other vLLM process holds the GPU, starts the target model, and waits for `/health` HTTP 200.

`QWEN_INITIAL_MODE` defaults to `qwen`.

## Backend flip

`QWEN_BACKEND=colab` is the current host. `QWEN_BACKEND=gcp_spot` keeps the same routing, health checks, and mutual-exclusion switches for a later persistent GCP Spot VM with Hyperdisk and an EU golden snapshot, once the second RTX PRO 6000 quota (`#79203334`) is approved.

## Environment

```
QWEN_BACKEND=colab
QWEN_INITIAL_MODE=qwen
QWEN_MODE_DAEMON_PORT=8792
QWEN_MODE_DAEMON_TOKEN=
QWEN_GCS_URI=
HEMMINGWAY_VLLM_URL=http://colab-qwen-g4:8001/v1/chat/completions
HEMMINGWAY_HEALTH_URL=http://colab-qwen-g4:8001/health
HEMMINGWAY_VLLM_PORT=8001
HEMMINGWAY_GCS_URI=
HEMMINGWAY_PREPULL_ON_WAKE=true
HEMMINGWAY_VLLM_API_KEY=
```

## Licence

Hemmingway-1.5 is CC BY-NC 4.0 and is for personal non-commercial drafts. Use `modelTarget` `gemma-4-31b` when that commercial-safe seam is configured.
