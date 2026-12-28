#!/bin/bash
# Belt-and-braces idle watchdog for comfy-render-1.
# Runs every 5 minutes via systemd timer. After 15 minutes of total idle
# time (ComfyUI queue empty AND no recent Hemmingway GPU activity), shut
# the VM down.
set -u

COUNT_FILE="/run/comfy-idle-count"
QUEUE_URL="http://127.0.0.1:8188/api/queue"
HEMMINGWAY_HEALTH_URL="http://127.0.0.1:8001/health"
ACTIVITY_FILE="/run/abby-reef/gpu-last-activity"
MIN_UPTIME_SEC=900
IDLE_LIMIT=3
IDLE_WINDOW_SEC=900

log() {
  echo "comfy-idle-watchdog: $*"
}

uptime_sec="$(cut -d. -f1 /proc/uptime 2>/dev/null || echo 0)"
if [ "${uptime_sec}" -lt "${MIN_UPTIME_SEC}" ]; then
  log "skip: uptime ${uptime_sec}s is under ${MIN_UPTIME_SEC}s"
  exit 0
fi

reset_idle() {
  echo 0 > "${COUNT_FILE}"
}

activity_recent() {
  if [ ! -f "${ACTIVITY_FILE}" ]; then
    return 1
  fi
  local raw
  raw="$(tr -d '[:space:]' < "${ACTIVITY_FILE}" 2>/dev/null || true)"
  if [ -z "${raw}" ]; then
    return 1
  fi
  local last_epoch
  last_epoch="$(ACTIVITY_RAW="${raw}" python3 - <<'PY'
import os, sys, time
from datetime import datetime
raw = (os.environ.get("ACTIVITY_RAW") or "").strip()
if not raw:
    sys.exit(2)
try:
    num = float(raw)
    if num > 1e12:
        print(int(num / 1000))
        sys.exit(0)
    if num > 1e9:
        print(int(num))
        sys.exit(0)
except Exception:
    pass
try:
    iso = raw.replace("Z", "+00:00")
    dt = datetime.fromisoformat(iso)
    print(int(dt.timestamp()))
    sys.exit(0)
except Exception:
    sys.exit(2)
PY
)"
  local parse_rc=$?
  if [ "${parse_rc}" -ne 0 ] || [ -z "${last_epoch}" ]; then
    return 1
  fi
  local now_epoch
  now_epoch="$(date +%s)"
  local age=$((now_epoch - last_epoch))
  if [ "${age}" -lt 0 ]; then
    age=0
  fi
  if [ "${age}" -lt "${IDLE_WINDOW_SEC}" ]; then
    return 0
  fi
  return 1
}

queue_json="$(curl -fsS --max-time 5 "${QUEUE_URL}" 2>/dev/null || true)"
comfy_reachable=0
queue_running=0
queue_pending=0

if [ -n "${queue_json}" ]; then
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
  if [ "${parse_rc}" -eq 0 ] && [ -n "${parsed}" ]; then
    comfy_reachable=1
    queue_running="$(echo "${parsed}" | awk '{print $1}')"
    queue_pending="$(echo "${parsed}" | awk '{print $2}')"
  fi
fi

if [ "${comfy_reachable}" -eq 1 ]; then
  if [ "${queue_running}" -gt 0 ] || [ "${queue_pending}" -gt 0 ]; then
    reset_idle
    log "busy: running=${queue_running} pending=${queue_pending}; reset idle count"
    exit 0
  fi
fi

if activity_recent; then
  reset_idle
  log "busy: recent GPU activity in ${ACTIVITY_FILE}; reset idle count"
  exit 0
fi

hemmingway_ok=0
if curl -fsS --max-time 3 "${HEMMINGWAY_HEALTH_URL}" >/dev/null 2>&1; then
  hemmingway_ok=1
fi

if [ "${comfy_reachable}" -eq 0 ] && [ "${hemmingway_ok}" -eq 0 ]; then
  log "fail-safe: neither ComfyUI /api/queue nor Hemmingway /health responded; leaving idle count unchanged"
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
log "idle check ${count}/${IDLE_LIMIT} (15 minute window)"

if [ "${count}" -ge "${IDLE_LIMIT}" ]; then
  log "idle for ${count} consecutive checks; shutting down"
  /sbin/shutdown -h now
fi
exit 0
