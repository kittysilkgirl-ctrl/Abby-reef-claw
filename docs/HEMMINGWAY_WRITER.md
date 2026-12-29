# Hemmingway-1.5 Writer

Hemmingway-1.5 runs on `colab-qwen-g4`, the same Colab G4 card as `qwen4-35b-a3b`.

`QWEN_G4_LAYOUT=coresident` is the default. Both vLLM servers stay up together: Qwen on port `8000` and Hemmingway on port `8001`, each with on-the-fly FP8 quantisation, `--max-model-len 32768`, prefix caching, and a GPU memory share of `0.46`.

`QWEN_G4_LAYOUT=exclusive` keeps the D-083 mutual-exclusion path. In that layout the two models never occupy the 96 GB GPU together.

`comfy-render-1` is ComfyUI only. Writer requests, mode switches, and Hemmingway health checks do not wake or call that box.

## Routing

`abby-edge` sends `/v1/writer/*` and `/abby-edge/api/writer/*` through `qwenLifecycle`.

In co-resident layout:

1. Resolve the live `100.x.x.x` Tailscale address of `colab-qwen-g4`.
2. Wake the host if it is stopped and the caller allows a wake.
3. Forward the OpenAI-compatible chat request to port `8001`.
4. Leave Qwen on port `8000`. There is no mode switch and no Qwen pause.

If only one model is healthy, that model still serves and the other path falls back.

In exclusive layout:

1. Resolve the live Tailscale address.
2. Wake the host if it is stopped.
3. Switch the mode daemon to `hemmingway` under a single-flight lock.
4. Forward the chat request to port `8001`.

A Qwen chat turn that arrives while exclusive layout is in `hemmingway` mode returns immediately to Gemini, then Grok, and switches back to `qwen` in the background.

A Writer turn that finds Hemmingway unavailable, or that asks for `gemma-4-31b` while `GEMMA_VLLM_URL` is empty, falls back to the configured Gemini route. Writer fallback does not use xAI or Grok. If neither `GEMMA_VLLM_URL` nor `GEMINI_API_KEY` is configured, the edge returns HTTP 503 with `writer_fallback_not_configured`.

`GET /abby-edge/api/qwen/status` reports `layout`, `qwenHealthy`, `hemmingwayHealthy`, and `activeMode`. In co-resident layout `activeMode` is `coresident` while the runtime is up. In exclusive layout `activeMode` is `qwen`, `hemmingway`, `switching`, or `stopped`.

## Always on and auto re-wake

Co-resident layout does not arm the 30-minute idle reaper. The runtime stays up until Stop Qwen or `POST /abby-edge/api/qwen/sleep`.

A deliberate stop clears the persisted should-be-up flag under `/var/lib/abby-edge`. A wake sets that flag. If Colab recycles or loses the runtime and the stop was not deliberate, `abby-edge` re-provisions it. `QWEN_AUTO_REWAKE` defaults to true. The watchdog probes health and `colab sessions` about every 60 seconds and uses backoff of 1, 2, 5, 10, then 15 minutes. Status records `lastLossReason` as `recycled`, `lost`, `capacity_unavailable`, or `deliberate_stop`, plus `lastRewakeAt`.

`POST /abby-edge/api/qwen/wake` returns HTTP 202 with state `WAKING` and continues provision in the background. `QWEN_WAKE_TIMEOUT_MS` defaults to `900000` so `colab new` can keep retrying a Colab HTTP 503 on `/tun/m/assign`. A capacity or ToS failure is `capacity_unavailable`, distinct from Colab sign-in errors. The Network card then says `Colab has no G4 free right now. Retrying automatically.` While the should-be-up flag is set, the co-resident watchdog retries capacity failures with the same backoff.

`QWEN_COLAB_GPU_FALLBACKS` defaults to empty, so wake stays G4-only. If it is set, for example `A100,L4`, those GPUs are tried after a G4 capacity failure. Co-resident layout needs an 80-96 GB card. A smaller fallback GPU switches that runtime to exclusive layout and logs the change.

Exclusive layout keeps the D-082 idle timer.

## Weights on wake

Colab clears local disk when the runtime stops. `ops/qwen-colab-bootstrap.sh` pulls weights again on wake.

- If `HEMMINGWAY_GCS_URI` is set and `gcloud` or `gsutil` is authenticated, pull from that private EU bucket.
- Otherwise pull `HemmingwayAI/Hemmingway-1.5` from Hugging Face. Set `HF_HUB_ENABLE_HF_TRANSFER=1` when `hf_transfer` is installed.
- `QWEN_GCS_URI` uses the same GCS-then-Hugging-Face path for Qwen.
- Co-resident layout always pulls both models on wake.
- Exclusive layout honours `HEMMINGWAY_PREPULL_ON_WAKE=true` (default) or `false` to pull on the first switch to `hemmingway`.

## Co-resident servers

The bootstrap starts Qwen first, waits for `/health` HTTP 200, then starts Hemmingway. Sequential start keeps vLLM memory profiling from colliding. A supervisor restarts either server if it dies.

Hemmingway keeps `--reasoning-parser qwen3` and the API key flags.

The bootstrap installs vLLM with `pip install --upgrade vllm` and does not pin a version. Live wakes should confirm that the installed vLLM accepts `--quantization fp8` for both architectures.

## Mode daemon

Exclusive layout uses `ops/qwen-mode-daemon.py` on `QWEN_MODE_DAEMON_PORT` (default `8792`).

- `GET /health`
- `GET /mode`
- `POST /mode` with `{ "mode": "qwen" }` or `{ "mode": "hemmingway" }`

Optional bearer token: `QWEN_MODE_DAEMON_TOKEN` or `GPU_MODE_DAEMON_TOKEN`.

A switch always stops the running vLLM process with `SIGTERM`, waits for exit and VRAM release, uses `SIGKILL` if needed, confirms no other vLLM process holds the GPU, starts the target model, and waits for `/health` HTTP 200.

`QWEN_INITIAL_MODE` defaults to `qwen`.

Co-resident layout does not start the mode daemon.

## Backend flip

`QWEN_BACKEND=colab` is the current host. `QWEN_BACKEND=gcp_spot` keeps the same routing and health checks for a later persistent GCP Spot VM with Hyperdisk and an EU golden snapshot, once the second RTX PRO 6000 quota (`#79203334`) is approved.

## Environment

```
QWEN_BACKEND=colab
QWEN_G4_LAYOUT=coresident
QWEN_AUTO_REWAKE=true
QWEN_WAKE_TIMEOUT_MS=900000
QWEN_COLAB_GPU_FALLBACKS=
QWEN_QUANTIZATION=fp8
HEMMINGWAY_QUANTIZATION=fp8
QWEN_MAX_MODEL_LEN=32768
HEMMINGWAY_MAX_MODEL_LEN=32768
QWEN_GPU_MEM_FRACTION=0.46
HEMMINGWAY_GPU_MEM_FRACTION=0.46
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
