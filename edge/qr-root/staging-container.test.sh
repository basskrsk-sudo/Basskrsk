#!/bin/bash
# Isolated container startup and TLS boundary test. No production network.
set -euo pipefail
tmp=$(mktemp -d)
name="hm-edge-test-$$"
cleanup() {
 docker rm -f "$name" >/dev/null 2>&1 || true
 sudo rm -rf "$tmp"
}
trap cleanup EXIT
mkdir "$tmp/tls"
domain=xn--80adktilqfjfx.xn--p1ai
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=$domain" \
 -addext "subjectAltName=DNS:$domain" -keyout "$tmp/tls/privkey.pem" -out "$tmp/tls/fullchain.pem" >/dev/null 2>&1
sudo chown -R 1000:1000 "$tmp/tls"
sudo chmod 700 "$tmp/tls"
# The runner cannot expand a glob inside the UID-1000-only directory.
sudo chmod 600 "$tmp/tls/privkey.pem" "$tmp/tls/fullchain.pem"
docker build -t hm-qr-edge:ci -f edge/qr-root/Dockerfile .
docker run -d --name "$name" --network none \
 --add-host tajga-basskrsk.msk1.amvera.tech:127.0.0.1 \
 --read-only --tmpfs /tmp:rw,noexec,nosuid,size=128m,mode=1777 --cap-drop ALL \
 --security-opt no-new-privileges --pids-limit 64 --memory 256m \
 --mount "type=bind,source=$tmp/tls,target=/etc/hm-edge/tls,readonly" hm-qr-edge:ci >/dev/null
ready=0
for i in $(seq 1 20); do
 if docker exec "$name" node edge/qr-root/stage-health.cjs >/dev/null 2>&1; then ready=1; break; fi
 sleep 1
done
if [[ "$ready" != 1 ]]; then docker logs "$name"; exit 1; fi
docker exec "$name" node -e '
 const https=require("node:https"),fs=require("node:fs");
 const host="xn--80adktilqfjfx.xn--p1ai";
 const req=https.get({hostname:"127.0.0.1",port:8443,servername:host,headers:{Host:host},
 path:"/_hm_primary_qr",ca:fs.readFileSync("/etc/hm-edge/tls/fullchain.pem"),timeout:2000},
 res=>{res.resume();if(res.statusCode!==404)process.exitCode=1;});
 req.on("error",()=>{process.exitCode=1;});req.on("timeout",()=>req.destroy(Error("timeout")));
'
docker stop -t 10 "$name" >/dev/null
[[ "$(docker inspect --format '{{.State.ExitCode}}' "$name")" == 0 ]]
echo 'Isolated staging container checks passed.'
