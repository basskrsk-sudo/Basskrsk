# Included only in the primary forwarding locations.
# Preserve the original URI and query through internal redirects.
proxy_pass https://hm_primary$request_uri;
proxy_ssl_server_name on;
proxy_ssl_name tajga-basskrsk.msk1.amvera.tech;
proxy_ssl_verify on;
proxy_ssl_trusted_certificate /etc/ssl/certs/ca-certificates.crt;
proxy_set_header Host xn--80adktilqfjfx.xn--p1ai;
proxy_set_header X-Forwarded-Host xn--80adktilqfjfx.xn--p1ai;
proxy_set_header X-Forwarded-Proto https;
proxy_set_header X-Forwarded-For $remote_addr;
proxy_set_header X-Real-IP $remote_addr;
proxy_set_header Forwarded "";
proxy_set_header X-HM-Original-Uri "";
proxy_set_header X-HM-Original-Method "";
proxy_set_header X-HM-Phase "";
proxy_http_version 1.1;
proxy_set_header Connection "";
proxy_request_buffering off;
proxy_buffering off;
# Do not replay a payment or other write, even on an upstream error.
proxy_next_upstream off;
proxy_redirect off;
proxy_ignore_headers X-Accel-Redirect;
proxy_connect_timeout 5s;
proxy_read_timeout 120s;
proxy_send_timeout 120s;
