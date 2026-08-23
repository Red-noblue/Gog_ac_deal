#!/usr/bin/env bash
# Smoke test the deployed Worker via an HTTP proxy (useful when *.workers.dev is blocked).
#
# Usage:
#   bash scripts/ops/smoke_backend_remote_via_http_proxy.sh
#
# Optional env:
#   BASE_URL="https://xxx.workers.dev"   # default: gemini-public-links-backend.zhangyansong920.workers.dev
#   PROXY_URL="socks5h://127.0.0.1:7891"   # default: socks5h://127.0.0.1:7891
#   ADMIN_API_KEY="..."                 # optional; otherwise read from latest data/secrets/cf-backend-secrets-*.json
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

BASE_URL="${BASE_URL:-https://gemini-public-links-backend.zhangyansong920.workers.dev}"
PROXY_URL="${PROXY_URL:-socks5h://127.0.0.1:7891}"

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

LICENSE_KEY="PROXY-TEST-$(python3 -c 'import secrets; print(secrets.token_hex(12))')"
FP="fp-$(python3 -c 'import secrets; print(secrets.token_hex(8))')"

probe_code="$(curl -sS --max-time 12 -x "$PROXY_URL" -o /dev/null -w "%{http_code}" "$BASE_URL/v1/license/slots" || true)"
if [[ -z "$probe_code" || "$probe_code" == "000" ]]; then
  echo "Failed to reach backend via proxy (no HTTP response). base_url=$BASE_URL proxy=$PROXY_URL" >&2
  exit 1
fi

grant_body="$(LICENSE_KEY="$LICENSE_KEY" python3 -c 'import json,os; print(json.dumps({"email":"proxy-smoke@test.local","licenseKey":os.environ["LICENSE_KEY"],"periodDays":30}))')"
grant="$(curl -fsS --max-time 20 -x "$PROXY_URL" -X POST "$BASE_URL/v1/admin/grant-pro" -H "content-type: application/json" -H "x-admin-key: $ADMIN_API_KEY" --data "$grant_body")"
customer_id="$(python3 -c 'import json,sys; print(json.loads(sys.stdin.read()).get("customerId",""))' <<<"$grant")"
if [[ -z "$customer_id" ]]; then
  echo "grant-pro failed: $grant" >&2
  exit 1
fi

slots="$(curl -fsS --max-time 20 -x "$PROXY_URL" "$BASE_URL/v1/license/slots" -H "x-license-key: $LICENSE_KEY")"
slots_count="$(python3 -c 'import json,sys; print(len((json.loads(sys.stdin.read()).get("slots") or [])))' <<<"$slots")"
if [[ "$slots_count" != "3" ]]; then
  echo "slots unexpected: $slots" >&2
  exit 1
fi

bind_body="$(FP="$FP" python3 -c 'import json,os; print(json.dumps({"slotNo":1,"fingerprint":os.environ["FP"],"deviceName":"ProxyDevice","platform":"proxy"}))')"
bind="$(curl -fsS --max-time 20 -x "$PROXY_URL" -X POST "$BASE_URL/v1/license/bind" -H "content-type: application/json" -H "x-license-key: $LICENSE_KEY" --data "$bind_body")"
ticket_len="$(python3 -c 'import json,sys; print(len((json.loads(sys.stdin.read()).get("ticket") or "")))' <<<"$bind")"
if [[ "$ticket_len" -lt 40 ]]; then
  echo "bind unexpected: $bind" >&2
  exit 1
fi

check_body="$(FP="$FP" python3 -c 'import json,os; print(json.dumps({"fingerprint":os.environ["FP"]}))')"
check="$(curl -fsS --max-time 20 -x "$PROXY_URL" -X POST "$BASE_URL/v1/license/checkin" -H "content-type: application/json" -H "x-license-key: $LICENSE_KEY" --data "$check_body")"
check_ticket_len="$(python3 -c 'import json,sys; print(len((json.loads(sys.stdin.read()).get("ticket") or "")))' <<<"$check")"
if [[ "$check_ticket_len" -lt 40 ]]; then
  echo "checkin unexpected: $check" >&2
  exit 1
