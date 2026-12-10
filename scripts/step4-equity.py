#!/usr/bin/env python3
"""Equity curve PNG for step 4 (docs/step4-equity.png): cumulative net R (after costs) by trade close time,
per asset × source, news veto on, config v1. Reads data/step4/bt-binance-news.json and bt-live-news.json."""
import json, os, datetime as dt
import matplotlib; matplotlib.use('Agg')
import matplotlib.pyplot as plt, matplotlib.dates as md
R = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')
cols = {'BTCUSDT@binance': '#f7931a', 'BTCUSDT@okx': '#7a4a00', 'PAXGUSDT@binance': '#c9a227', 'PAXGUSDT@kucoin': '#1f8a70'}
fig, (ax, ax2) = plt.subplots(2, 1, figsize=(13, 8.5), dpi=100, gridspec_kw={'height_ratios': [3, 1.3]}, sharex=True)
for tag in ['binance-news', 'live-news']:
    d = json.load(open(os.path.join(R, 'data', 'step4', f'bt-{tag}.json')))
    for k in d['per']:
        a = k.split('@')[0]
        tr = sorted([t for t in d['trades'] if t['asset'] == a and t['activatedTs'] and t['exit'] != 'END'], key=lambda t: t['closedTs'])
        x = [dt.datetime.fromtimestamp(d['from'] / 1000, dt.timezone.utc)] + [dt.datetime.fromtimestamp(t['closedTs'] / 1000, dt.timezone.utc) for t in tr]
        eq, g, ys, gs = 0.0, 0.0, [0.0], [0.0]
        for t in tr: eq += t['rNet']; g += t['rNet'] + t['fees']; ys.append(eq); gs.append(g)
        ax.step(x, ys, where='post', color=cols[k], lw=1.8, label=f'{k}: {eq:+.1f}R net, {len(tr)} trades')
        ax2.step(x, gs, where='post', color=cols[k], lw=1.4, label=f'{k}: {g:+.1f}R before fees')
ax.axhline(0, color='k', lw=0.8); ax2.axhline(0, color='k', lw=0.8)
ax.set_title('Step 4 equity curve - cumulative R AFTER costs (fee 0.1%/side + slippage 0.02%), news veto on, config v1', fontsize=12)
ax.set_ylabel('cumulative R (net)'); ax2.set_ylabel('R before fees\n(diagnostic)')
ax.legend(loc='lower left', fontsize=9); ax2.legend(loc='lower left', fontsize=8, ncol=2)
ax.grid(alpha=.3); ax2.grid(alpha=.3); ax2.xaxis.set_major_formatter(md.DateFormatter('%Y-%m'))
fig.tight_layout(); out = os.path.join(R, '..', 'docs', 'step4-equity.png'); fig.savefig(out); print('wrote', out)
