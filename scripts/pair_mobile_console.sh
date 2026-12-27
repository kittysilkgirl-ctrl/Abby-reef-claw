#!/usr/bin/env bash
# Pair a phone with the Abby Reef mobile console.
# Reads the edge token from disk and prints a one-time /ARC01 pairing URL.
# The token is never accepted on argv and is never written to shell history.
set -euo pipefail

TOKEN_FILE="${HOME}/.config/abby-reef/edge.token"
PAIR_ORIGIN="${ABBY_CONSOLE_ORIGIN:-https://claw.codebabe.dev}"
PAIR_PATH="/ARC01"

if [[ ! -f "${TOKEN_FILE}" ]]; then
  echo "Missing edge token file: ${TOKEN_FILE}" >&2
  exit 1
fi

if [[ ! -r "${TOKEN_FILE}" ]]; then
  echo "Edge token file is not readable: ${TOKEN_FILE}" >&2
  exit 1
fi

# Read without echoing. Do not place the token on the command line.
token="$(tr -d '\r\n' < "${TOKEN_FILE}")"
if [[ -z "${token}" ]]; then
  echo "Edge token file is empty: ${TOKEN_FILE}" >&2
  exit 1
fi

pair_url="${PAIR_ORIGIN}${PAIR_PATH}#pair=${token}"

echo "Open this pairing link on the phone, or scan the QR if shown:"
echo "${pair_url}"

if command -v qrencode >/dev/null 2>&1; then
  # Feed the URL on stdin so the token does not appear in process listings as argv.
  printf '%s\n' "${pair_url}" | qrencode -t ANSIUTF8
else
  echo "qrencode is not installed. Open the pairing link above on the phone."
fi

unset token pair_url