fi

# JWKS (public key) should be reachable for offline verification.
jwks="$(curl -fsS --max-time 20 -x "$PROXY_URL" "$BASE_URL/.well-known/jwks.json")"
jwks_keys="$(python3 -c 'import json,sys; j=json.loads(sys.stdin.read()); print(len(j.get("keys") or []))' <<<"$jwks")"
jwks_has_d="$(python3 -c 'import json,sys; j=json.loads(sys.stdin.read()); keys=j.get("keys") or []; print(1 if (keys and ("d" in keys[0])) else 0)' <<<"$jwks")"
if [[ "$jwks_keys" -lt 1 || "$jwks_has_d" != "0" ]]; then
  echo "jwks unexpected: $jwks" >&2
  exit 1
fi

# Payment flow (minimal): mock paid order -> claim -> derived license key.
pay_info="$(curl -fsS --max-time 20 -x "$PROXY_URL" "$BASE_URL/v1/payment/info")"
claim_path="$(python3 -c 'import json,sys; j=json.loads(sys.stdin.read()); print(((j.get("claim") or {}).get("path")) or "")' <<<"$pay_info")"
if [[ "$claim_path" != "/v1/payment/claim" ]]; then
  echo "payment info unexpected: $pay_info" >&2
  exit 1
fi

order_body="$(python3 -c 'import json; print(json.dumps({"email":"proxy-smoke@test.local","product":"pro","periodDays":7}))')"
order_resp="$(curl -fsS --max-time 20 -x "$PROXY_URL" -X POST "$BASE_URL/v1/admin/mock-paid-order" -H "content-type: application/json" -H "x-admin-key: $ADMIN_API_KEY" --data "$order_body")"
order_id="$(python3 -c 'import json,sys; print(json.loads(sys.stdin.read()).get("orderId",""))' <<<"$order_resp")"
if [[ -z "$order_id" ]]; then
  echo "mock-paid-order unexpected: $order_resp" >&2
  exit 1
fi

claim_body="$(ORDER_ID="$order_id" python3 -c 'import json,os; print(json.dumps({"provider":"manual","orderId":os.environ["ORDER_ID"],"email":"proxy-smoke@test.local"}))')"
claim_resp="$(curl -fsS --max-time 20 -x "$PROXY_URL" -X POST "$BASE_URL/v1/payment/claim" -H "content-type: application/json" --data "$claim_body")"
claimed_key="$(python3 -c 'import json,sys; print(json.loads(sys.stdin.read()).get("licenseKey",""))' <<<"$claim_resp")"
if [[ "${#claimed_key}" -lt 16 ]]; then
  echo "payment claim unexpected: $claim_resp" >&2
  exit 1
fi

# Idempotency check: claim again should return the same key.
claim_resp2="$(curl -fsS --max-time 20 -x "$PROXY_URL" -X POST "$BASE_URL/v1/payment/claim" -H "content-type: application/json" --data "$claim_body")"
claimed_key2="$(python3 -c 'import json,sys; print(json.loads(sys.stdin.read()).get("licenseKey",""))' <<<"$claim_resp2")"
if [[ "$claimed_key2" != "$claimed_key" ]]; then
  echo "payment claim not idempotent: key1=$claimed_key key2=$claimed_key2" >&2
  exit 1
fi

echo "[smoke] remote via proxy ok"
echo "[smoke] base_url=$BASE_URL"
echo "[smoke] proxy=$PROXY_URL"
echo "[smoke] customer_id=$customer_id"
echo "[smoke] license_key_last4=****${LICENSE_KEY: -4}"
echo "[smoke] claimed_license_key_last4=****${claimed_key: -4}"
