#!/usr/bin/env bash
# Download Binance spot 1m klines from data.binance.vision archives (monthly zips for full months,
# daily zips for the current month), verify SHA256, normalize timestamps to ms, store as gzipped CSV:
#   data/1m/<SYM>/<YYYY-MM>.csv.gz   columns: ts,o,h,l,c,v   (ts = open time, UTC ms)
# NOT stored in the database (decision 2026-12-10). Usage: scripts/download-1m.sh 24 BTCUSDT PAXGUSDT
set -euo pipefail
MONTHS=${1:-24}; shift || true; SYMS=${@:-BTCUSDT PAXGUSDT}
BASE=https://data.binance.vision/data/spot
DIR=$(cd "$(dirname "$0")/.." && pwd)/data/1m; TMP=$(mktemp -d)
fetch() { # url dest ; 2 tries, checksum verified
  for t in 1 2; do
    if curl -sfL -m 120 -o "$2" "$1" && curl -sfL -m 30 -o "$2.CHECKSUM" "$1.CHECKSUM" \
       && [ "$(sha256sum "$2" | cut -d' ' -f1)" = "$(cut -d' ' -f1 "$2.CHECKSUM")" ]; then return 0; fi
    sleep 3
  done; return 1
}
norm() { # zip -> csv rows ts,o,h,l,c,v with ms timestamps (2025+ archives use microseconds)
  unzip -p "$1" | awk -F, 'NR==1 && $1 !~ /^[0-9]/ {next} {ts=$1; if (length(ts)>13) ts=substr(ts,1,13); print ts","$2","$3","$4","$5","$6}'
}
for SYM in $SYMS; do
  mkdir -p "$DIR/$SYM"
  for i in $(seq "$MONTHS" -1 1); do
    M=$(date -u -d "$(date -u +%Y-%m-01) -$i month" +%Y-%m)
    OUT="$DIR/$SYM/$M.csv.gz"; [ -s "$OUT" ] && continue
    Z="$TMP/$SYM-1m-$M.zip"
    if fetch "$BASE/monthly/klines/$SYM/1m/$SYM-1m-$M.zip" "$Z"; then norm "$Z" | gzip -9 > "$OUT"; echo "ok $SYM $M"
    else echo "FAIL $SYM $M"; fi
  done
  # current month: daily archives up to yesterday (UTC), merged into one file, rebuilt every run
  CM=$(date -u +%Y-%m); OUT="$DIR/$SYM/$CM.csv.gz"; : > "$TMP/cur.csv"
  for d in $(seq 1 $(( $(date -u +%-d) - 1 ))); do
    D=$(printf "%s-%02d" "$CM" "$d"); Z="$TMP/$SYM-1m-$D.zip"
    if fetch "$BASE/daily/klines/$SYM/1m/$SYM-1m-$D.zip" "$Z"; then norm "$Z" >> "$TMP/cur.csv"; else echo "FAIL $SYM $D (daily not published yet?)"; fi
  done
  [ -s "$TMP/cur.csv" ] && gzip -9c "$TMP/cur.csv" > "$OUT" && echo "ok $SYM $CM (partial month)"
done
rm -rf "$TMP"
