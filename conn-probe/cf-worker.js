async function probe() {
  const now = Math.floor(Date.now() / 1000), from = now - 3600, H = 2 * 3600 * 1000;
  const fresh = (ms) => ms > 0 && Date.now() - ms < H;
  const kl = (j) => Array.isArray(j) && j.length && fresh(+j[j.length - 1][0]) && +j[j.length - 1][4] > 0;
  const udf = (j) => j && j.s === "ok" && j.t && j.t.length && fresh(j.t[j.t.length - 1] * 1000) && +j.c[j.c.length - 1] > 0;
  const okx = (j) => j && j.data && j.data.length && fresh(+j.data[0][0]) && +j.data[0][4] > 0;
  const byb = (j) => j && j.result && j.result.list && j.result.list.length && fresh(+j.result.list[0][0]) && +j.result.list[0][4] > 0;
  const kuc = (j) => j && Array.isArray(j.data) && j.data.length && fresh(+j.data[0][0] * 1000) && +j.data[0][2] > 0;
  const st = (j) => j && j.stats && j.stats["usdt-rls"] && +j.stats["usdt-rls"].latest > 0;
  const tg = (j) => j && j.ok === false; // Telegram's own JSON error = reachable
  const N = (h, s) => `https://${h}/market/udf/history?symbol=${s}&resolution=15&from=${from}&to=${now}`;
  const T = {
    binance_vision_BTC: ["https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=15m&limit=2", kl],
    binance_vision_PAXG: ["https://data-api.binance.vision/api/v3/klines?symbol=PAXGUSDT&interval=15m&limit=2", kl],
    binance_api_BTC: ["https://api.binance.com/api/v3/klines?symbol=BTCUSDT&interval=15m&limit=2", kl],
    okx_BTC: ["https://www.okx.com/api/v5/market/candles?instId=BTC-USDT&bar=15m&limit=2", okx],
    okx_PAXG: ["https://www.okx.com/api/v5/market/candles?instId=PAXG-USDT&bar=15m&limit=2", okx],
    bybit_BTC: ["https://api.bybit.com/v5/market/kline?category=spot&symbol=BTCUSDT&interval=15&limit=2", byb],
    bybit_PAXG: ["https://api.bybit.com/v5/market/kline?category=spot&symbol=PAXGUSDT&interval=15&limit=2", byb],
    kucoin_BTC: ["https://api.kucoin.com/api/v1/market/candles?type=15min&symbol=BTC-USDT&startAt=" + from, kuc],
    kucoin_PAXG: ["https://api.kucoin.com/api/v1/market/candles?type=15min&symbol=PAXG-USDT&startAt=" + from, kuc],
    nobv2_btcirt: [N("apiv2.nobitex.ir", "btcirt"), udf],
    nobv2_usdtirt: [N("apiv2.nobitex.ir", "usdtirt"), udf],
    nobv2_xautirt: [N("apiv2.nobitex.ir", "xautirt"), udf],
    nobv2_stats: ["https://apiv2.nobitex.ir/market/stats?srcCurrency=usdt&dstCurrency=rls", st],
    nobapi_btcirt: [N("api.nobitex.ir", "btcirt"), udf],
    nobapi_stats: ["https://api.nobitex.ir/market/stats?srcCurrency=usdt&dstCurrency=rls", st],
    telegram: ["https://api.telegram.org/bot/getMe", tg],
  };
  const out = { at: new Date().toISOString(), r: {} };
  await Promise.all(Object.entries(T).map(async ([k, [u, f]]) => {
    const t0 = Date.now();
    try {
      const res = await fetch(u, { headers: { "User-Agent": "Mozilla/5.0 conn-probe", "Accept": "application/json" } });
      const b = await res.text(); let j = null; try { j = JSON.parse(b); } catch (_) {}
      let real = false; try { real = !!f(j); } catch (_) {}
      out.r[k] = { s: res.status, real, ms: Date.now() - t0, b: b.slice(0, 90) };
    } catch (e) { out.r[k] = { s: "ERR", real: false, ms: Date.now() - t0, b: String(e).slice(0, 90) }; }
  }));
  return out;
}
export default { async fetch(req) { const o = await probe(); o.colo = req.cf && req.cf.colo; return new Response(JSON.stringify(o, null, 1), { headers: { "content-type": "application/json" } }); } };
