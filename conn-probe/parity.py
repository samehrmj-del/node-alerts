# Compare OKX / KuCoin vs Binance 15m candles (last ~290 closed bars): close diff and volume correlation.
import json, urllib.request, statistics as st
def get(u): return json.load(urllib.request.urlopen(urllib.request.Request(u, headers={"User-Agent":"Mozilla/5.0"}), timeout=20))
def corr(a,b):
    ma,mb=st.mean(a),st.mean(b); num=sum((x-ma)*(y-mb) for x,y in zip(a,b)); return num/((sum((x-ma)**2 for x in a)*sum((y-mb)**2 for y in b))**.5)
for b_sym,o_sym in [("BTCUSDT","BTC-USDT"),("PAXGUSDT","PAXG-USDT")]:
    bn={int(k[0]):(float(k[4]),float(k[5])) for k in get(f"https://data-api.binance.vision/api/v3/klines?symbol={b_sym}&interval=15m&limit=300")[:-1]}
    ok={}; after=""
    for _ in range(3):
        d=get(f"https://www.okx.com/api/v5/market/history-candles?instId={o_sym}&bar=15m&limit=100{after}")["data"]
        for k in d:
            if k[8]=="1": ok[int(k[0])]=(float(k[4]),float(k[5]))
        after=f"&after={d[-1][0]}"
    ku={int(k[0])*1000:(float(k[2]),float(k[5])) for k in get(f"https://api.kucoin.com/api/v1/market/candles?type=15min&symbol={o_sym}")["data"]}
    for name,src in [("OKX",ok),("KuCoin",ku)]:
        ts=sorted(set(bn)&set(src))
        if len(ts)<20: print(b_sym,name,"too few",len(ts)); continue
        dif=[abs(src[t][0]/bn[t][0]-1)*1e4 for t in ts]
        print(f"{b_sym} vs {name}: n={len(ts)} close |diff| mean={st.mean(dif):.2f}bp max={max(dif):.2f}bp  volume corr={corr([bn[t][1] for t in ts],[src[t][1] for t in ts]):.2f}  vol ratio={st.mean(src[t][1] for t in ts)/st.mean(bn[t][1] for t in ts):.3f}")
