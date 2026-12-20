#!/usr/bin/env bash
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
policy=$(cd "$here/.." && pwd)
fixtures=$(cd "$policy/../../../tests/fixtures/tailnet-policy" && pwd)

fails=0
count=0
while IFS=$'\t' read -r file stage expect code; do
  [ -n "$file" ] || continue
  count=$((count + 1))
  rc=0
  out=$("$policy/scripts/python.sh" "$policy/tools/evaluate.py" --access "$fixtures/$file" --stage "$stage" --today 2026-12-20 2>&1) || rc=$?
  if [ "$expect" = pass ]; then
    if [ "$rc" -eq 0 ]; then
      echo "PASS $file (stage $stage) is accepted"
    else
      echo "FAIL $file (stage $stage) should pass but exit $rc"
      printf '%s\n' "$out" | sed 's/^/     /'
      fails=$((fails + 1))
    fi
  else
    if [ "$rc" -eq 1 ] && grep -qF "[$code]" <<<"$out"; then
      echo "PASS $file (stage $stage) is rejected with [$code]"
    else
      echo "FAIL $file (stage $stage) should fail with [$code] but exit $rc"
      printf '%s\n' "$out" | sed 's/^/     /'
      fails=$((fails + 1))
    fi
  fi
done <"$fixtures/expected.tsv"

echo "fixtures: $count cases, $fails failure(s)"
[ "$fails" -eq 0 ]
