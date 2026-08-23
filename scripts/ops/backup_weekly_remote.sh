#!/usr/bin/env bash
# Weekly remote backup helper.
# - Exports remote D1 to `data/backups/`
# - Optionally copies the newest backup to an offline directory (e.g. an external drive)
#
# Usage:
#   bash scripts/ops/backup_weekly_remote.sh gemini_public_links
#
# Optional env:
#   OFFLINE_DIR=/Volumes/MyDisk/zys-backups
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DB_NAME="${1:-}"
if [[ -z "$DB_NAME" ]]; then
  echo "Usage: bash scripts/ops/backup_weekly_remote.sh <d1_db_name>" >&2
  exit 2
fi

bash "$ROOT_DIR/scripts/ops/d1_backup_remote.sh" "$DB_NAME"

if [[ -n "${OFFLINE_DIR:-}" ]]; then
  # Safety: do not auto-create OFFLINE_DIR. If user points to an external-drive mount path
  # (e.g. /Volumes/XXX) and the disk is not mounted, creating the directory can interfere
  # with later mounts. Require it to exist.
  if [[ ! -d "$OFFLINE_DIR" ]]; then
    echo "[offline] WARNING: OFFLINE_DIR does not exist, skip copy: $OFFLINE_DIR" >&2
    exit 0
  fi
  latest="$(ls -1t "$ROOT_DIR"/data/backups/d1-"$DB_NAME"-*.sql 2>/dev/null | head -n 1 || true)"
  if [[ -z "$latest" ]]; then
    echo "[offline] no backup file found to copy" >&2
    exit 1
  fi
  cp -f "$latest" "$OFFLINE_DIR/"
  echo "[offline] copied: $OFFLINE_DIR/$(basename "$latest")"
fi
