#!/usr/bin/env bash
# Create/update a Pro entitlement for a customer (admin endpoint).
#
# Usage:
#   bash scripts/ops/grant_pro.sh --base-url https://xxx.workers.dev --license-key "XXXX-XXXX" [--email a@b.com] [--days 365]
#
# It will try to read ADMIN_API_KEY (and baseUrl) from the latest secrets file:
#   data/secrets/cf-backend-secrets-*.json
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

BASE_URL=""
LICENSE_KEY=""
EMAIL=""
DAYS="365"
SECRETS_FILE=""
PROXY_URL="${PROXY_URL:-}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --base-url)
      BASE_URL="${2:-}"; shift 2 ;;
    --license-key)
      LICENSE_KEY="${2:-}"; shift 2 ;;
    --email)
      EMAIL="${2:-}"; shift 2 ;;
    --days)
      DAYS="${2:-}"; shift 2 ;;
    --secrets-file)
      SECRETS_FILE="${2:-}"; shift 2 ;;
    -*)
      echo "Unknown arg: $1" >&2
      exit 2 ;;
    *)
      echo "Unknown positional: $1" >&2
      exit 2 ;;
  esac
done

if [[ -z "$SECRETS_FILE" ]]; then
  SECRETS_FILE="$(ls -1t "$ROOT_DIR"/data/secrets/cf-backend-secrets-*.json 2>/dev/null | head -n 1 || true)"
fi

ADMIN_API_KEY="${ADMIN_API_KEY:-}"
if [[ -z "$ADMIN_API_KEY" && -n "$SECRETS_FILE" && -f "$SECRETS_FILE" ]]; then
  ADMIN_API_KEY="$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1],"r",encoding="utf-8")); print((d.get("secrets") or {}).get("ADMIN_API_KEY",""))' "$SECRETS_FILE")"
fi

if [[ -z "$BASE_URL" && -n "$SECRETS_FILE" && -f "$SECRETS_FILE" ]]; then
  BASE_URL="$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1],"r",encoding="utf-8")); print(((d.get("worker") or {}).get("workers_dev_url")) or "")' "$SECRETS_FILE")"
fi

BASE_URL="${BASE_URL%/}"
if [[ -z "$BASE_URL" ]]; then
  echo "Missing --base-url (and worker url not found in secrets file)." >&2
  echo "Example: bash scripts/ops/grant_pro.sh --base-url https://xxx.workers.dev --license-key \"...\"" >&2
  exit 2
fi
if [[ -z "$LICENSE_KEY" ]]; then
  echo "Missing --license-key" >&2
  exit 2
fi
if [[ -z "$ADMIN_API_KEY" ]]; then
  echo "Missing ADMIN_API_KEY (set env var or create secrets file first)." >&2
  exit 2
fi

BODY="$(EMAIL="$EMAIL" LICENSE_KEY="$LICENSE_KEY" DAYS="$DAYS" \
  python3 -c 'import json,os; print(json.dumps({"email":os.environ.get("EMAIL",""),"licenseKey":os.environ["LICENSE_KEY"],"periodDays":int(os.environ.get("DAYS","365"))}))')"

curl_args=()
if [[ -n "$PROXY_URL" ]]; then
  curl_args+=(-x "$PROXY_URL")
fi

curl -sS "${curl_args[@]}" -X POST "$BASE_URL/v1/admin/grant-pro" \
  -H "content-type: application/json" \
  -H "x-admin-key: $ADMIN_API_KEY" \
  --data "$BODY"
echo
