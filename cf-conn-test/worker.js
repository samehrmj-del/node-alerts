export default {
  async fetch(req) {
    const now = Math.floor(Date.now() / 1000), from = now - 3600;
    const urls = {
      binance_vision: "https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=15m&limit=2",
      binance_api: "https://api.binance.com/api/v3/klines?symbol=BTCUSDT&interval=15m&limit=2",
      nobitex_v2_udf: `https://apiv2.nobitex.ir/market/udf/history?symbol=btcirt&resolution=15&from=${from}&to=${now}`,
      nobitex_v2_stats: "https://apiv2.nobitex.ir/market/stats?srcCurrency=usdt&dstCurrency=rls",
      nobitex_api_udf: `https://api.nobitex.ir/market/udf/history?symbol=btcirt&resolution=15&from=${from}&to=${now}`,
      nobitex_api_stats: "https://api.nobitex.ir/market/stats?srcCurrency=usdt&dstCurrency=rls",
    };
    const out = { colo: req.cf && req.cf.colo, at: new Date().toISOString(), results: {} };
    await Promise.all(Object.entries(urls).map(async ([k, u]) => {
      const t0 = Date.now();
      try {
        const r = await fetch(u, { headers: { "User-Agent": "Mozilla/5.0 signal-conn-test" } });
        const body = await r.text();
        out.results[k] = { status: r.status, ms: Date.now() - t0, sample: body.slice(0, 160) };
      } catch (e) { out.results[k] = { status: "ERR", ms: Date.now() - t0, sample: String(e).slice(0, 160) }; }
    }));
    return new Response(JSON.stringify(out, null, 1), { headers: { "content-type": "application/json" } });
  },
};
