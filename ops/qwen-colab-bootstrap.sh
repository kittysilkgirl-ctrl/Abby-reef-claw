#!/usr/bin/env bash
# D-082 / D-083 / D-092: bootstrap a Colab G4 runtime as Tailscale host colab-qwen-g4.
# QWEN_G4_LAYOUT=exclusive keeps D-083 mutual exclusion.
# QWEN_G4_LAYOUT=coresident (default) runs Qwen :8000 and Hemmingway :8001 together.
# Never echo, log, or print TAILSCALE_AUTHKEY_QWEN or any other secret.
set -euo pipefail

QWEN_MODEL_NAME="${QWEN_MODEL_NAME:-qwen4-35b-a3b}"
QWEN_HF_MODEL="${QWEN_HF_MODEL:-$QWEN_MODEL_NAME}"
QWEN_VLLM_PORT="${QWEN_VLLM_PORT:-8000}"
QWEN_TAILSCALE_HOSTNAME="${QWEN_TAILSCALE_HOSTNAME:-colab-qwen-g4}"
QWEN_HEALTH_PATH="${QWEN_HEALTH_PATH:-/health}"
QWEN_HEALTH_TIMEOUT_SEC="${QWEN_HEALTH_TIMEOUT_SEC:-600}"
QWEN_VLLM_EXTRA_ARGS="${QWEN_VLLM_EXTRA_ARGS:---enable-prefix-caching}"
QWEN_INITIAL_MODE="${QWEN_INITIAL_MODE:-qwen}"
QWEN_MODE_DAEMON_PORT="${QWEN_MODE_DAEMON_PORT:-8792}"
QWEN_G4_LAYOUT="$(printf '%s' "${QWEN_G4_LAYOUT:-coresident}" | tr '[:upper:]' '[:lower:]')"
if [[ "$QWEN_G4_LAYOUT" != "exclusive" ]]; then
  QWEN_G4_LAYOUT="coresident"
fi
QWEN_QUANTIZATION="${QWEN_QUANTIZATION:-fp8}"
HEMMINGWAY_QUANTIZATION="${HEMMINGWAY_QUANTIZATION:-fp8}"
QWEN_MAX_MODEL_LEN="${QWEN_MAX_MODEL_LEN:-32768}"
HEMMINGWAY_MAX_MODEL_LEN="${HEMMINGWAY_MAX_MODEL_LEN:-32768}"
QWEN_GPU_MEM_FRACTION="${QWEN_GPU_MEM_FRACTION:-0.46}"
HEMMINGWAY_GPU_MEM_FRACTION="${HEMMINGWAY_GPU_MEM_FRACTION:-0.46}"
HEMMINGWAY_HF_MODEL="${HEMMINGWAY_HF_MODEL:-HemmingwayAI/Hemmingway-1.5}"
HEMMINGWAY_VLLM_PORT="${HEMMINGWAY_VLLM_PORT:-8001}"
HEMMINGWAY_PREPULL_ON_WAKE="${HEMMINGWAY_PREPULL_ON_WAKE:-true}"
HEMMINGWAY_MODEL_DIR="${HEMMINGWAY_MODEL_DIR:-/content/models/hemmingway-1.5}"
QWEN_MODEL_DIR="${QWEN_MODEL_DIR:-/content/models/qwen4-35b-a3b}"
TAILSCALED_SOCK="${TAILSCALED_SOCK:-/tmp/tailscaled-qwen.sock}"
TAILSCALED_STATE_DIR="${TAILSCALED_STATE_DIR:-/tmp/tailscale-qwen-state}"
VLLM_LOG="${QWEN_VLLM_LOG:-/tmp/qwen-vllm.log}"
HEMMINGWAY_VLLM_LOG="${HEMMINGWAY_VLLM_LOG:-/tmp/hemmingway-vllm.log}"
TAILSCALED_LOG="${QWEN_TAILSCALED_LOG:-/tmp/qwen-tailscaled.log}"
MODE_DAEMON_LOG="${QWEN_MODE_DAEMON_LOG:-/tmp/qwen-mode-daemon.log}"
SUPERVISOR_LOG="${QWEN_VLLM_SUPERVISOR_LOG:-/tmp/qwen-vllm-supervisor.log}"
QWEN_VLLM_PID_FILE="${QWEN_VLLM_PID_FILE:-/tmp/qwen-vllm.pid}"
HEMMINGWAY_VLLM_PID_FILE="${HEMMINGWAY_VLLM_PID_FILE:-/tmp/hemmingway-vllm.pid}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MODE_DAEMON_PY="${QWEN_MODE_DAEMON_PY:-}"

