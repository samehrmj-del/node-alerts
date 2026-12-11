#!/usr/bin/env python3
"""Build data/news/usd-high-impact.json — high-impact USD events for the news veto (spec §7).
Sources (official, free; dates transcribed 2026-12-10 from the archive pages, see SOURCES):
  CPI, PPI, NFP release dates: BLS archived news releases (release date = date in the archive file name), 08:30 ET.
  FOMC: federalreserve.gov meeting calendars; statement/rate decision 14:00 ET on the last meeting day,
        press conference (Fed Chair) 14:30 ET (held after every meeting since 2019).
ET → UTC with the America/New_York DST rules (zoneinfo)."""
import json, datetime as dt
from zoneinfo import ZoneInfo
ET = ZoneInfo('America/New_York')
SOURCES = {
  'CPI': 'https://www.bls.gov/bls/news-release/cpi.htm',
  'PPI': 'https://www.bls.gov/bls/news-release/ppi.htm',
  'NFP': 'https://www.bls.gov/bls/news-release/empsit.htm',
  'FOMC': 'https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm (2021-2027) + fomchistorical2020.htm',
}
CPI = """2020: 01-14 02-13 03-11 04-10 05-12 06-10 07-14 08-12 09-11 10-13 11-12 12-10
2021: 01-13 02-10 03-10 04-13 05-12 06-10 07-13 08-11 09-14 10-13 11-10 12-10
2022: 01-12 02-10 03-10 04-12 05-11 06-10 07-13 08-10 09-13 10-13 11-10 12-13
2023: 01-12 02-14 03-14 04-12 05-10 06-13 07-12 08-10 09-13 10-12 11-14 12-12
2024: 01-11 02-13 03-12 04-10 05-15 06-12 07-11 08-14 09-11 10-10 11-13 12-11
2025: 01-15 02-12 03-12 04-10 05-13 06-11 07-15 08-12 09-11 10-24 12-18
2026: 01-13 02-13 03-11 04-10 05-12 06-10 07-14 08-12 09-11 10-14 11-10"""
PPI = """2020: 01-15 02-19 03-12 04-09 05-13 06-11 07-10 08-11 09-10 10-14 11-13 12-11
2021: 01-15 02-17 03-12 04-09 05-13 06-15 07-14 08-12 09-10 10-14 11-09 12-14
2022: 01-13 02-15 03-15 04-13 05-12 06-14 07-14 08-11 09-14 10-12 11-15 12-09
2023: 01-18 02-16 03-15 04-13 05-11 06-14 07-13 08-11 09-14 10-11 11-15 12-13
2024: 01-12 02-16 03-14 04-11 05-14 06-13 07-12 08-13 09-12 10-11 11-14 12-12
2025: 01-14 02-13 03-13 04-11 05-15 06-12 07-16 08-14 09-10 11-25
2026: 01-14 01-30 02-27 03-18 04-14 05-13 06-11 07-15 08-13 09-10 10-15 11-13"""
NFP = """2020: 01-10 02-07 03-06 04-03 05-08 06-05 07-02 08-07 09-04 10-02 11-06 12-04
2021: 01-08 02-05 03-05 04-02 05-07 06-04 07-02 08-06 09-03 10-08 11-05 12-03
2022: 01-07 02-04 03-04 04-01 05-06 06-03 07-08 08-05 09-02 10-07 11-04 12-02
2023: 01-06 02-03 03-10 04-07 05-05 06-02 07-07 08-04 09-01 10-06 11-03 12-08
2024: 01-05 02-02 03-08 04-05 05-03 06-07 07-05 08-02 09-06 10-04 11-01 12-06
2025: 01-10 02-07 03-07 04-04 05-02 06-06 07-03 08-01 09-05 11-20 12-16
2026: 01-09 02-11 03-06 04-03 05-08 06-05 07-02 08-07 09-04 10-02 11-06 12-04"""
# last day of each scheduled FOMC meeting (statement day)
FOMC = """2020: 01-29 04-29 06-10 07-29 09-16 11-05 12-16
2021: 01-27 03-17 04-28 06-16 07-28 09-22 11-03 12-15
2022: 01-26 03-16 05-04 06-15 07-27 09-21 11-02 12-14
2023: 02-01 03-22 05-03 06-14 07-26 09-20 11-01 12-13
2024: 01-31 03-20 05-01 06-12 07-31 09-18 11-07 12-18
2025: 01-29 03-19 05-07 06-18 07-30 09-17 10-29 12-10
2026: 01-28 03-18 04-29 06-17 07-29 09-16 10-28 12-09
2027: 01-27 03-17 04-28 06-09 07-28 09-15 10-27 11-17"""
# unscheduled 2020 actions (emergency cuts) — before the backtest period, kept for completeness
EXTRA = [('2020-03-03', 10, 0, 'FOMC Statement / Interest Rate Decision (unscheduled)'), ('2020-03-15', 17, 0, 'FOMC Statement / Interest Rate Decision (unscheduled)')]
def parse(block):
    for line in block.strip().splitlines():
        y, ds = line.split(':'); 
        for d in ds.split(): yield f'{y}-{d}'
