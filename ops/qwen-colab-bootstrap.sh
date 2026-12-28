#!/usr/bin/env bash
# D-082 (Jira D-081 / AR-78): bootstrap a Colab G4 runtime as Tailscale host colab-qwen-g4 + vLLM.
# Never echo, log, or print TAILSCALE_AUTHKEY_QWEN or any other secret.
set -euo pipefail

QWEN_MODEL_NAME="${QWEN_MODEL_NAME:-qwen4-35b-a3b}"
QWEN_HF_MODEL="${QWEN_HF_MODEL:-$QWEN_MODEL_NAME}"
QWEN_VLLM_PORT="${QWEN_VLLM_PORT:-8000}"
QWEN_TAILSCALE_HOSTNAME="${QWEN_TAILSCALE_HOSTNAME:-colab-qwen-g4}"
QWEN_HEALTH_PATH="${QWEN_HEALTH_PATH:-/health}"
QWEN_HEALTH_TIMEOUT_SEC="${QWEN_HEALTH_TIMEOUT_SEC:-600}"
QWEN_VLLM_EXTRA_ARGS="${QWEN_VLLM_EXTRA_ARGS:---enable-prefix-caching}"
TAILSCALED_SOCK="${TAILSCALED_SOCK:-/tmp/tailscaled-qwen.sock}"
TAILSCALED_STATE_DIR="${TAILSCALED_STATE_DIR:-/tmp/tailscale-qwen-state}"
VLLM_LOG="${QWEN_VLLM_LOG:-/tmp/qwen-vllm.log}"
TAILSCALED_LOG="${QWEN_TAILSCALED_LOG:-/tmp/qwen-tailscaled.log}"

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

vllm_already_healthy() {
  local code
  code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 3 "http://127.0.0.1:${QWEN_VLLM_PORT}${QWEN_HEALTH_PATH}" || true)"
  [[ "$code" == "200" ]]
}

start_vllm() {
  if vllm_already_healthy; then
    log "vLLM already healthy on port ${QWEN_VLLM_PORT}"
    return 0
  fi
  # Extra args are operator-controlled; word-split intentionally.
  # shellcheck disable=SC2086
  nohup vllm serve "$QWEN_HF_MODEL" \
    --host 0.0.0.0 \
    --port "$QWEN_VLLM_PORT" \
    --served-model-name "$QWEN_MODEL_NAME" \
    $QWEN_VLLM_EXTRA_ARGS \
    >"$VLLM_LOG" 2>&1 &
}

wait_for_health() {
  local waited=0
  local code=""
  while [[ "$waited" -lt "$QWEN_HEALTH_TIMEOUT_SEC" ]]; do
    code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 3 "http://127.0.0.1:${QWEN_VLLM_PORT}${QWEN_HEALTH_PATH}" || true)"
    if [[ "$code" == "200" ]]; then
      log "Qwen /health returned HTTP 200"
      return 0
    fi
    waited=$((waited + 2))
    sleep 2
  done
  log "Qwen /health did not return HTTP 200 before timeout"
  exit 1
}

main() {
  require_authkey
  install_tailscale_if_needed
  start_tailscale_userspace
  install_vllm_if_needed
  start_vllm
  wait_for_health
  log "colab-qwen-g4 bootstrap complete"
}

main "$@"
