#!/bin/bash
# Belt-and-braces idle watchdog for comfy-render-1.
# Runs every 5 minutes via systemd timer. After 4 consecutive idle checks
# (20 minutes) with ComfyUI queue empty, shut the VM down.
set -u

COUNT_FILE="/run/comfy-idle-count"
QUEUE_URL="http://127.0.0.1:8188/api/queue"
MIN_UPTIME_SEC=900
IDLE_LIMIT=4

log() {
  echo "comfy-idle-watchdog: $*"
}

uptime_sec="$(cut -d. -f1 /proc/uptime 2>/dev/null || echo 0)"
if [ "${uptime_sec}" -lt "${MIN_UPTIME_SEC}" ]; then
  log "skip: uptime ${uptime_sec}s is under ${MIN_UPTIME_SEC}s"
  exit 0
fi

queue_json="$(curl -fsS --max-time 5 "${QUEUE_URL}" 2>/dev/null || true)"
if [ -z "${queue_json}" ]; then
  log "fail-safe: curl /api/queue failed; leaving idle count unchanged"
  exit 0
fi

parsed="$(QUEUE_JSON="${queue_json}" python3 - <<'PY'
import json, os, sys
raw = os.environ.get("QUEUE_JSON") or ""
try:
    data = json.loads(raw)
except Exception:
    sys.exit(2)
running = data.get("queue_running") or []
pending = data.get("queue_pending") or []
if not isinstance(running, list) or not isinstance(pending, list):
    sys.exit(2)
print(len(running), len(pending))
PY
)"
parse_rc=$?
if [ "${parse_rc}" -ne 0 ] || [ -z "${parsed}" ]; then
  log "fail-safe: JSON parse failed; leaving idle count unchanged"
  exit 0
fi

queue_running="$(echo "${parsed}" | awk '{print $1}')"
queue_pending="$(echo "${parsed}" | awk '{print $2}')"

if [ "${queue_running}" -gt 0 ] || [ "${queue_pending}" -gt 0 ]; then
  echo 0 > "${COUNT_FILE}"
  log "busy: running=${queue_running} pending=${queue_pending}; reset idle count"
  exit 0
fi

count=0
if [ -f "${COUNT_FILE}" ]; then
  count="$(cat "${COUNT_FILE}" 2>/dev/null || echo 0)"
fi
case "${count}" in
  ''|*[!0-9]*) count=0 ;;
esac
count=$((count + 1))
echo "${count}" > "${COUNT_FILE}"
log "idle check ${count}/${IDLE_LIMIT}"

if [ "${count}" -ge "${IDLE_LIMIT}" ]; then
  log "idle for ${count} consecutive checks; shutting down"
  /sbin/shutdown -h now
fi
exit 0
