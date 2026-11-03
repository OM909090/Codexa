#!/usr/bin/env bash
# Assign every source file to exactly one audit domain (first match wins),
# then report gaps (unassigned) and check for overlaps.
set -uo pipefail
cd /home/om/Desktop/antigravity
source .audit/domains.sh

TARGETS=$(find src -type f \( -name '*.ts' -o -name '*.tsx' \) | sort)

declare -A ASSIGN COUNT
for f in $TARGETS; do
  hit=""
  for d in D01 D02 D03 D04 D05 D06 D07 D08 D09 D10 D11 D12 D13 D14 D15 D16 D17 D18 D19 D20 D21 D22 D23 D24 D25 D26 D27 D28 D29 D30; do
    pat="${!d}"
    for p in $pat; do
      case "$f" in
        $p) hit="$d"; break 2 ;;
      esac
    done
  done
  if [ -n "$hit" ]; then
    ASSIGN["$f"]="$hit"
    COUNT["$hit"]=$(( ${COUNT["$hit"]:-0} + 1 ))
  fi
done

echo "=== DOMAIN FILE COUNTS ==="
total=0
for d in D01 D02 D03 D04 D05 D06 D07 D08 D09 D10 D11 D12 D13 D14 D15 D16 D17 D18 D19 D20 D21 D22 D23 D24 D25 D26 D27 D28 D29 D30; do
  n=${COUNT["$d"]:-0}
  total=$((total+n))
  printf "%s: %4d files\n" "$d" "$n"
done
echo "TOTAL ASSIGNED: $total / $(echo "$TARGETS" | wc -l)"

echo
echo "=== GAPS (unassigned files) ==="
gaps=0
for f in $TARGETS; do
  if [ -z "${ASSIGN["$f"]:-}" ]; then echo "  $f"; gaps=$((gaps+1)); fi
done
[ "$gaps" -eq 0 ] && echo "  (none)"
echo "GAP TOTAL: $gaps"

echo
echo "=== ASSIGNMENT MAP (domain -> files) ==="
for d in D01 D02 D03 D04 D05 D06 D07 D08 D09 D10 D11 D12 D13 D14 D15 D16 D17 D18 D19 D20 D21 D22 D23 D24 D25 D26 D27 D28 D29 D30; do
  echo "--- $d ---"
  for f in $TARGETS; do
    [ "${ASSIGN["$f"]:-}" = "$d" ] && echo "  $f"
  done
done
