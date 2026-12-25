#!/bin/sh
# Run only in CI. No application files or secrets enter the bundle.
set -eu
archive="$(realpath -m "$1")"
base="$(sed -n 's/^FROM \(node:[^ ]*@sha256:[a-f0-9]*\) AS runtime-dependencies$/\1/p' Dockerfile)"
test -n "$base"
bundle="$(mktemp -d)"
trap 'rm -rf "$bundle"' EXIT
# Keep the package list in sync with Dockerfile; fail if it changes.
expected='imagemagick ca-certificates openssl curl font-dejavu libjpeg-turbo jpeg libwebp libwebp-tools'
actual="$(sed -n '/if apk add --no-cache /{s/.*if apk add --no-cache //;s/ *\\$//;p;n;s/^ *//;s/; then.*//;p;}' Dockerfile | paste -sd ' ' -)"
test "$actual" = "$expected"
docker run --rm --entrypoint sh -v "$bundle:/bundle" "$base" -ec '
  apk --no-cache fetch --recursive --output /bundle "$@"
  apk --print-arch > /bundle/architecture
  cat /etc/alpine-release > /bundle/alpine-release
' sh $expected
curl --fail --silent --show-error --location --retry 4 --max-time 60 \
 https://gu-st.ru/content/lending/russian_trusted_root_ca_pem.crt --output "$bundle/russian_trusted_root_ca.crt"
curl --fail --silent --show-error --location --retry 4 --max-time 60 \
 https://gu-st.ru/content/lending/russian_trusted_sub_ca_pem.crt --output "$bundle/russian_trusted_sub_ca.crt"
# Test with network disabled and standard Alpine keys (no allow-untrusted).
docker run --rm --network none --entrypoint sh -v "$bundle:/bundle:ro" \
 -v "$(pwd)/scripts/install-runtime-apk-bundle.sh:/install.sh:ro" "$base" /install.sh /bundle
# This public artifact contains only signed packages, public certificates,
# and the platform metadata. It contains no application, DB or credentials.
tar -C "$bundle" -czf "$archive" -- .
sha256sum "$archive"