log() {
  printf '%s\n' "$*" >&2
}

require_authkey() {
  if [[ -z "${TAILSCALE_AUTHKEY_QWEN:-}" ]]; then
    log "TAILSCALE_AUTHKEY_QWEN is required"
    exit 1
  fi
}

install_tailscale_if_needed() {
  if command -v tailscale >/dev/null 2>&1 && command -v tailscaled >/dev/null 2>&1; then
    return 0
  fi
  if [[ "${QWEN_BOOTSTRAP_SKIP_INSTALL:-}" == "1" ]]; then
    log "tailscale is missing and QWEN_BOOTSTRAP_SKIP_INSTALL=1"
    exit 1
  fi
  curl -fsSL https://tailscale.com/install.sh | sh
}

start_tailscale_userspace() {
  mkdir -p "$TAILSCALED_STATE_DIR"
  if [[ -S "$TAILSCALED_SOCK" ]]; then
    tailscale --socket="$TAILSCALED_SOCK" status >/dev/null 2>&1 || true
  fi
  if ! tailscale --socket="$TAILSCALED_SOCK" status >/dev/null 2>&1; then
    nohup tailscaled \
      --tun=userspace-networking \
      --statedir="$TAILSCALED_STATE_DIR" \
      --socket="$TAILSCALED_SOCK" \
      --socks5-server=localhost:1055 \
      >"$TAILSCALED_LOG" 2>&1 &
    local waited=0
    while ! tailscale --socket="$TAILSCALED_SOCK" status >/dev/null 2>&1; do
      waited=$((waited + 1))
      if [[ "$waited" -gt 30 ]]; then
        log "tailscaled userspace did not become ready"
        exit 1
      fi
      sleep 1
    done
  fi
  tailscale --socket="$TAILSCALED_SOCK" up \
    --hostname="$QWEN_TAILSCALE_HOSTNAME" \
    --authkey="$TAILSCALE_AUTHKEY_QWEN" \
    --accept-dns=false \
    --reset >/dev/null
}

install_vllm_if_needed() {
  if command -v vllm >/dev/null 2>&1; then
    return 0
  fi
  if [[ "${QWEN_BOOTSTRAP_SKIP_INSTALL:-}" == "1" ]]; then
    log "vllm is missing and QWEN_BOOTSTRAP_SKIP_INSTALL=1"
    exit 1
  fi
  python3 -m pip install -q --upgrade vllm
}

gcs_tools_ready() {
  if command -v gcloud >/dev/null 2>&1; then
    if gcloud auth list --filter=status:ACTIVE --format='value(account)' 2>/dev/null | grep -q .; then
      return 0
    fi
  fi
  if command -v gsutil >/dev/null 2>&1; then
    if gsutil ls >/dev/null 2>&1; then
      return 0
    fi
  fi
  return 1
}

pull_weights_from_gcs() {
  local uri="$1"
  local dest="$2"
  mkdir -p "$dest"
  if command -v gcloud >/dev/null 2>&1; then
    if gcloud storage cp -r "${uri%/}/*" "$dest"; then
      return 0
    fi
  fi
  if command -v gsutil >/dev/null 2>&1; then
    if gsutil -m cp -r "${uri%/}/*" "$dest"; then
      return 0
    fi
  fi
  return 1
}

hf_transfer_available() {
  python3 -c 'import hf_transfer' >/dev/null 2>&1
}

pull_weights_from_hf() {
  local model_id="$1"
  local dest="$2"
  mkdir -p "$dest"
  if hf_transfer_available; then
    export HF_HUB_ENABLE_HF_TRANSFER=1
  fi
  if command -v huggingface-cli >/dev/null 2>&1; then
    huggingface-cli download "$model_id" --local-dir "$dest"
    return 0
  fi
  if command -v hf >/dev/null 2>&1; then
    hf download "$model_id" --local-dir "$dest"
    return 0
  fi
  python3 - "$model_id" "$dest" <<'PY'
import sys
from huggingface_hub import snapshot_download
snapshot_download(repo_id=sys.argv[1], local_dir=sys.argv[2])
PY
}

