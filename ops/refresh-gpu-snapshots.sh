#!/bin/bash
# Create multi-region EU Standard Disk Snapshots from the active comfy-render-1
# Hyperdisk Balanced volume(s). G4 disks cannot become Machine Images, so this
# helper uses compute.snapshots with storageLocations eu only.
# Tokens come from the GCE metadata server. No service-account JSON key files.
set -euo pipefail

PROJECT="${ABBY_GCP_PROJECT:-heroic-grove-515423-t1}"
PREFIX="${COMFY_GOLDEN_SNAPSHOT_PREFIX:-comfy-render-golden-snap}"
STORAGE_LOCATION="eu"
VM_NAME="${ABBY_GCP_VM_NAME:-comfy-render-1}"
OD_VM_NAME="${VM_NAME}-od"
FALLBACK_ZONES="${COMFY_FALLBACK_ZONES:-europe-west1-d,europe-west1-c,europe-west1-b,europe-west2-a,europe-west2-b,europe-west2-c,europe-north1-a,europe-north1-b,europe-north1-c,europe-west8-b,europe-west8-c,europe-west10-b}"
CLEANUP_STALE_STOPPED="${CLEANUP_STALE_STOPPED:-0}"
COMPUTE_BASE="https://compute.googleapis.com/compute/v1"
METADATA_TOKEN_URL="http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token"

if [ "${PROJECT}" != "heroic-grove-515423-t1" ]; then
  echo "refresh-gpu-snapshots: refusing project ${PROJECT}; only heroic-grove-515423-t1 is allowed" >&2
  exit 1
fi

log() {
  echo "refresh-gpu-snapshots: $*"
}

metadata_token() {
  curl -fsS -H "Metadata-Flavor: Google" "${METADATA_TOKEN_URL}" | python3 -c 'import json,sys; print(json.load(sys.stdin)["access_token"])'
}

gcp() {
  local method="$1"
  local url="$2"
  local data="${3:-}"
  if [ -n "${data}" ]; then
    curl -fsS -X "${method}" -H "Authorization: Bearer ${TOKEN}" -H "Content-Type: application/json" -d "${data}" "${url}"
  else
    curl -fsS -X "${method}" -H "Authorization: Bearer ${TOKEN}" "${url}"
  fi
}

TOKEN="$(metadata_token)"
STAMP="$(date -u +%Y%m%d%H%M%S)"
FOUND_ZONE=""
FOUND_NAME=""
FOUND_JSON=""

IFS=',' read -r -a ZONES <<< "${FALLBACK_ZONES}"
for zone in "${ZONES[@]}"; do
  zone="$(echo "${zone}" | tr -d '[:space:]')"
  [ -z "${zone}" ] && continue
  for name in "${VM_NAME}" "${OD_VM_NAME}"; do
    if body="$(gcp GET "${COMPUTE_BASE}/projects/${PROJECT}/zones/${zone}/instances/${name}" 2>/dev/null)"; then
      status="$(printf '%s' "${body}" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("status",""))')"
      if [ "${status}" = "RUNNING" ] || [ "${status}" = "TERMINATED" ] || [ "${status}" = "STOPPED" ]; then
        FOUND_ZONE="${zone}"
        FOUND_NAME="${name}"
        FOUND_JSON="${body}"
        if [ "${status}" = "RUNNING" ]; then
          break 2
        fi
      fi
    fi
  done
done

if [ -z "${FOUND_ZONE}" ]; then
  echo "refresh-gpu-snapshots: no ${VM_NAME} or ${OD_VM_NAME} instance found in configured zones" >&2
  exit 1
fi

log "using instance ${FOUND_NAME} in ${FOUND_ZONE}"

DISK_LINES="$(printf '%s' "${FOUND_JSON}" | python3 -c '
import json,sys
inst=json.load(sys.stdin)
for disk in inst.get("disks") or []:
    src=disk.get("source") or ""
    name=src.rsplit("/",1)[-1]
    boot="boot" if disk.get("boot") else "data"
    if name:
        print(boot + " " + name)
')"

if [ -z "${DISK_LINES}" ]; then
  echo "refresh-gpu-snapshots: instance has no disks" >&2
  exit 1
fi

while read -r role disk; do
  [ -z "${disk}" ] && continue
  snap_name="${PREFIX}-${role}-${STAMP}"
  log "creating snapshot ${snap_name} from disk ${disk} in ${FOUND_ZONE}"
  gcp POST "${COMPUTE_BASE}/projects/${PROJECT}/zones/${FOUND_ZONE}/disks/${disk}/createSnapshot" \
    "{\"name\":\"${snap_name}\",\"storageLocations\":[\"${STORAGE_LOCATION}\"]}" >/dev/null
done <<< "${DISK_LINES}"

if [ "${CLEANUP_STALE_STOPPED}" = "1" ]; then
  for zone in "${ZONES[@]}"; do
    zone="$(echo "${zone}" | tr -d '[:space:]')"
    [ -z "${zone}" ] && continue
    for name in "${VM_NAME}" "${OD_VM_NAME}"; do
      if [ "${zone}" = "${FOUND_ZONE}" ] && [ "${name}" = "${FOUND_NAME}" ]; then
        continue
      fi
      if body="$(gcp GET "${COMPUTE_BASE}/projects/${PROJECT}/zones/${zone}/instances/${name}" 2>/dev/null)"; then
        status="$(printf '%s' "${body}" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("status",""))')"
        if [ "${status}" = "TERMINATED" ] || [ "${status}" = "STOPPED" ]; then
          log "deleting stale stopped duplicate ${name} in ${zone}"
          gcp DELETE "${COMPUTE_BASE}/projects/${PROJECT}/zones/${zone}/instances/${name}" >/dev/null || true
        fi
      fi
    done
  done
fi

log "EU Standard Disk Snapshots requested with prefix ${PREFIX} and storage location ${STORAGE_LOCATION}"
