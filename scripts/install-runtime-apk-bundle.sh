#!/bin/sh
# Install only original Alpine-signed .apk packages from a verified archive.
# Intended for a clean, matching Node/Alpine image, not a running server.
set -eu
bundle="$1"
test "$(cat "$bundle/architecture")" = "$(apk --print-arch)"
test "$(cat "$bundle/alpine-release")" = "$(cat /etc/alpine-release)"
apk --no-network --repositories-file /dev/null add "$bundle"/*.apk
mkdir -p /usr/local/share/ca-certificates
for file in russian_trusted_root_ca.crt russian_trusted_sub_ca.crt; do
    cp "$bundle/$file" "/usr/local/share/ca-certificates/$file"
done
openssl x509 -in /usr/local/share/ca-certificates/russian_trusted_root_ca.crt -noout -subject | grep -F 'Russian Trusted Root CA'
openssl x509 -in /usr/local/share/ca-certificates/russian_trusted_sub_ca.crt -noout -subject | grep -F 'Russian Trusted Sub CA'
update-ca-certificates
test -s /etc/ssl/certs/ca-certificates.crt
command -v curl
command -v cwebp
node -e 'const {DatabaseSync}=require("node:sqlite");const d=new DatabaseSync(":memory:");if(d.prepare("SELECT 1 n").get().n!==1)process.exit(1);d.close()'
convert -size 10x10 xc:red /tmp/hm-runtime-check.jpg
convert /tmp/hm-runtime-check.jpg -resize 5x5 /tmp/hm-runtime-check.webp
test "$(identify -format '%m %wx%h' /tmp/hm-runtime-check.webp)" = 'WEBP 5x5'
rm -f /tmp/hm-runtime-check.jpg /tmp/hm-runtime-check.webp
