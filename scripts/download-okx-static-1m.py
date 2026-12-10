#!/usr/bin/env python3
"""OKX monthly 1m candle files (free, no key):
  https://static.okx.com/cdn/okex/traderecords/candlesticks/monthly/YYYYMM/<INST>-candlesticks-YYYY-MM.zip
Their month is UTC+8 (a file starts at the previous day 16:00 UTC). Consecutive files are merged and rows re-bucketed by
UTC month into data/1m-alt/OKX_<SYM>/<YYYY-MM>.csv.gz (ts,o,h,l,c,v; v = base volume; confirm=1 rows only).
UTC months that already exist (e.g. fetched via the REST API) are kept. Up to 3 tries per file, then the month is reported as FAIL.
usage: scripts/download-okx-static-1m.py BTC-USDT BTCUSDT 2021-11 2026-09"""
import sys, os, io, gzip, zipfile, time, urllib.request, datetime as dt, collections
inst, sym, frm, to = sys.argv[1:5]
d = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'data', '1m-alt', f'OKX_{sym}')
os.makedirs(d, exist_ok=True)
def months(a, b):
    y, m = map(int, a.split('-'))
    while f'{y:04d}-{m:02d}' <= b:
        yield f'{y:04d}-{m:02d}'; m += 1
        if m == 13: y, m = y + 1, 1
rows = {}
for ym in months(frm, to):
    url = f'https://static.okx.com/cdn/okex/traderecords/candlesticks/monthly/{ym.replace("-", "")}/{inst}-candlesticks-{ym}.zip'
    data = None
    for t in range(3):
        try:
            data = urllib.request.urlopen(url, timeout=120).read(); break
        except Exception as e:
            print('retry', ym, e, flush=True); time.sleep(3)
    if data is None: print('FAIL', ym, flush=True); continue
    z = zipfile.ZipFile(io.BytesIO(data)); n = 0
    for name in z.namelist():
        for line in z.read(name).decode().splitlines()[1:]:
            p = line.split(',')
            if p[9].strip() != '1': continue
            ts = int(p[8]); rows[ts] = f'{ts},{float(p[1])},{float(p[2])},{float(p[3])},{float(p[4])},{float(p[5])}'; n += 1
    print('ok', ym, n, flush=True)
by = collections.defaultdict(list)
for ts in sorted(rows):
    by[dt.datetime.fromtimestamp(ts / 1000, dt.timezone.utc).strftime('%Y-%m')].append(rows[ts])
for ym, rs in sorted(by.items()):
    out = os.path.join(d, f'{ym}.csv.gz')
    if os.path.exists(out) and os.path.getsize(out) > 0: print('keep existing', ym); continue
    with gzip.open(out, 'wt') as f: f.write('\n'.join(rs))
    print('wrote', ym, len(rs), flush=True)
