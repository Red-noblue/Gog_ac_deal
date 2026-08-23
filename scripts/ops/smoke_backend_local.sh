#!/usr/bin/env bash
# Smoke test for the licensing backend using local `wrangler dev --local`.
#
# It exercises:
# - /health
# - admin grant-pro
# - slots view
# - bind + ticket signature verification
# - prevent same device in multiple slots
# - unbind keeps cooldown (doesn't reset/extend)
# - bind blocked during cooldown
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BACKEND_DIR="$ROOT_DIR/apps/backend"

PORT="${PORT:-8787}"
BASE_URL="http://127.0.0.1:${PORT}"

if [[ ! -f "$BACKEND_DIR/.dev.vars" ]]; then
  echo "Missing $BACKEND_DIR/.dev.vars" >&2
  echo "Run: bash scripts/ops/cf_rotate_backend_secrets.sh --no-sync --write-dev-vars" >&2
  exit 1
fi

# shellcheck disable=SC1090
set -a
source "$BACKEND_DIR/.dev.vars"
set +a

if [[ -z "${ADMIN_API_KEY:-}" || -z "${TICKET_PRIVATE_JWK:-}" ]]; then
  echo "Missing ADMIN_API_KEY or TICKET_PRIVATE_JWK in $BACKEND_DIR/.dev.vars" >&2
  exit 1
fi

(cd "$BACKEND_DIR" && npm exec -- wrangler d1 migrations apply gemini_public_links --local >/dev/null)

LOG_DIR="$ROOT_DIR/data/test-logs"
mkdir -p "$LOG_DIR"
STAMP="$(date -u +%Y%m%d-%H%M%S)"
LOG_FILE="$LOG_DIR/backend-dev-$STAMP.log"

(cd "$BACKEND_DIR" && npm exec -- wrangler dev --local --ip 127.0.0.1 --port "$PORT" >"$LOG_FILE" 2>&1) &
PID="$!"
cleanup() { kill "$PID" 2>/dev/null || true; }
trap cleanup EXIT

for _ in $(seq 1 60); do
  if curl -fsS "$BASE_URL/health" >/dev/null 2>&1; then
    break
  fi
  sleep 0.2
done
curl -fsS "$BASE_URL/health" >/dev/null 2>&1 || { echo "Backend failed to start, see log: $LOG_FILE" >&2; exit 1; }

LICENSE_KEY="$(python3 - <<'PY'
import secrets
print("TEST-" + secrets.token_hex(16))
PY
)"
export LICENSE_KEY

FP1="$(python3 - <<'PY'
import secrets
print("fp-" + secrets.token_hex(8))
PY
)"
export FP1

request_json() {
  local method="$1"
  local path="$2"
  local body="${3:-}"
  shift 3 || true
  local -a headers=("$@")

  local tmp_body
  tmp_body="$(mktemp)"
  local tmp_hdr
  tmp_hdr="$(mktemp)"
  local code
  if [[ -n "$body" ]]; then
    code="$(curl -sS -o "$tmp_body" -D "$tmp_hdr" -w '%{http_code}' -X "$method" "${headers[@]}" "$BASE_URL$path" --data "$body")"
  else
    code="$(curl -sS -o "$tmp_body" -D "$tmp_hdr" -w '%{http_code}' -X "$method" "${headers[@]}" "$BASE_URL$path")"
  fi
  printf '%s\n' "$code"
  cat "$tmp_body"
  rm -f "$tmp_body" "$tmp_hdr"
}

GRANT_BODY="$(python3 - <<'PY'
import json, os
print(json.dumps({"email":"smoke@test.local","licenseKey":os.environ["LICENSE_KEY"],"periodDays":365}))
PY
)"

grant_out="$(request_json POST /v1/admin/grant-pro "$GRANT_BODY" -H 'content-type: application/json' -H "x-admin-key: $ADMIN_API_KEY")"
grant_code="$(printf '%s\n' "$grant_out" | sed -n '1p')"
grant_body="$(printf '%s\n' "$grant_out" | sed -n '2,$p')"
if [[ "$grant_code" != "200" ]]; then
  echo "grant-pro failed (HTTP $grant_code): $grant_body" >&2
  exit 1
fi

customer_id="$(python3 -c 'import json,sys; print(json.loads(sys.stdin.read()).get("customerId",""))' <<<"$grant_body" 2>/dev/null || true)"
if [[ -z "$customer_id" ]]; then
  echo "grant-pro returned no customerId: $grant_body" >&2
  exit 1
fi

slots_out="$(request_json GET /v1/license/slots "" -H "x-license-key: $LICENSE_KEY")"
slots_code="$(printf '%s\n' "$slots_out" | sed -n '1p')"
slots_body="$(printf '%s\n' "$slots_out" | sed -n '2,$p')"
if [[ "$slots_code" != "200" ]]; then
  echo "slots failed (HTTP $slots_code): $slots_body" >&2
  exit 1
fi

