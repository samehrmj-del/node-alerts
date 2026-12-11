# Gate 1 histogram: control run means (pre-cost E[R]) vs the real strategy and the inverted signals.
import json, glob, os, matplotlib
matplotlib.use('Agg'); import matplotlib.pyplot as plt
S = json.load(open('data/gate1/gate1-summary.json'))['sets']
fig, ax = plt.subplots(2, 4, figsize=(18, 7.5))
for c, k in enumerate(S):
    for r, ctl in enumerate(['A', 'B']):
        reps = [json.load(open(f))['pre'] for f in glob.glob(f'data/gate1/{k}-{ctl}/rep-*.json')]
        a = ax[r][c]; a.hist(reps, bins=40, color='#9bb7d4', edgecolor='#5a7fa8')
        real, inv = S[k]['real']['pre'], S[k]['inverted']['pre']; v = S[k]['controls'][ctl]['realVsPre']
        a.axvline(real, color='#c0392b', lw=2.5, label=f"strategy {real:+.3f}R")
        a.axvline(inv, color='#27ae60', lw=2, ls='--', label=f"inverted {inv:+.3f}R")
        a.set_title(f"{k} vs control {ctl}\nΔ={v['diff']:+.3f}  CI95 [{v['ci'][0]:+.3f}, {v['ci'][1]:+.3f}]  pct {100*v['percentile']:.0f}%", fontsize=9.5)
        a.set_xlabel('pre-cost expectancy R per filled trade (1000 random runs)', fontsize=8); a.legend(fontsize=8)
fig.suptitle('Gate 1 (research-prereg-1), 2022-01..2026-12, config-v1 — diagnostic only (already-seen data). Gate = beat control B on BTC (both sources): FAIL', fontsize=11)
fig.tight_layout(); fig.savefig('../docs/gate1-random-baseline.png', dpi=110)
