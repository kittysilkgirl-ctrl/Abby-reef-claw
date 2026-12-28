#!/usr/bin/env bash
# D-087 / AR-89: install keyrings.alt strictly inside the colab-cli venv.
# Idempotent. Does not change systemd hardening.
set -euo pipefail

VENV_PIP="${COLAB_CLI_VENV_PIP:-/opt/colab-cli-venv/bin/pip}"
PACKAGE="keyrings.alt"

if [[ ! -x "${VENV_PIP}" ]]; then
  echo "colab-cli venv pip is missing at ${VENV_PIP}." >&2
  exit 1
fi

if "${VENV_PIP}" show "${PACKAGE}" >/dev/null 2>&1; then
  echo "${PACKAGE} is already installed in /opt/colab-cli-venv."
  exit 0
fi

"${VENV_PIP}" install "${PACKAGE}"
echo "${PACKAGE} installed in /opt/colab-cli-venv."