BIND1_BODY="$(python3 - <<'PY'
import json, os
print(json.dumps({"slotNo":1,"fingerprint":os.environ["FP1"],"deviceName":"SmokeDevice","platform":"smoke"}))
PY
)"
bind1_out="$(request_json POST /v1/license/bind "$BIND1_BODY" -H 'content-type: application/json' -H "x-license-key: $LICENSE_KEY")"
bind1_code="$(printf '%s\n' "$bind1_out" | sed -n '1p')"
bind1_body="$(printf '%s\n' "$bind1_out" | sed -n '2,$p')"
if [[ "$bind1_code" != "200" ]]; then
  echo "bind failed (HTTP $bind1_code): $bind1_body" >&2
  exit 1
fi

ticket="$(python3 -c 'import json,sys; print(json.loads(sys.stdin.read()).get("ticket",""))' <<<"$bind1_body" 2>/dev/null || true)"
if [[ -z "$ticket" ]]; then
  echo "bind returned no ticket: $bind1_body" >&2
  exit 1
fi

TICKET="$ticket" node - <<'NODE'
const { webcrypto } = require("crypto");

function b64uToBuf(s) {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  const pad = s.length % 4 ? "=".repeat(4 - (s.length % 4)) : "";
  return Buffer.from(s + pad, "base64");
}

async function main() {
  const ticket = process.env.TICKET;
  const priv = JSON.parse(process.env.TICKET_PRIVATE_JWK);
  const pub = { ...priv };
  delete pub.d;
  pub.key_ops = ["verify"];

  const parts = ticket.split(".");
  if (parts.length !== 3) throw new Error("invalid JWS compact");
  const signingInput = `${parts[0]}.${parts[1]}`;
  const sig = b64uToBuf(parts[2]);

  const key = await webcrypto.subtle.importKey("jwk", pub, { name: "ECDSA", namedCurve: "P-256" }, true, ["verify"]);
  const ok = await webcrypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, sig, Buffer.from(signingInput));
  if (!ok) throw new Error("ticket signature verify failed");

  const payload = JSON.parse(b64uToBuf(parts[1]).toString("utf8"));
  if (payload.plan !== "pro") throw new Error("unexpected plan in ticket");
}

main().catch((e) => {
  console.error(String(e && e.message ? e.message : e));
  process.exit(1);
});
NODE

# Same device cannot bind to another slot.
BIND2_BODY="$(python3 - <<'PY'
import json, os
print(json.dumps({"slotNo":2,"fingerprint":os.environ["FP1"],"deviceName":"SmokeDevice","platform":"smoke"}))
PY
)"
bind2_out="$(request_json POST /v1/license/bind "$BIND2_BODY" -H 'content-type: application/json' -H "x-license-key: $LICENSE_KEY")"
bind2_code="$(printf '%s\n' "$bind2_out" | sed -n '1p')"
if [[ "$bind2_code" != "409" ]]; then
  bind2_body="$(printf '%s\n' "$bind2_out" | sed -n '2,$p')"
  echo "expected bind slot2 to fail with 409, got $bind2_code: $bind2_body" >&2
  exit 1
fi

UNBIND_BODY='{"slotNo":1}'
unbind_out="$(request_json POST /v1/license/unbind "$UNBIND_BODY" -H 'content-type: application/json' -H "x-license-key: $LICENSE_KEY")"
unbind_code="$(printf '%s\n' "$unbind_out" | sed -n '1p')"
unbind_body="$(printf '%s\n' "$unbind_out" | sed -n '2,$p')"
if [[ "$unbind_code" != "200" ]]; then
  echo "unbind failed (HTTP $unbind_code): $unbind_body" >&2
  exit 1
fi

next_change_after_unbind="$(python3 -c 'import json,sys; print(json.loads(sys.stdin.read()).get("nextChangeAt",""))' <<<"$unbind_body" 2>/dev/null || true)"
if [[ -z "$next_change_after_unbind" ]]; then
  echo "unbind returned empty nextChangeAt (unexpected): $unbind_body" >&2
  exit 1
fi

# Binding during cooldown should be blocked even after unbind.
FP2="$(python3 - <<'PY'
import secrets
print("fp-" + secrets.token_hex(8))
PY
)"
export FP2
BIND1_AGAIN_BODY="$(python3 - <<'PY'
import json, os
print(json.dumps({"slotNo":1,"fingerprint":os.environ["FP2"],"deviceName":"SmokeDevice2","platform":"smoke"}))
PY
)"
bind1_again_out="$(request_json POST /v1/license/bind "$BIND1_AGAIN_BODY" -H 'content-type: application/json' -H "x-license-key: $LICENSE_KEY")"
bind1_again_code="$(printf '%s\n' "$bind1_again_out" | sed -n '1p')"
if [[ "$bind1_again_code" != "429" ]]; then
  bind1_again_body="$(printf '%s\n' "$bind1_again_out" | sed -n '2,$p')"
  echo "expected bind during cooldown to fail with 429, got $bind1_again_code: $bind1_again_body" >&2
  exit 1
fi

echo "[smoke] ok"
echo "[smoke] base_url=$BASE_URL"
echo "[smoke] customer_id=$customer_id"
echo "[smoke] license_key_last4=****${LICENSE_KEY: -4}"
echo "[smoke] next_change_at_after_unbind=${next_change_after_unbind}"
echo "[smoke] log=$LOG_FILE"
