# Staging only: independent machine; never deploy this image on Amvera.
FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends nginx ca-certificates openssl \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /etc/nginx/hm-edge /etc/hm-edge/tls /opt/hm/edge/qr-root /opt/hm/scripts
WORKDIR /opt/hm
COPY scripts/reserve-qr-redirect.cjs scripts/
COPY edge/qr-root/decision.cjs edge/qr-root/stage-entrypoint.sh edge/qr-root/stage-nginx.conf edge/qr-root/stage-health.cjs edge/qr-root/
COPY edge/qr-root/primary.inc /etc/nginx/hm-edge/primary.inc
COPY edge/qr-root/nginx.conf /etc/nginx/hm-edge/server.conf
RUN sed -i 's/listen 443 ssl;/listen 8443 ssl;/' /etc/nginx/hm-edge/server.conf \
 && chmod 0555 /opt/hm/edge/qr-root/stage-entrypoint.sh
USER node
EXPOSE 8443
HEALTHCHECK --interval=30s --timeout=3s --start-period=15s --retries=3 CMD ["node","edge/qr-root/stage-health.cjs"]
ENTRYPOINT ["/opt/hm/edge/qr-root/stage-entrypoint.sh"]
