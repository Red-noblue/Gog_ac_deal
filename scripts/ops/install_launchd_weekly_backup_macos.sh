#!/usr/bin/env bash
# Install/refresh a macOS launchd job to run remote D1 backup weekly.
#
# Usage:
#   bash scripts/ops/install_launchd_weekly_backup_macos.sh gemini_public_links [--offline-dir /Volumes/DISK/path] [--weekday 1] [--hour 3] [--minute 15]
#
# Notes:
# - Weekday: 1=Monday ... 7=Sunday
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DB_NAME="${1:-}"
shift || true
if [[ -z "$DB_NAME" ]]; then
  echo "Usage: bash scripts/ops/install_launchd_weekly_backup_macos.sh <d1_db_name> [--offline-dir PATH] [--weekday 1] [--hour 3] [--minute 15]" >&2
  exit 2
fi

OFFLINE_DIR=""
WEEKDAY="1"
HOUR="3"
MINUTE="15"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --offline-dir) OFFLINE_DIR="${2:-}"; shift 2 ;;
    --weekday) WEEKDAY="${2:-}"; shift 2 ;;
    --hour) HOUR="${2:-}"; shift 2 ;;
    --minute) MINUTE="${2:-}"; shift 2 ;;
    *) echo "Unknown arg: $1" >&2; exit 2 ;;
  esac
done

LABEL="com.zys.google_account_deal.d1_backup"
PLIST_DIR="$HOME/Library/LaunchAgents"
PLIST_PATH="$PLIST_DIR/$LABEL.plist"

mkdir -p "$PLIST_DIR"
mkdir -p "$ROOT_DIR/data/test-logs"

# Write plist (ASCII-only).
cat >"$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>
    <string>${LABEL}</string>

    <key>StartCalendarInterval</key>
    <dict>
      <key>Weekday</key><integer>${WEEKDAY}</integer>
      <key>Hour</key><integer>${HOUR}</integer>
      <key>Minute</key><integer>${MINUTE}</integer>
    </dict>

    <key>WorkingDirectory</key>
    <string>${ROOT_DIR}</string>

    <key>EnvironmentVariables</key>
    <dict>
      <key>OFFLINE_DIR</key>
      <string>${OFFLINE_DIR}</string>
    </dict>

    <key>ProgramArguments</key>
    <array>
      <string>/bin/bash</string>
      <string>-lc</string>
      <string>bash scripts/ops/backup_weekly_remote.sh ${DB_NAME}</string>
    </array>

    <key>StandardOutPath</key>
    <string>${ROOT_DIR}/data/test-logs/launchd-d1-backup.out.log</string>
    <key>StandardErrorPath</key>
    <string>${ROOT_DIR}/data/test-logs/launchd-d1-backup.err.log</string>
  </dict>
</plist>
EOF

launchctl unload "$PLIST_PATH" >/dev/null 2>&1 || true
launchctl load "$PLIST_PATH"

echo "[launchd] installed: $PLIST_PATH"
echo "[launchd] schedule: weekday=$WEEKDAY hour=$HOUR minute=$MINUTE"
if [[ -n "$OFFLINE_DIR" ]]; then
  echo "[launchd] offline_dir: $OFFLINE_DIR"
fi
