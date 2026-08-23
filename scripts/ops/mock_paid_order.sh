#!/usr/bin/env bash
# Create a paid order record (admin-only) for testing the payment claim flow.
#
# Usage:
#   bash scripts/ops/mock_paid_order.sh --email you@x.com --days 365
#
# Optional env:
#   BASE_URL="https://xxx.workers.dev"
#   PROXY_URL="socks5h://127.0.0.1:7891"
#   ADMIN_API_KEY="..." (otherwise read from latest data/secrets/cf-backend-secrets-*.json)
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

BASE_URL="${BASE_URL:-https://gemini-public-links-backend.zhangyansong920.workers.dev}"
PROXY_URL="${PROXY_URL:-socks5h://127.0.0.1:7891}"

EMAIL=""
DAYS="365"
PRODUCT="pro"
ORDER_ID=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --email) EMAIL="${2:-}"; shift 2 ;;
    --days) DAYS="${2:-}"; shift 2 ;;
    --product) PRODUCT="${2:-}"; shift 2 ;;
    --order-id) ORDER_ID="${2:-}"; shift 2 ;;
    *) echo "Unknown arg: $1" >&2; exit 2 ;;
  esac
done

ADMIN_API_KEY="${ADMIN_API_KEY:-}"
if [[ -z "$ADMIN_API_KEY" ]]; then
  SECRETS_FILE="$(ls -1t "$ROOT_DIR"/data/secrets/cf-backend-secrets-*.json 2>/dev/null | head -n 1 || true)"
  if [[ -n "$SECRETS_FILE" && -f "$SECRETS_FILE" ]]; then
    ADMIN_API_KEY="$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1],"r",encoding="utf-8")); print((d.get("secrets") or {}).get("ADMIN_API_KEY",""))' "$SECRETS_FILE")"
  fi
fi
if [[ -z "$ADMIN_API_KEY" ]]; then
  echo "Missing ADMIN_API_KEY (set env var or create secrets file under data/secrets/)" >&2
  exit 1
fi

body="$(EMAIL="$EMAIL" DAYS="$DAYS" PRODUCT="$PRODUCT" ORDER_ID="$ORDER_ID" python3 - <<'PY'
import json, os
email = os.environ.get("EMAIL","").strip()
days = os.environ.get("DAYS","365").strip()
product = os.environ.get("PRODUCT","pro").strip()
order_id = os.environ.get("ORDER_ID","").strip()
payload = {"email": email, "product": product, "periodDays": int(days) if days else 365}
if order_id:
  payload["orderId"] = order_id
print(json.dumps(payload))
PY
)"

resp="$(curl -fsS --max-time 20 -x "$PROXY_URL" -X POST "$BASE_URL/v1/admin/mock-paid-order" \
  -H "content-type: application/json" \
  -H "x-admin-key: $ADMIN_API_KEY" \
  --data "$body")"

echo "$resp"
echo "[mock] next: claim in desktop -> provider=manual, orderId from response"
