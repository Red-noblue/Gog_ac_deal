#!/usr/bin/env bash
# Restore a remote D1 database from an exported .sql file.
#
# ⚠️ Dangerous:
# - This will execute the SQL on the target remote DB (overwriting data).
# - Prefer creating a new DB and restoring into it, then switch bindings.
#
# Usage:
#   bash scripts/ops/d1_restore_remote_from_sql.sh <db_name> <backup.sql> --force
#
# Example:
#   bash scripts/ops/d1_restore_remote_from_sql.sh gemini_public_links data/backups/d1-remote-YYYYMMDD.sql --force
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BACKEND_DIR="$ROOT_DIR/apps/backend"

DB_NAME="${1:-}"
SQL_FILE="${2:-}"
FORCE="${3:-}"

if [[ -z "$DB_NAME" || -z "$SQL_FILE" ]]; then
  echo "Usage: bash scripts/ops/d1_restore_remote_from_sql.sh <db_name> <backup.sql> --force" >&2
  exit 2
fi
if [[ ! -f "$SQL_FILE" ]]; then
  echo "SQL file not found: $SQL_FILE" >&2
  exit 2
fi
if [[ "$FORCE" != "--force" ]]; then
  echo "Refusing to restore without --force (this is destructive)." >&2
  exit 2
fi

echo "[restore] target_db=$DB_NAME"
echo "[restore] sql_file=$SQL_FILE"
echo "[restore] executing on REMOTE D1..."

(cd "$BACKEND_DIR" && npm exec -- wrangler d1 execute "$DB_NAME" --remote --file "$SQL_FILE" -y)

echo "[restore] done."

