#!/bin/bash
# Install the belt-and-braces ComfyUI idle watchdog on comfy-render-1.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
install -m 0755 "${ROOT}/comfy-idle-watchdog.sh" /usr/local/sbin/comfy-idle-watchdog.sh
install -m 0644 "${ROOT}/comfy-idle-watchdog.service" /etc/systemd/system/comfy-idle-watchdog.service
install -m 0644 "${ROOT}/comfy-idle-watchdog.timer" /etc/systemd/system/comfy-idle-watchdog.timer
systemctl daemon-reload
systemctl enable --now comfy-idle-watchdog.timer
echo "comfy-idle-watchdog.timer enabled"
