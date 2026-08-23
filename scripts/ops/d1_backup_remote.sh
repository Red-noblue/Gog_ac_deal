#!/usr/bin/env bash
# 备份 Cloudflare D1（远端）为 SQL 文件，作为“可迁移”的基础。
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BACKEND_DIR="$ROOT_DIR/apps/backend"

DB_NAME="${1:-}"
if [[ -z "$DB_NAME" ]]; then
  echo "Usage: bash scripts/ops/d1_backup_remote.sh <d1_db_name>"
  exit 2
fi

OUT_DIR="${OUT_DIR:-$ROOT_DIR/data/backups}"
mkdir -p "$OUT_DIR"

STAMP="$(date -u +%Y%m%d-%H%M%S)"
OUT_FILE="$OUT_DIR/d1-${DB_NAME}-${STAMP}.sql"

echo "[backup] exporting remote D1: $DB_NAME -> $OUT_FILE"
(cd "$BACKEND_DIR" && npm exec -- wrangler d1 export "$DB_NAME" --remote --output "$OUT_FILE")
python3 "$ROOT_DIR/scripts/ops/verify_backup_sql.py" "$OUT_FILE"
echo "[backup] done: $OUT_FILE"