pull_model_weights() {
  local kind="$1"
  local model_id="$2"
  local dest="$3"
  local gcs_uri="$4"
  if [[ -d "$dest" ]] && [[ -n "$(ls -A "$dest" 2>/dev/null || true)" ]]; then
    log "${kind} weights already present"
    return 0
  fi
  if [[ -n "$gcs_uri" ]] && gcs_tools_ready; then
    log "pulling ${kind} weights from private GCS"
    if pull_weights_from_gcs "$gcs_uri" "$dest"; then
      return 0
    fi
    log "GCS pull failed for ${kind}; falling back to Hugging Face"
  fi
  log "pulling ${kind} weights from Hugging Face ${model_id}"
  pull_weights_from_hf "$model_id" "$dest"
}

prepull_weights_if_needed() {
  if [[ -n "${QWEN_GCS_URI:-}" ]] || [[ "$QWEN_G4_LAYOUT" == "coresident" ]]; then
    pull_model_weights "qwen" "$QWEN_HF_MODEL" "$QWEN_MODEL_DIR" "${QWEN_GCS_URI:-}" || log "Qwen pre-pull did not finish; vLLM may fetch on start"
  fi
  local prepull
  prepull="$(printf '%s' "$HEMMINGWAY_PREPULL_ON_WAKE" | tr '[:upper:]' '[:lower:]')"
  if [[ "$QWEN_G4_LAYOUT" != "coresident" ]]; then
    if [[ "$prepull" == "0" || "$prepull" == "false" || "$prepull" == "no" || "$prepull" == "off" ]]; then
      log "HEMMINGWAY_PREPULL_ON_WAKE is false; Hemmingway weights pull on first switch"
      return 0
    fi
  fi
  pull_model_weights "hemmingway" "$HEMMINGWAY_HF_MODEL" "$HEMMINGWAY_MODEL_DIR" "${HEMMINGWAY_GCS_URI:-}" || log "Hemmingway pre-pull did not finish; mode switch may fetch on demand"
}

resolve_mode_daemon() {
  if [[ -n "$MODE_DAEMON_PY" && -f "$MODE_DAEMON_PY" ]]; then
    return 0
  fi
  if [[ -f "${SCRIPT_DIR}/qwen-mode-daemon.py" ]]; then
    MODE_DAEMON_PY="${SCRIPT_DIR}/qwen-mode-daemon.py"
    return 0
  fi
  if [[ -f /content/qwen-mode-daemon.py ]]; then
    MODE_DAEMON_PY="/content/qwen-mode-daemon.py"
    return 0
  fi
  log "qwen-mode-daemon.py is missing"
  exit 1
}

mode_daemon_healthy() {
  local code
  code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 3 "http://127.0.0.1:${QWEN_MODE_DAEMON_PORT}/health" || true)"
  [[ "$code" == "200" ]]
}

start_mode_daemon() {
  resolve_mode_daemon
  if mode_daemon_healthy; then
    log "mode daemon already healthy on port ${QWEN_MODE_DAEMON_PORT}"
    return 0
  fi
  export QWEN_MODEL_NAME QWEN_HF_MODEL QWEN_VLLM_PORT QWEN_TAILSCALE_HOSTNAME
  export QWEN_HEALTH_TIMEOUT_SEC QWEN_VLLM_EXTRA_ARGS QWEN_INITIAL_MODE
  export QWEN_MODE_DAEMON_PORT HEMMINGWAY_HF_MODEL HEMMINGWAY_VLLM_PORT
  export HEMMINGWAY_MODEL_DIR QWEN_MODEL_DIR
  export HEMMINGWAY_GCS_URI="${HEMMINGWAY_GCS_URI:-}"
  export QWEN_GCS_URI="${QWEN_GCS_URI:-}"
  export HEMMINGWAY_PREPULL_ON_WAKE
  nohup python3 "$MODE_DAEMON_PY" >"$MODE_DAEMON_LOG" 2>&1 &
}

