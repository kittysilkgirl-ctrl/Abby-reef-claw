#!/usr/bin/env bash
# D-082 / D-083: bootstrap a Colab G4 runtime as Tailscale host colab-qwen-g4.
# Hosts qwen4-35b-a3b and HemmingwayAI/Hemmingway-1.5 under strict mutual exclusion.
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
HEMMINGWAY_HF_MODEL="${HEMMINGWAY_HF_MODEL:-HemmingwayAI/Hemmingway-1.5}"
HEMMINGWAY_VLLM_PORT="${HEMMINGWAY_VLLM_PORT:-8001}"
HEMMINGWAY_PREPULL_ON_WAKE="${HEMMINGWAY_PREPULL_ON_WAKE:-true}"
HEMMINGWAY_MODEL_DIR="${HEMMINGWAY_MODEL_DIR:-/content/models/hemmingway-1.5}"
QWEN_MODEL_DIR="${QWEN_MODEL_DIR:-/content/models/qwen4-35b-a3b}"
TAILSCALED_SOCK="${TAILSCALED_SOCK:-/tmp/tailscaled-qwen.sock}"
TAILSCALED_STATE_DIR="${TAILSCALED_STATE_DIR:-/tmp/tailscale-qwen-state}"
VLLM_LOG="${QWEN_VLLM_LOG:-/tmp/qwen-vllm.log}"
TAILSCALED_LOG="${QWEN_TAILSCALED_LOG:-/tmp/qwen-tailscaled.log}"
MODE_DAEMON_LOG="${QWEN_MODE_DAEMON_LOG:-/tmp/qwen-mode-daemon.log}"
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
  if [[ -n "${QWEN_GCS_URI:-}" ]]; then
    pull_model_weights "qwen" "$QWEN_HF_MODEL" "$QWEN_MODEL_DIR" "${QWEN_GCS_URI}" || log "Qwen pre-pull did not finish; vLLM may fetch on start"
  fi
  local prepull
  prepull="$(printf '%s' "$HEMMINGWAY_PREPULL_ON_WAKE" | tr '[:upper:]' '[:lower:]')"
  if [[ "$prepull" == "0" || "$prepull" == "false" || "$prepull" == "no" || "$prepull" == "off" ]]; then
    log "HEMMINGWAY_PREPULL_ON_WAKE is false; Hemmingway weights pull on first switch"
    return 0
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

main() {
  require_authkey
  install_tailscale_if_needed
  start_tailscale_userspace
  install_vllm_if_needed
  prepull_weights_if_needed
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
