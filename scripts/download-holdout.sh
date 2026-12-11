#!/usr/bin/env bash
# Research pre-registration 1: download BTCUSDT 2017-08..2021-12 Binance monthly archives (15m + 1m) as RAW zips,
# verify against Binance's .CHECKSUM, write holdout-manifest.sha256. Files are NOT decompressed or read here.
set -uo pipefail
DIR=$(cd "$(dirname "$0")/.." && pwd); OUT=$DIR/data/holdout/BTCUSDT; BASE=https://data.binance.vision/data/spot/monthly/klines/BTCUSDT
TF=${1:-15m}; START=${2:-2017-08}; END=${3:-2021-12}
mkdir -p "$OUT/$TF"; M=$START
while [[ "$M" < "$END" || "$M" == "$END" ]]; do
  F="BTCUSDT-$TF-$M.zip"; Z="$OUT/$TF/$F"
  if [ ! -s "$Z" ] || [ ! -s "$Z.CHECKSUM" ] || [ "$(sha256sum "$Z" | cut -d' ' -f1)" != "$(cut -d' ' -f1 "$Z.CHECKSUM")" ]; then
    ok=0; for t in 1 2; do
      curl -sfL -m 120 -o "$Z" "$BASE/$TF/$F" && curl -sfL -m 30 -o "$Z.CHECKSUM" "$BASE/$TF/$F.CHECKSUM" \
        && [ "$(sha256sum "$Z" | cut -d' ' -f1)" = "$(cut -d' ' -f1 "$Z.CHECKSUM")" ] && { ok=1; break; }; sleep 3; done
    [ $ok = 1 ] && echo "ok $F" || echo "FAIL $F"
  fi
  M=$(date -u -d "$M-01 +1 month" +%Y-%m)
done