wait_for_mode_health() {
  local waited=0
  local code=""
  while [[ "$waited" -lt "$QWEN_HEALTH_TIMEOUT_SEC" ]]; do
    code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 3 "http://127.0.0.1:${QWEN_MODE_DAEMON_PORT}/health" || true)"
    if [[ "$code" == "200" ]]; then
      log "mode daemon /health returned HTTP 200"
      return 0
    fi
    waited=$((waited + 2))
    sleep 2
  done
  log "mode daemon /health did not return HTTP 200 before timeout"
  exit 1
}

vllm_already_healthy() {
  local port="$1"
  local code
  code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 3 "http://127.0.0.1:${port}${QWEN_HEALTH_PATH}" || true)"
  [[ "$code" == "200" ]]
}

wait_for_health() {
  local port="$1"
  local label="$2"
  local waited=0
  local code=""
  while [[ "$waited" -lt "$QWEN_HEALTH_TIMEOUT_SEC" ]]; do
    code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 3 "http://127.0.0.1:${port}${QWEN_HEALTH_PATH}" || true)"
    if [[ "$code" == "200" ]]; then
      log "${label} /health returned HTTP 200"
      return 0
    fi
    waited=$((waited + 2))
    sleep 2
  done
  log "${label} /health did not return HTTP 200 before timeout"
  exit 1
}

model_path_or_id() {
  local dest="$1"
  local model_id="$2"
  if [[ -d "$dest" ]] && [[ -n "$(ls -A "$dest" 2>/dev/null || true)" ]]; then
    printf '%s' "$dest"
    return 0
  fi
  printf '%s' "$model_id"
}

append_quant_and_len() {
  local -n _args="$1"
  local quant="$2"
  local max_len="$3"
  local mem="$4"
  _args+=(--dtype bfloat16)
  if [[ -n "$quant" && "$quant" != "none" && "$quant" != "off" ]]; then
    _args+=(--quantization "$quant")
  fi
  _args+=(--max-model-len "$max_len")
  _args+=(--gpu-memory-utilization "$mem")
  _args+=(--enable-prefix-caching)
}

start_qwen_vllm() {
  if vllm_already_healthy "$QWEN_VLLM_PORT"; then
    log "Qwen already healthy on port ${QWEN_VLLM_PORT}"
    return 0
  fi
  local model
  model="$(model_path_or_id "$QWEN_MODEL_DIR" "$QWEN_HF_MODEL")"
  local args=(
    vllm serve "$model"
    --host 0.0.0.0
    --port "$QWEN_VLLM_PORT"
    --served-model-name "$QWEN_MODEL_NAME"
  )
  append_quant_and_len args "$QWEN_QUANTIZATION" "$QWEN_MAX_MODEL_LEN" "$QWEN_GPU_MEM_FRACTION"
  if [[ -n "${QWEN_VLLM_EXTRA_ARGS:-}" ]]; then
    # Prefix caching is already set; keep any extra operator flags.
    local extra
    extra="$(printf '%s' "$QWEN_VLLM_EXTRA_ARGS" | sed 's/--enable-prefix-caching//g')"
    if [[ -n "${extra// /}" ]]; then
      # shellcheck disable=SC2206
      args+=($extra)
    fi
  fi
  nohup "${args[@]}" >"$VLLM_LOG" 2>&1 &
  printf '%s\n' "$!" >"$QWEN_VLLM_PID_FILE"
  log "started Qwen vLLM on port ${QWEN_VLLM_PORT}"
}

start_hemmingway_vllm() {
  if vllm_already_healthy "$HEMMINGWAY_VLLM_PORT"; then
    log "Hemmingway already healthy on port ${HEMMINGWAY_VLLM_PORT}"
    return 0
  fi
  local model
  model="$(model_path_or_id "$HEMMINGWAY_MODEL_DIR" "$HEMMINGWAY_HF_MODEL")"
  local args=(
    vllm serve "$model"
    --host 0.0.0.0
    --port "$HEMMINGWAY_VLLM_PORT"
    --served-model-name "${HEMMINGWAY_SERVED_MODEL:-hemmingway-1.5}"
  )
  append_quant_and_len args "$HEMMINGWAY_QUANTIZATION" "$HEMMINGWAY_MAX_MODEL_LEN" "$HEMMINGWAY_GPU_MEM_FRACTION"
  args+=(--reasoning-parser qwen3)
  if [[ -n "${HEMMINGWAY_VLLM_API_KEY:-}" ]]; then
    args+=(--api-key "$HEMMINGWAY_VLLM_API_KEY")
  fi
  nohup "${args[@]}" >"$HEMMINGWAY_VLLM_LOG" 2>&1 &
  printf '%s\n' "$!" >"$HEMMINGWAY_VLLM_PID_FILE"
  log "started Hemmingway vLLM on port ${HEMMINGWAY_VLLM_PORT}"
}

