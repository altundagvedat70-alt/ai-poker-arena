#!/usr/bin/env bash
# Issue (or renew) the Let's Encrypt certificate for poker.usesolvanta.com through the
# existing nginx's ACME webroot (HTTP-01). Requires DNS to point at this server first.
#   issue-cert.sh issue [email]   |   issue-cert.sh renew   (no email: registers without one)
set -euo pipefail
LE=/opt/telefonai-demo-factory-staging/letsencrypt
WWW=/opt/telefonai-demo-factory-staging/certbot-www
IMAGE=certbot/certbot:v4.2.0
case "${1:-}" in
  issue)
    if [ -n "${2:-}" ]; then CONTACT=(--email "$2" --no-eff-email); else CONTACT=(--register-unsafely-without-email); fi
    docker run --rm -v "$LE:/etc/letsencrypt" -v "$WWW:/var/www/certbot" "$IMAGE" certonly \
      --webroot -w /var/www/certbot -d poker.usesolvanta.com "${CONTACT[@]}" --agree-tos --non-interactive
    ;;
  renew)
    docker run --rm -v "$LE:/etc/letsencrypt" -v "$WWW:/var/www/certbot" "$IMAGE" renew --cert-name poker.usesolvanta.com --non-interactive
    docker exec telefonai-demo-factory-staging-nginx-1 nginx -s reload
    ;;
  *) echo "usage: issue-cert.sh issue [email] | renew"; exit 1 ;;
esac
