# node-alerts — هشدار اطلاعاتی گره‌های قیمتی BTC و طلا (PAXG)

ربات تلگرام [@signal_appme_bot](https://t.me/signal_appme_bot) و مینی‌اپ آن، برای اطلاع‌رسانی وضعیت بازار در نزدیکی «گره‌ها»ی قیمتی بیت‌کوین (BTCUSDT) و طلا (PAXGUSDT).

> **هشدار اطلاعاتی است، توصیه معامله نیست.**
> این پروژه سیگنال معاملاتی نمی‌دهد: هیچ متنی درباره ورود، حد ضرر، حد سود، نرخ برد یا سود در پیام‌ها نیست و آزمون‌ها این را کنترل می‌کنند.

وضعیت فعلی: **بتای بسته، حالت `dry_run`** (هیچ هشداری برای کاربران فرستاده نمی‌شود؛ فقط مالک ربات پاسخ می‌گیرد). نسخه: `alert-v0.5.4`.

---

## چه کار می‌کند

- **گره (node):** ناحیه قیمتی که قیمت بارها در آن مکث کرده یا حجم بالایی داشته؛ قدرت ۰ تا ۱۰۰ از حجم، تعداد لمس، منشأ تایم‌فریم ۱ ساعته و تازگی. فقط گره‌های با قدرت ≥ ۴۰.
- **پروفایل حجم:** POC / VAH / VAL روی ۲۸۸ کندل بسته‌شده ۱۵ دقیقه (۳ روز).
- **رویدادها:** رسیدن به گره قوی، شکست گره، برگشت به ناحیه شکسته (retest). آستانه‌ها در `config.yaml` قفل‌اند؛ کاربر فقط روشن/خاموش می‌کند.
- **محافظ‌ها:** داده کهنه (stale guard)، توقف اضطراری `/halt`، سقف روزانه، فاصله خنک‌شدن، بدون تکرار، ساعت سکوت.
- **مینی‌اپ تلگرام** (`/app/`): نمودار ۱۵ دقیقه با گره‌ها و POC/VAH/VAL، فهرست گره‌ها، هشدارهای ۷ روز، تنظیمات، ژورنال شخصی (بدون نرخ برد)، متن حریم خصوصی.

## معماری (C)

```
Cloudflare Worker (cron هر ۳۰ دقیقه)
   └─► workflow_dispatch ─► GitHub Actions (این ریپو، ubuntu-latest)
                               └─ dist/alerts-gha.mjs: داده بازار → گره‌ها و رویدادها + ۲۸۸ کندل
                               └─ POST امضاشده با HMAC ─► Worker /ingest
Worker ─► D1 (کاربران، تنظیمات، ژورنال، پرچم‌ها) ─► Telegram Bot API (webhook با secret_token)
Worker ─► /app/ (مینی‌اپ) و /api/* (احراز با initData امضاشده تلگرام)
```

- داده کاربران فقط در Worker/D1 می‌ماند؛ runner هیچ داده کاربری ندارد.
- اگر ۴۵ دقیقه اجرایی نرسد، به مالک هشدار داده می‌شود.
- نگهبان نوبیتکس: اختلاف بیش از ۳٪ ⇒ خط تومانی حذف می‌شود.

## ساختار پوشه‌ها

| مسیر | محتوا |
|---|---|
| `src/core/` | محاسبه گره‌ها، شاخص‌ها، تجمیع کندل، منابع داده |
| `src/alert/` | موتور هشدار، قالب پیام، فرمان‌های ربات، API مینی‌اپ، ژورنال، حریم خصوصی، احراز ingest و initData |
| `src/node/` | runner اکشن‌ها (`gha-runner.ts`)، ابزارهای محلی، بک‌تست |
| `worker/` | Cloudflare Worker، `schema.sql`، `wrangler.toml` (با جای‌خالی؛ نسخه محلی واقعی در git نیست) |
| `web/alerts-app/` | مینی‌اپ تلگرام (یک فایل HTML) و Lightweight Charts v4.2.3 |
| `.github/workflows/alerts.yml` | اجرای runner با `workflow_dispatch` |
| `config.yaml` | آستانه‌های قفل‌شده |
| `tests/` | آزمون‌ها (vitest) |
| `docs/` | معماری استقرار، معیارهای خروج از بتا v3، پیش‌ثبت (PREREGISTRATION)، حریم خصوصی |
| `DECISIONS.md` | دفتر تصمیم‌ها (A1…A44) |

## اجرا و آزمون

```bash
npm ci
npm test                      # آزمون‌ها؛ ۶ آزمون داده‌ای بدون آرشیو 1m/نوبیتکس رد می‌شوند
npm run typecheck
npm run secrets:scan          # باید 0 blocking باشد
npm run build:runner          # dist/alerts-gha.mjs
npm run build:worker-webapp   # بعد از ویرایش web/alerts-app/index.html
npm run build:d1-schema
```

استقرار Worker (از پوشه `worker/`، با توکن در متغیر محیطی):

```bash
CLOUDFLARE_ACCOUNT_ID=… CLOUDFLARE_API_TOKEN=… npx wrangler deploy -c wrangler.local.toml
```

راهنمای کامل: [`docs/deploy-architecture-c.md`](docs/deploy-architecture-c.md).

### رازها (فقط نام‌ها؛ مقدارها هرگز در ریپو نیستند)

- Worker: `TELEGRAM_BOT_TOKEN`، `TELEGRAM_WEBHOOK_SECRET`، `INGEST_HMAC_SECRET`، `GH_DISPATCH_TOKEN`، `OWNER_CLAIM_SHA256`
- GitHub Actions: `INGEST_URL`، `INGEST_HMAC_SECRET`
- متغیرهای Worker: `ALERTS_MODE` (`dry_run` | `telegram`)، `BETA_OPEN` (0/1)، `BETA_CAP` (۲۰)، `OWNER_LIVE`، `STALE_GUARD_BARS`، `MON_LATENCY_SEC`، `ALARM_NO_RUN_MIN`

مالک ربات با `/claim <code>` ثبت می‌شود (فقط هش کد در Secrets است).

## قواعد قفل‌شده

- معیارهای خروج از بتا `beta-criteria-v3` (commit `f1ec110`) هرگز شل نمی‌شوند؛ نمونه کم ⇒ تمدید بتا.
- تأخیر فقط برای گروه‌های n ≥ ۳۰ گزارش می‌شود، وگرنه «نمونه کافی نیست».
- داده holdout ۲۰۱۷–۲۰۲۱ باز نمی‌شود. تاریخچه git بازنویسی و تگ‌ها جابه‌جا نمی‌شوند.
- ساعت بتا از `BETA_OPEN=1` شروع می‌شود؛ `dry_run` حساب نمی‌شود.

## حریم خصوصی

متن کامل: [`docs/privacy-fa.md`](docs/privacy-fa.md). حذف همه داده‌ها با `/delete` در ربات.

## مجوز شخص ثالث

نمودار: [TradingView Lightweight Charts](https://github.com/tradingview/lightweight-charts) v4.2.3، Apache-2.0.

---

*Private repository. Informational price-node alerts for BTC and gold (PAXG) on Telegram — not trading advice, no signals.*