def utc_ms(day, h, m):
    t = dt.datetime.fromisoformat(day).replace(hour=h, minute=m, tzinfo=ET)
    return int(t.astimezone(dt.timezone.utc).timestamp() * 1000)
ev = []
for d in parse(CPI): ev.append(dict(ts=utc_ms(d, 8, 30), currency='USD', impact='High', title='CPI m/m (BLS Consumer Price Index)', kind='CPI', date_et=d, time_et='08:30'))
for d in parse(PPI): ev.append(dict(ts=utc_ms(d, 8, 30), currency='USD', impact='High', title='PPI m/m (BLS Producer Price Index)', kind='PPI', date_et=d, time_et='08:30'))
for d in parse(NFP): ev.append(dict(ts=utc_ms(d, 8, 30), currency='USD', impact='High', title='NFP Non-Farm Payrolls (BLS Employment Situation)', kind='NFP', date_et=d, time_et='08:30'))
for d in parse(FOMC):
    ev.append(dict(ts=utc_ms(d, 14, 0), currency='USD', impact='High', title='FOMC Statement / Interest Rate Decision', kind='FOMC', date_et=d, time_et='14:00'))
    ev.append(dict(ts=utc_ms(d, 14, 30), currency='USD', impact='High', title='FOMC Press Conference (Fed Chair)', kind='FED_CHAIR', date_et=d, time_et='14:30'))
for d, h, m, t in EXTRA: ev.append(dict(ts=utc_ms(d, h, m), currency='USD', impact='High', title=t, kind='FOMC', date_et=d, time_et=f'{h:02d}:{m:02d}'))
# Official schedules fetched by scripts/fetch-news-official.py (A9): add events not already listed, attach provenance to all of them.
import os
OFF = os.path.join(os.path.dirname(__file__), '..', 'data', 'news', 'official-schedules.json')
official = json.load(open(OFF)) if os.path.exists(OFF) else None
TITLE = {'CPI': 'CPI m/m (BLS Consumer Price Index)', 'PPI': 'PPI m/m (BLS Producer Price Index)', 'NFP': 'NFP Non-Farm Payrolls (BLS Employment Situation)',
         'FOMC': 'FOMC Statement / Interest Rate Decision', 'FED_CHAIR': 'FOMC Press Conference (Fed Chair)'}
if official:
    idx = {(e['kind'], e['date_et']): e for e in ev}
    for o in official['events']:
        h, m = map(int, o['time_et'].split(':'))
        pairs = [(o['kind'], h, m)] + ([('FED_CHAIR', 14, 30)] if o['kind'] == 'FOMC' else [])
        for kind, hh, mm in pairs:
            e = idx.get((kind, o['date_et']))
            if e is None:
                e = dict(ts=utc_ms(o['date_et'], hh, mm), currency='USD', impact='High', title=TITLE[kind], kind=kind, date_et=o['date_et'], time_et=f'{hh:02d}:{mm:02d}')
                ev.append(e); idx[(kind, o['date_et'])] = e
            elif e['time_et'] != f'{hh:02d}:{mm:02d}': raise SystemExit(f'time mismatch {kind} {o["date_et"]}: {e["time_et"]} vs official {hh:02d}:{mm:02d}')
            e['source_url'] = o['source_url']; e['retrieved_at'] = o['retrieved_at']
            if kind == 'FED_CHAIR': e['time_note'] = '14:30 ET by practice since 2019 (not stated on the official calendar page)'
