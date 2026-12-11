#!/usr/bin/env bash
# research-2 / H2-4 only: Binance USDⓈ-M BTCUSDT funding history (fapi, public) + open-interest metrics (data.binance.vision daily
# archives, SHA256-checked). Raw data → data/hist/futures/ (gitignored). Usage: scripts/research2-futures.sh 2024-11-01 2026-12-09
set -uo pipefail
FROM=${1:-2024-11-01}; TO=${2:-2026-12-09}
DIR=$(cd "$(dirname "$0")/.." && pwd)/data/hist/futures; mkdir -p "$DIR/metrics"
# funding: page through fapi/v1/fundingRate (limit 1000)
S=$(date -u -d "$FROM" +%s)000; E=$(date -u -d "$TO 23:59:59" +%s)999; OUT="$DIR/funding-BTCUSDT.jsonl"; : > "$OUT"
while [ "$S" -le "$E" ]; do
  J=$(curl -sf -m 30 "https://fapi.binance.com/fapi/v1/fundingRate?symbol=BTCUSDT&startTime=$S&endTime=$E&limit=1000") || { echo "FAIL funding $S"; break; }
  N=$(echo "$J" | python3 -c 'import sys,json; a=json.load(sys.stdin); [print(json.dumps(x)) for x in a]; sys.stderr.write(str(len(a)))' 2>/tmp/r2n >> "$OUT"; cat /tmp/r2n)
  [ "$N" -lt 1 ] && break
  LAST=$(tail -1 "$OUT" | python3 -c 'import sys,json; print(json.load(sys.stdin)["fundingTime"])'); S=$((LAST+1)); sleep 0.3
  [ "$N" -lt 1000 ] && break
done
echo "funding rows $(wc -l < "$OUT")"
d=$FROM
while [ "$(date -u -d "$d" +%s)" -le "$(date -u -d "$TO" +%s)" ]; do
  F="$DIR/metrics/BTCUSDT-metrics-$d.csv"
  if [ ! -s "$F" ]; then
    U=https://data.binance.vision/data/futures/um/daily/metrics/BTCUSDT/BTCUSDT-metrics-$d.zip; Z=/tmp/r2m.zip
    if curl -sf -m 60 -o $Z $U && curl -sf -m 30 -o $Z.CHECKSUM $U.CHECKSUM && [ "$(sha256sum $Z | cut -d' ' -f1)" = "$(cut -d' ' -f1 $Z.CHECKSUM)" ]; then unzip -p $Z > "$F"; else echo "MISSING metrics $d"; fi
  fi
  d=$(date -u -d "$d +1 day" +%Y-%m-%d)
done
echo "metrics files $(ls "$DIR/metrics" | wc -l)"
