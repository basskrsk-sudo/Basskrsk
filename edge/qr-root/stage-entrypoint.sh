#!/bin/bash
set -euo pipefail
for f in /etc/hm-edge/tls/fullchain.pem /etc/hm-edge/tls/privkey.pem; do
  if [[ ! -s "$f" || ! -r "$f" ]]; then
    echo "Missing or unreadable mounted TLS file: $f" >&2
    exit 1
  fi
done
# No private keys printed, copied to the image, or obtained from cloud APIs.
nginx -e stderr -t -c /opt/hm/edge/qr-root/stage-nginx.conf
node /opt/hm/edge/qr-root/decision.cjs &
sidecar=$!
nginx -e stderr -c /opt/hm/edge/qr-root/stage-nginx.conf -g 'daemon off;' &
proxy=$!
cleanup() {
  trap - TERM INT EXIT
  kill -TERM "$sidecar" "$proxy" 2>/dev/null || true
  wait "$sidecar" "$proxy" 2>/dev/null || true
}
trap 'cleanup; exit 0' TERM INT
trap cleanup EXIT
# An exit of either service stops this staging instance; no hidden restart.
set +e
wait -n "$sidecar" "$proxy"
set -e
exit 1
