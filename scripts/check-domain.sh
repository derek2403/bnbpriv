#!/bin/sh
# Checks that SNAP! answers on a domain's four hostnames (docs/SWITCH-DOMAIN.md):
#   scripts/check-domain.sh example.com
# Prints the HTTP status of each (and of the web app's price route); exits 1 if any but www (optional) fails.
set -u
domain="${1:-}"
if [ -z "$domain" ]; then
  echo "usage: $0 DOMAIN" >&2
  exit 2
fi
fail=0
check() {
  code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 20 "$1" 2>/dev/null) || code="000"
  case "$code" in
    2*) echo "ok    $code  $1" ;;
    *)
      if [ "${2:-}" = optional ]; then
        echo "warn  $code  $1 (optional)"
      else
        echo "FAIL  $code  $1"
        fail=1
      fi
      ;;
  esac
}
check "https://$domain/"
check "https://www.$domain/" optional
check "https://m.$domain/"
check "https://api.$domain/health"
check "https://$domain/api/quotes"
exit "$fail"
