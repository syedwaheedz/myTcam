#!/bin/bash
# End-to-end DVR login-formula finder.
#   1. Extracts login samples (user, realm, random, hash) from a gCMOB packet capture.
#   2. Searches offline for the formula the DVR uses, with your DVR password.
#
# Usage:
#   ./tools/crack-login.sh capture.pcap     # extract samples, then search
#   ./tools/crack-login.sh                  # reuse the samples file from a previous run
#
# Password: taken from MYTCAM_PASS (also loaded from ~/.bashrc when not set), else prompted.
# It is used only locally and is never printed or sent.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SAMPLES_PATH="${SAMPLES_PATH:-$SCRIPT_DIR/../webos/service/lib/p2p/login-samples.json}"

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js is not installed (https://nodejs.org)."
  exit 1
fi

if [ $# -ge 1 ]; then
  if [ ! -f "$1" ]; then echo "Error: capture file not found: $1"; exit 1; fi
  echo "=== Step 1: Extracting login samples from $1 ==="
  node "$SCRIPT_DIR/extract-login-samples.js" "$1" "$SAMPLES_PATH"
elif [ -f "$SAMPLES_PATH" ]; then
  echo "=== Step 1: Reusing samples file $SAMPLES_PATH ==="
else
  echo "Usage: $0 <capture.pcap|.pcapng>"
  echo
  echo "No samples file yet. Capture gCMOB logging in to the DVR first:"
  echo "  - Android: PCAPdroid (export .pcap), or"
  echo "  - iPhone:  rvictl -s <UDID> on the Mac, then: sudo tcpdump -i rvi0 -w capture.pcap"
  echo "Open the DVR in gCMOB 2-3 times while capturing, stop, then run:"
  echo "  $0 capture.pcap"
  exit 2
fi

# zsh and non-interactive bash don't read ~/.bashrc, so pick MYTCAM_PASS up from there if needed.
if [ -z "${MYTCAM_PASS:-}" ] && [ -f "$HOME/.bashrc" ]; then
  MYTCAM_PASS="$(bash -ic 'printf %s "${MYTCAM_PASS:-}"' 2>/dev/null </dev/null || true)"
  [ -n "$MYTCAM_PASS" ] && echo "(Using MYTCAM_PASS from ~/.bashrc)"
fi

echo
echo "=== Step 2: Searching for the login formula ==="
if [ -n "${MYTCAM_PASS:-}" ]; then
  MYTCAM_PASS="$MYTCAM_PASS" node "$SCRIPT_DIR/find-login.js" "$SAMPLES_PATH"
else
  node "$SCRIPT_DIR/find-login.js" "$SAMPLES_PATH"
fi