pid_alive() {
  local pid="$1"
  [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null
}

supervise_coresident_vllm() {
  log "coresident vLLM supervisor started"
  while true; do
    local qpid=""
    local hpid=""
    if [[ -f "$QWEN_VLLM_PID_FILE" ]]; then
      qpid="$(cat "$QWEN_VLLM_PID_FILE" 2>/dev/null || true)"
    fi
    if [[ -f "$HEMMINGWAY_VLLM_PID_FILE" ]]; then
      hpid="$(cat "$HEMMINGWAY_VLLM_PID_FILE" 2>/dev/null || true)"
    fi
    if ! vllm_already_healthy "$QWEN_VLLM_PORT"; then
      if ! pid_alive "$qpid"; then
        log "Qwen vLLM is down; restarting"
        start_qwen_vllm || log "Qwen vLLM restart failed"
      fi
    fi
    if ! vllm_already_healthy "$HEMMINGWAY_VLLM_PORT"; then
      if ! pid_alive "$hpid"; then
        log "Hemmingway vLLM is down; restarting"
        start_hemmingway_vllm || log "Hemmingway vLLM restart failed"
      fi
    fi
    sleep 8
  done
}

export_coresident_env() {
  export QWEN_MODEL_NAME QWEN_HF_MODEL QWEN_VLLM_PORT QWEN_HEALTH_PATH
  export QWEN_QUANTIZATION HEMMINGWAY_QUANTIZATION
  export QWEN_MAX_MODEL_LEN HEMMINGWAY_MAX_MODEL_LEN
  export QWEN_GPU_MEM_FRACTION HEMMINGWAY_GPU_MEM_FRACTION
  export QWEN_VLLM_EXTRA_ARGS HEMMINGWAY_HF_MODEL HEMMINGWAY_VLLM_PORT
  export HEMMINGWAY_MODEL_DIR QWEN_MODEL_DIR
  export VLLM_LOG HEMMINGWAY_VLLM_LOG
  export QWEN_VLLM_PID_FILE HEMMINGWAY_VLLM_PID_FILE
  export HEMMINGWAY_SERVED_MODEL="${HEMMINGWAY_SERVED_MODEL:-hemmingway-1.5}"
  export HEMMINGWAY_VLLM_API_KEY="${HEMMINGWAY_VLLM_API_KEY:-}"
}

start_coresident_servers() {
  start_qwen_vllm
  wait_for_health "$QWEN_VLLM_PORT" "Qwen"
  start_hemmingway_vllm
  wait_for_health "$HEMMINGWAY_VLLM_PORT" "Hemmingway"
  export_coresident_env
  nohup bash "$SCRIPT_DIR/qwen-colab-bootstrap.sh" --supervise-only >"$SUPERVISOR_LOG" 2>&1 &
  log "coresident vLLM supervisor launched"
}

main() {
  if [[ "${1:-}" == "--supervise-only" ]]; then
    supervise_coresident_vllm
    return 0
  fi
  require_authkey
  install_tailscale_if_needed
  start_tailscale_userspace
  install_vllm_if_needed
  prepull_weights_if_needed
  if [[ "$QWEN_G4_LAYOUT" == "coresident" ]]; then
    start_coresident_servers
    log "colab-qwen-g4 coresident bootstrap complete"
    return 0
  fi
  start_mode_daemon
  wait_for_mode_health
  local initial
  initial="$(printf '%s' "$QWEN_INITIAL_MODE" | tr '[:upper:]' '[:lower:]')"
  if [[ "$initial" == "hemmingway" ]]; then
    wait_for_health "$HEMMINGWAY_VLLM_PORT" "Hemmingway"
  else
    wait_for_health "$QWEN_VLLM_PORT" "Qwen"
  fi
  log "colab-qwen-g4 bootstrap complete"
}

main "$@"
