#!/usr/bin/env python3
"""Fetch the OFFICIAL release schedules (DECISIONS.md A9) and write data/news/official-schedules.json.
Only these pages are used — no third-party calendars, no guessing:
  CPI  https://www.bls.gov/schedule/news_release/cpi.htm
  PPI  https://www.bls.gov/schedule/news_release/ppi.htm
  NFP  https://www.bls.gov/schedule/news_release/empsit.htm   (Employment Situation)
  FOMC https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm
Each event keeps its source_url and retrieved_at (UTC). A page that cannot be fetched or parsed is recorded under
"missing" with the reason; nothing is filled in for it.
A16: BLS asks automated clients to identify themselves in the User-Agent. The contact text is read ONLY from the env
BLS_CONTACT (never from code/config/docs/output). Unset → one request with the plain UA; a 403 is recorded as missing
(no guessing, no fallback UA). The UA text is never written to the output file.
Usage: python3 scripts/fetch-news-official.py [year ...]   (default: 2027; Dec of the previous year is kept too)"""
import json, os, re, sys, html, datetime as dt, urllib.request
YEARS = [int(y) for y in sys.argv[1:]] or [2027]
BLS = {'CPI': 'https://www.bls.gov/schedule/news_release/cpi.htm', 'PPI': 'https://www.bls.gov/schedule/news_release/ppi.htm',
       'NFP': 'https://www.bls.gov/schedule/news_release/empsit.htm'}
FOMC_URL = 'https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm'
PLAIN_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'
def ua_for(url):
    contact = os.environ.get('BLS_CONTACT', '').strip()
    return contact if (contact and 'bls.gov' in url) else PLAIN_UA
MON = {m: i + 1 for i, m in enumerate(['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'])}
now_iso = lambda: dt.datetime.now(dt.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')

def get(url):
    ua = ua_for(url); which = 'BLS_CONTACT UA' if ua != PLAIN_UA else 'plain UA'
    try:
        req = urllib.request.Request(url, headers={'User-Agent': ua, 'Accept': 'text/html', 'Accept-Language': 'en-US,en;q=0.9'})
        with urllib.request.urlopen(req, timeout=40) as r:
            return r.read().decode('utf-8-sig', 'ignore'), now_iso(), None
    except Exception as e:
        hint = ' (set env BLS_CONTACT to identify this client to BLS)' if '403' in str(e) and which == 'plain UA' and 'bls.gov' in url else ''
        return None, now_iso(), f'{which}: {e}{hint}'

def text(h): return html.unescape(re.sub(r'\s+', ' ', re.sub(r'<[^>]+>', ' ', h)))

events, missing, pages = [], [], {}
for kind, url in BLS.items():
    h, at, err = get(url)
    pages[kind] = dict(url=url, retrieved_at=at, ok=h is not None, error=err)
    if h is None: missing.append(dict(kind=kind, years=YEARS, reason=f'fetch failed: {err}', source_url=url)); continue
    rows = re.findall(r'([A-Z][a-z]+ \d{4}) ([A-Z][a-z]{2})[a-z]*\.? (\d{1,2}), (\d{4}) (\d{2}):(\d{2}) (AM|PM)', text(h))
    got = {}
    for ref, mon, d, y, hh, mm, ap in rows:
        y = int(y)
        if y not in YEARS and not (y + 1 in YEARS and MON[mon.lower()] == 12): continue
        h24 = int(hh) % 12 + (12 if ap == 'PM' else 0)
        date = f'{y}-{MON[mon.lower()]:02d}-{int(d):02d}'
        events.append(dict(kind=kind, date_et=date, time_et=f'{h24:02d}:{mm}', reference_month=ref, source_url=url, retrieved_at=at))
        got.setdefault(y, 0); got[y] += 1
    for y in YEARS:
        if got.get(y, 0) < 12: missing.append(dict(kind=kind, years=[y], reason=f'official page lists {got.get(y, 0)} releases dated {y} (expected 12) — rest not published yet', source_url=url))

h, at, err = get(FOMC_URL)
pages['FOMC'] = dict(url=FOMC_URL, retrieved_at=at, ok=h is not None, error=err)
if h is None: missing.append(dict(kind='FOMC', years=YEARS, reason=f'fetch failed: {err}', source_url=FOMC_URL))
else:
    t = text(h)
    for y in YEARS:
        i = t.find(f'{y} FOMC Meetings')
        if i < 0: missing.append(dict(kind='FOMC', years=[y], reason='no "%d FOMC Meetings" section on the official page' % y, source_url=FOMC_URL)); continue
        j = t.find('FOMC Meetings', i + 20); seg = t[i:j if j > 0 else i + 3000]
        seg = seg.split('Note:')[0]
        n = 0
        for mon, d1, mon2, d2 in re.findall(r'(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2})\s*-\s*(?:(January|February|March|April|May|June|July|August|September|October|November|December)\s+)?(\d{1,2})', seg):
            m = MON[(mon2 or mon)[:3].lower()]
            date = f'{y}-{m:02d}-{int(d2):02d}'
            events.append(dict(kind='FOMC', date_et=date, time_et='14:00', meeting=f'{mon} {d1}-{(mon2 + " ") if mon2 else ""}{d2}', source_url=FOMC_URL, retrieved_at=at,
                               note='date_et = decision announcement day (day 2 of the two-day meeting); statement 14:00 ET; press conference 14:30 ET (practice since 2019, time not on this page)',
                               confirmed=False))
            n += 1
        if n < 8: missing.append(dict(kind='FOMC', years=[y], reason=f'only {n} meetings parsed', source_url=FOMC_URL))
        m = re.search(r'Last Update: ([A-Za-z]+ \d{1,2}, \d{4})', t)
        pages['FOMC']['page_last_update'] = m.group(1) if m else None

out = dict(version=1, years=YEARS, generated_at=now_iso(), pages=pages, missing=missing,
           events=sorted(events, key=lambda e: (e['date_et'], e['kind'])))
p = os.path.join(os.path.dirname(__file__), '..', 'data', 'news', 'official-schedules.json')
json.dump(out, open(p, 'w'), indent=1, ensure_ascii=False)
from collections import Counter
print(json.dumps(dict(counts=Counter(e['kind'] + ':' + e['date_et'][:4] for e in events), missing=missing, pages=pages), indent=1))
