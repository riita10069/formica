#!/bin/sh
# E2E の API の契約。起動した製品に、利用者のアプリと同じ HTTP で端から端まで問い合わせる。落ちた行で止まり、理由を書く。
# 使い方: sh $FORMICA_PLAYBOOK/e2e/api-contract.sh <製品の base URL>
set -eu
base=${1:-http://127.0.0.1:${PORT:-3000}}
fail() { echo "FAIL: $*"; exit 1; }
status() { curl -s -o /tmp/contract-body -w '%{http_code}' -m 5 "$@"; }
[ "$(status "$base/healthz")" = 200 ] || fail "health is not 200"
[ "$(status -X POST -H 'content-type: application/json' -d '{"name":"","price":100}' "$base/api/products")" = 400 ] || fail "an empty name was accepted"
[ "$(status -X POST -H 'content-type: application/json' -d '{"name":"Socks","price":1.5}' "$base/api/products")" = 400 ] || fail "a price with a fraction of a yen was accepted"
[ "$(status -X POST -H 'content-type: application/json' -d '{"name":"Socks","price":800}' "$base/api/products")" = 201 ] || fail "a valid product was refused"
id=$(sed -n 's/.*"id":\([0-9]*\).*/\1/p' /tmp/contract-body)
[ "$(status "$base/api/products?q=SOCK")" = 200 ] && grep -q '"Socks"' /tmp/contract-body || fail "search does not ignore case"
[ "$(status -X POST -H 'content-type: application/json' -d "{\"productId\":$id,\"quantity\":100}" "$base/api/carts/contract/lines")" = 400 ] || fail "a quantity over 99 was accepted"
[ "$(status -X POST -H 'content-type: application/json' -d "{\"productId\":$id,\"quantity\":3}" "$base/api/carts/contract/lines")" = 201 ] || fail "adding to the cart failed"
grep -q '"total":2400' /tmp/contract-body || fail "the cart total is not 2400"
[ "$(status -X POST -H 'content-type: application/json' -d '{"card":"4242 4242 4242 0000"}' "$base/api/carts/contract/checkout")" = 201 ] || fail "checkout failed"
[ "$(status -X POST -H 'content-type: application/json' -d '{"card":"4242 4242 4242 0000"}' "$base/api/carts/contract/checkout")" = 400 ] || fail "an empty cart was charged"
echo "PASS: the API contract holds"