# A16: FOMC date = decision announcement day = day 2 of the two-day meeting (verified against the official meeting range);
# a scheduled FOMC date or the 14:30 ET press-conference time that the official source does not confirm is marked
# confirmed=False / status «تأییدنشده» (the Fed: "Each meeting date is tentative until confirmed at the meeting immediately
# preceding it"; the press-conference time is not on the calendar page). Past events (date_et before the build day) are history.
import re as _re
MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
def meeting_days(y, meeting):
    m = _re.fullmatch(r'([A-Za-z]+) (\d{1,2})-(?:([A-Za-z]+) )?(\d{1,2})', meeting)
    if not m: raise SystemExit(f'unparsable FOMC meeting range {meeting!r}')
    m1 = MONTHS.index(m.group(1)) + 1; m2 = MONTHS.index(m.group(3)) + 1 if m.group(3) else m1
    return dt.date(y, m1, int(m.group(2))), dt.date(y, m2, int(m.group(4)))
TODAY = dt.datetime.now(dt.timezone.utc).date().isoformat()
UNCONF = 'تأییدنشده'
if official:
    for o in official['events']:
        if o['kind'] != 'FOMC' or 'meeting' not in o: continue
        d1, d2 = meeting_days(int(o['date_et'][:4]), o['meeting'])
        if (d2 - d1).days != 1 or d2.isoformat() != o['date_et']:
            raise SystemExit(f"FOMC {o['meeting']}: recorded date {o['date_et']} is not day 2 of a two-day meeting ({d1}..{d2})")
        for kind in ('FOMC', 'FED_CHAIR'):
            e = idx[(kind, o['date_et'])]
            e['meeting'] = o['meeting']; e['decision_day'] = 2
            e['note'] = (f"date_et = decision announcement day = day 2 of the two-day meeting {o['meeting']} {o['date_et'][:4]} "
                         f"(verified against the official range; statement 14:00 ET)")
for e in ev:
    if e['kind'] in ('FOMC', 'FED_CHAIR') and e['date_et'] >= TODAY:
        e['confirmed'] = False; e['status'] = UNCONF
        e['unconfirmed_reason'] = ('meeting date tentative until confirmed at the preceding meeting (Fed calendar note)' if e['kind'] == 'FOMC'
                                   else 'meeting date tentative + 14:30 ET press-conference time by practice since 2019, not on the official calendar page')
ev.sort(key=lambda e: e['ts'])
for e in ev: e['utc'] = dt.datetime.fromtimestamp(e['ts']/1000, dt.timezone.utc).strftime('%Y-%m-%dT%H:%MZ')
last = lambda k: max(e['date_et'] for e in ev if e['kind'] == k)
if official:
    SOURCES = dict(SOURCES, official_schedules={k: v['url'] for k, v in official['pages'].items()})
out = dict(version=2 if official else 1, built=dt.datetime.now(dt.timezone.utc).strftime('%Y-%m-%d'), sources=SOURCES,
  official=dict(file='data/news/official-schedules.json', generated_at=official['generated_at'], pages=official['pages'], missing=official['missing']) if official else None,
  coverage=dict(CPI=f"2020-01 .. {last('CPI')} (Oct-2025 CPI not published: 2025 shutdown)", PPI=f"2020-01 .. {last('PPI')}", NFP=f"2020-01 .. {last('NFP')}",
    FOMC=f"2020 .. {last('FOMC')} scheduled meetings (each date tentative until confirmed at the preceding meeting)",
    not_covered='Fed Chair speeches other than FOMC press conferences (Jackson Hole, testimony); notation votes; events after the last archived release; non-USD events'),
  events=ev)
import os, sys
p = os.path.join(os.path.dirname(__file__), '..', 'data', 'news', 'usd-high-impact.json')
json.dump(out, open(p, 'w'), indent=1, ensure_ascii=False)
from collections import Counter
print(len(ev), Counter(e['kind'] for e in ev), ev[0]['utc'], ev[-1]['utc'])
