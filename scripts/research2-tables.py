#!/usr/bin/env python3
"""research-2: markdown tables (Persian labels) from data/research2/summary.json → stdout. Used to build docs/research-2-results.md."""
import json, math, sys, os
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
S = json.load(open(os.path.join(ROOT, 'data/research2/summary.json')))
def f(x, d=2):
    if x is None: return '—'
    if isinstance(x, float) and math.isnan(x): return '—'
    return f'{x:.{d}f}'
ok = lambda b: '✅ PASS' if b else '❌ FAIL'
for h, r in S['rows'].items():
    print(f'### {h}')
    if r['status'] != 'TESTED':
        print('**DROPPED** — ' + r.get('reason', 'داده کامل نیست') + '\n'); continue
    m, c = r['metrics'], r['criteria']
    ci = m.get('ci95') or [None, None]
    th = ' / '.join(f(x) for x in m['thirdsPF'])
    print('| شاخص | مقدار | معیار | نتیجه |\n|---|---|---|---|')
    print(f"| تعداد سیگنال (پرشده) | {m['signals']} ({m['filled']}) | ≥ ۳۰۰ | {ok(c['c1_signals_ge_300'])} |")
    print(f"| نرخ TP1 پیش از SL (وین‌ریت) | {f(100*m['tp1Rate'],1) if m['tp1Rate'] is not None else '—'}٪ | ≥ ۶۰٪ | {ok(c['c2_tp1_ge_60'])} |")
    print(f"| PF | {f(m['pf'])} | ≥ ۱٫۵ | {ok(c['c3_pf_ge_1_5'])} |")
    print(f"| امید R (CI ۹۵٪ بوت‌استرپ) | {f(m['expectancyR'],3)} [{f(ci[0],3)}، {f(ci[1],3)}] | ≥ +۰٫۲۵ و کران پایین > ۰ | {ok(c['c4_exp_ge_0_25_and_ciLow_gt_0'])} |")
    print(f"| بیشینه افت R / PF هر سوم | {f(m['maxDDR'])} / {th} | ≤ ۱۰ و هر سوم > ۱٫۲ | {ok(c['c5_dd_le_10_and_thirds_gt_1_2'])} |")
    print(f"| p در برابر کنترل (A / B → max) ؛ Holm | {f(r['pA'],4)} / {f(r['pB'],4)} → {f(r['p'],4)} ؛ {f(r['pHolm'],4)} | Holm < ۰٫۰۵ | {ok(c['c6_holm_p_lt_0_05'])} |")
    print(f"| میانگین R کنترل A / B | {f(r['ctlMeanA'],3)} / {f(r['ctlMeanB'],3)} | — | — |")
    print(f"| Holdout ۲۰۱۷–۲۰۲۱ | باز نشد | PF ≥ ۱٫۳، امید > ۰ | — |")
    print(f"| **حکم توسعه** | | همه | **{'PASS' if r['devPass'] else 'FAIL'}** |\n")
