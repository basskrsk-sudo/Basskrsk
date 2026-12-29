#!/bin/bash
# Bounded real HTTPS GET checks from the staging host. No DNS modification,
# redirect following, auth headers, real product IDs, orders or POST.
set -euo pipefail
domain=xn--80adktilqfjfx.xn--p1ai
pay=pay.$domain
point=/p/test-point/test-product
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
fail=0
probe() {
  local name=$1 uri=$2 code location
  if ! code=$(curl --silent --show-error --noproxy '*' --connect-timeout 4 --max-time 20 \
    --connect-to "$domain:443:127.0.0.1:8443" \
    --header 'Cache-Control: no-cache' --dump-header "$tmp/headers" \
    --output "$tmp/body" --write-out '%{http_code}' "https://$domain$uri"); then
    printf 'FAIL %s: TLS/transport\n' "$name"; fail=1; return
  fi
  location=$(awk 'tolower($1)=="location:" {sub(/^[^:]*:[ \t]*/,"");sub(/\r$/,"");print}' "$tmp/headers")
  local ok=0
  case "$name" in
    live) if [[ "$code" == 200 ]] && python3 -c 'import json,sys; assert json.load(open(sys.argv[1])).get("status")=="ok"' "$tmp/body" 2>/dev/null; then ok=1; fi ;;
    modern|legacy)
      if [[ "$code" == 200 && -z "$location" ]] || [[ "$code" == 302 && ( "$location" == "$point" || "$location" == "https://$domain$point" || "$location" == "https://$pay$point" ) ]]; then ok=1; fi ;;
    private) if [[ "$code" == 404 && -z "$location" ]]; then ok=1; fi ;;
  esac
  if [[ "$ok" == 1 ]]; then printf 'PASS %s: HTTP %s\n' "$name" "$code"; else printf 'FAIL %s: HTTP %s; unexpected response\n' "$name" "$code"; fail=1; fi
}
probe live /api/live
probe modern "$point"
probe legacy '/?ref=test-point&product=test-product'
probe private /_hm_primary_qr
if [[ "$fail" != 0 ]]; then echo 'Staging readiness not confirmed. Do not change public DNS.' >&2; exit 1; fi
echo 'Read-only staging checks passed. This is NOT authorization for a DNS cutover or real payment.'
