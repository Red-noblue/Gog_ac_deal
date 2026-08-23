#!/usr/bin/env bash
# Create a new D1 database and restore from a backup .sql file (migration-friendly).
#
# Usage:
#   bash scripts/ops/d1_create_from_backup.sh <new_db_name> <backup.sql> [--update-config]
#
# If --update-config is passed, it will update apps/backend/wrangler.toml to point to the new DB.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BACKEND_DIR="$ROOT_DIR/apps/backend"

NEW_DB_NAME="${1:-}"
SQL_FILE="${2:-}"
UPDATE_CFG="${3:-}"

if [[ -z "$NEW_DB_NAME" || -z "$SQL_FILE" ]]; then
  echo "Usage: bash scripts/ops/d1_create_from_backup.sh <new_db_name> <backup.sql> [--update-config]" >&2
  exit 2
fi
if [[ ! -f "$SQL_FILE" ]]; then
  echo "SQL file not found: $SQL_FILE" >&2
  exit 2
fi

echo "[create] new_db_name=$NEW_DB_NAME"
echo "[create] sql_file=$SQL_FILE"

OUT="$((cd "$BACKEND_DIR" && npm exec -- wrangler d1 create "$NEW_DB_NAME") 2>&1 || true)"
echo "$OUT"

NEW_DB_ID="$(printf '%s' "$OUT" | rg -o '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' | head -n 1 || true)"
if [[ -z "$NEW_DB_ID" ]]; then
  echo "[create] Failed to parse new database_id from wrangler output." >&2
  exit 1
fi

echo "[create] database_id=$NEW_DB_ID"
echo "[create] restoring SQL to REMOTE D1..."
(cd "$BACKEND_DIR" && npm exec -- wrangler d1 execute "$NEW_DB_NAME" --remote --file "$SQL_FILE" -y)

if [[ "$UPDATE_CFG" == "--update-config" ]]; then
  CFG="$BACKEND_DIR/wrangler.toml"
  TS="$(date -u +%Y%m%d-%H%M%S)"
  cp -f "$CFG" "$CFG.bak.$TS"
  python3 - "$CFG" "$NEW_DB_NAME" "$NEW_DB_ID" <<'PY'
import sys, re
path, name, dbid = sys.argv[1], sys.argv[2], sys.argv[3]
raw = open(path, "r", encoding="utf-8").read()
raw = re.sub(r'(?m)^database_name\\s*=\\s*\".*\"\\s*$', f'database_name = \"{name}\"', raw)
raw = re.sub(r'(?m)^database_id\\s*=\\s*\".*\"\\s*$', f'database_id = \"{dbid}\"', raw)
open(path, "w", encoding="utf-8").write(raw)
print(f"[update-config] updated {path}")
PY
  echo "[update-config] backup: $CFG.bak.$TS"
fi

echo "[create] done."
echo "[create] next:"
echo "  - If you updated wrangler.toml, redeploy the worker:"
echo "      npm -C apps/backend exec -- wrangler deploy"
echo "  - If not, manually update apps/backend/wrangler.toml database_name/database_id to the new values."

