#!/usr/bin/env bash
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=lib.sh
. "$here/lib.sh"

if [ -n "${QUOTE_VARS_JSON:-}" ]; then
  vars=$(cat "$QUOTE_VARS_JSON")
else
  vars=$(echo 'jsonencode({plan_code = var.plan_code, duration = var.duration, pricing_mode = var.pricing_mode, datacenter = var.datacenter, os = var.os, plan_options = var.plan_options})' |
    terraform -chdir="$infra" console -no-color | jq 'fromjson')
fi

subsidiary=$("$ovh" get /me | jq -r .ovhSubsidiary)
cart=$("$ovh" post /order/cart "$(jq -nc --arg s "$subsidiary" '{ovhSubsidiary: $s}')" | jq -r .cartId)
"$ovh" post "/order/cart/$cart/assign" >/dev/null

item=$("$ovh" post "/order/cart/$cart/vps" "$(jq -c '{planCode: .plan_code, duration: .duration, pricingMode: .pricing_mode, quantity: 1}' <<<"$vars")" | jq -r .itemId)
for label in vps_datacenter vps_os; do
  value=$(jq -r --arg l "$label" 'if $l == "vps_datacenter" then .datacenter else .os end' <<<"$vars")
  "$ovh" post "/order/cart/$cart/item/$item/configuration" "$(jq -nc --arg l "$label" --arg v "$value" '{label: $l, value: $v}')" >/dev/null
done

while IFS= read -r option; do
  "$ovh" post "/order/cart/$cart/vps/options" "$(jq -c --argjson item "$item" --argjson p "$vars" '{itemId: $item, planCode: .plan_code, duration: (.duration // $p.duration), pricingMode: (.pricing_mode // $p.pricing_mode), quantity: 1}' <<<"$option")" >/dev/null
done < <(jq -c '.plan_options[]?' <<<"$vars")

summary=$("$ovh" get "/order/cart/$cart/checkout")

jq -r --argjson v "$vars" '
  "Order preview: \($v.plan_code) in \($v.datacenter), \($v.os), \($v.duration)",
  (.details[] | select(.totalPrice.value != 0) | "  \(.description): \(.totalPrice.text)"),
  "  list price \(.prices.originalWithoutTax.text), reductions \(.prices.reduction.text)",
  "  total \(.prices.withTax.text) (tax \(.prices.tax.text))"
' <<<"$summary"
echo "Nothing was ordered. The preview cart expires on its own."
