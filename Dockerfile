# Fast Deploy: reusable dependencies without application code or data.
# Pin the upstream digest observed in the Amvera build log.
ARG HM_RUNTIME_BASE=runtime-offline
FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS runtime-dependencies
LABEL org.opencontainers.image.source="https://github.com/basskrsk-sudo/Basskrsk"

# One successful apk transaction instead of four separate invocations.
# Keep all formerly used codecs and dependencies; CI verifies JPEG -> WebP.
RUN set -eu; \
    installed=0; \
    for i in 1 2 3 4 5; do \
      if apk add --no-cache imagemagick ca-certificates openssl curl font-dejavu \
           libjpeg-turbo jpeg libwebp libwebp-tools; then \
        installed=1; break; \
      fi; \
      if [ "$i" -lt 5 ]; then sleep 5; fi; \
    done; \
    test "$installed" = 1; \
    curl --fail --silent --show-error --location --retry 4 \
      https://gu-st.ru/content/lending/russian_trusted_root_ca_pem.crt \
      --output /usr/local/share/ca-certificates/russian_trusted_root_ca.crt; \
    curl --fail --silent --show-error --location --retry 4 \
      https://gu-st.ru/content/lending/russian_trusted_sub_ca_pem.crt \
      --output /usr/local/share/ca-certificates/russian_trusted_sub_ca.crt; \
    openssl x509 -in /usr/local/share/ca-certificates/russian_trusted_root_ca.crt \
      -noout -subject | grep -F 'Russian Trusted Root CA'; \
    openssl x509 -in /usr/local/share/ca-certificates/russian_trusted_sub_ca.crt \
      -noout -subject | grep -F 'Russian Trusted Sub CA'; \
    update-ca-certificates; \
    convert -size 10x10 xc:red /tmp/selftest.jpg; \
    convert /tmp/selftest.jpg -resize 5x5 /tmp/selftest-out.webp; \
    test "$(identify -format '%m %wx%h' /tmp/selftest-out.webp)" = 'WEBP 5x5'; \
    rm -f /tmp/selftest.jpg /tmp/selftest-out.webp

ENV NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt

# Fast Deploy: use the same verified Alpine-signed archive from the build
# context, not GitHub Releases. Bind mounts keep the archive and temporary
# installer out of every exported image layer. Verify the pinned SHA-256
# before extraction, and install with networking disabled.
# Rollback: set HM_RUNTIME_BASE=runtime-dependencies for the online path.
FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS runtime-offline
RUN --network=none \
    --mount=type=bind,source=vendor/runtime/hm-runtime-apks.tar.gz,target=/tmp/hm-runtime-apks.tar.gz,ro \
    --mount=type=bind,source=scripts/install-runtime-apk-bundle.sh,target=/tmp/hm-install-runtime-apks.sh,ro \
    set -eu; \
    printf '%s  %s\n' 'cb35e6960405fc90fa90f24e83b8995837116fed561a7a732f4d950c107f5fbd' /tmp/hm-runtime-apks.tar.gz | sha256sum -c -; \
    mkdir /tmp/hm-runtime-apks; \
    tar -xzf /tmp/hm-runtime-apks.tar.gz -C /tmp/hm-runtime-apks; \
    sh /tmp/hm-install-runtime-apks.sh /tmp/hm-runtime-apks; \
    rm -rf /tmp/hm-runtime-apks

ENV NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt

# Preserve the existing allowlisted inputs and all build checks. The
# intermediate application layers are not exported to Amvera's registry.
FROM $HM_RUNTIME_BASE AS application-build

WORKDIR /app

# Сам сервер и статические файлы сайта
COPY package.json ./
COPY backlog.json ./
COPY server ./server
COPY public ./public
# Shared pure MAX relay protocol is needed even when its pilot is disabled.
COPY cloud/club-max-delivery/protocol.cjs ./cloud/club-max-delivery/protocol.cjs
RUN node -e 'require("./server/cloud-club-max-delivery.cjs")'
# Recreate legacy #Uxxxx PDF URLs using symlinks, avoiding 12 duplicate copies.
COPY scripts/restore-doc-aliases.js ./scripts/restore-doc-aliases.js
# Shared reserve-payment validator is required by the server import route.
COPY scripts/reserve-event-journal.cjs ./scripts/reserve-event-journal.cjs
RUN node -e 'require("./server/reserve-order-import")'
# Fingerprint actual application inputs, not a possibly newer GitHub HEAD.
COPY Dockerfile ./Dockerfile
COPY scripts/release-fingerprint.cjs ./scripts/release-fingerprint.cjs
COPY scripts/install-runtime-apk-bundle.sh ./scripts/install-runtime-apk-bundle.sh
COPY scripts/reserve-club-max-ingress.cjs ./scripts/reserve-club-max-ingress.cjs
RUN node ./scripts/release-fingerprint.cjs > runtime-release.json
RUN node ./scripts/restore-doc-aliases.js

# Stamp every image with a unique build version and the GitHub HEAD at build time.
# Amvera may omit commit build args; query the linked public repository instead.
# Build remains operational if GitHub is temporarily unreachable.
ARG GIT_COMMIT=unknown
ARG AMVERA_GIT_COMMIT=unknown
RUN set -eu; \
    echo 'HvostMarket rollout: 20261221-club-photo-3000-redeploy-r1'; \
    COMMIT="${GIT_COMMIT}"; \
    if [ "$COMMIT" = "unknown" ]; then COMMIT="${AMVERA_GIT_COMMIT}"; fi; \
    if [ "$COMMIT" = "unknown" ]; then \
      COMMIT="$(curl --fail --silent --show-error --max-time 8 \
        -H 'Accept: application/vnd.github+json' \
        https://api.github.com/repos/basskrsk-sudo/Basskrsk/commits/main \
        | node -e "let s='';process.stdin.on('data',x=>s+=x).on('end',()=>{try{process.stdout.write(JSON.parse(s).sha||'unknown')}catch{process.stdout.write('unknown')}})" || echo unknown)"; \
    fi; \
    GIT_COMMIT="$COMMIT" node -e "const fs=require('fs'),crypto=require('crypto'),pkg=require('./package.json');const now=new Date(),stamp=now.toISOString().replace(/[-:]/g,'').slice(0,15).replace('T','.');const id=crypto.randomUUID();fs.writeFileSync('build-info.json',JSON.stringify({version:pkg.version+'+'+stamp,build_id:id,git_commit:process.env.GIT_COMMIT||'unknown',built_at:now.toISOString()}))"

# Export only the assembled application directory over the dependency stage.
# Preserve symlinks, generated release fingerprint, build-info and /data isolation.
FROM $HM_RUNTIME_BASE AS application
COPY --from=application-build /app/ /app/
WORKDIR /app

EXPOSE 80
ENV PORT=80

# ВАЖНО: база данных (SQLite) должна жить в постоянном хранилище Amvera,
# а не в /app — эта папка пересобирается заново при каждом деплое.
# На Amvera постоянное хранилище монтируется в /data по умолчанию.
ENV DATA_DIR=/data

CMD ["node", "server/server.js"]
