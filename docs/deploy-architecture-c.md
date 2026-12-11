# معماری C — راه‌اندازی (Cloudflare Worker + D1 + GitHub Actions خصوصی)

تصمیم مهرداد 2026-12-11 06:19 تهران (DECISIONS.md A33–A38). **هیچ‌چیز از این مخزن push یا مستقر نشده**؛ این سند فقط مراحلی است که
مالک خودش انجام می‌دهد. توکن‌ها و رازها فقط در Cloudflare secrets و GitHub Actions secrets — هرگز در مخزن، چت یا فایل.

```
Cloudflare cron (*/30, :00/:30 UTC) ──POST workflow_dispatch──▶ GitHub Actions (مخزن خصوصی، آمریکا)
        │                                                          │ Binance (data-api.binance.vision) + Nobitex: داده عمومی
        │                                                          │ موتور گره/ناحیه → فقط رویداد بازار (بدون هیچ داده کاربر)
        │◀──────── POST /ingest (HMAC-SHA256 بدنه+زمان، ±۵ دقیقه، idempotent) ─┘
        ▼
Worker + D1: کاربران، تنظیمات، پذیرش، ژورنال، صف ارسال، fan-out، webhook تلگرام، مینی‌اپ API، پایش مالک
```

## رازها (فقط نام؛ مقدار را مالک می‌سازد)

| کجا | نام | چیست |
|---|---|---|
| Cloudflare Worker secret | `TELEGRAM_BOT_TOKEN` | توکن ربات **تازه** از BotFather (توکن قدیمی استفاده نشود) |
| Cloudflare Worker secret | `TELEGRAM_WEBHOOK_SECRET` | رشته تصادفی (۱–۲۵۶ نویسه `A-Za-z0-9_-`) که در `setWebhook` با `secret_token` هم داده می‌شود |
| Cloudflare Worker secret | `INGEST_HMAC_SECRET` | راز مشترک ≥ ۳۲ نویسه (مثلاً `openssl rand -hex 32`) — همان مقدار در GitHub |
| Cloudflare Worker secret | `GH_DISPATCH_TOKEN` | توکن **fine-grained** گیت‌هاب (پایین) — فقط در Worker |
| Cloudflare Worker secret | `OWNER_CHAT_ID` | شناسه عددی چت خصوصی مالک (پایش و هشدار «بدون اجرا») |
| Cloudflare Worker secret (اختیاری) | `OWNER_USER_ID` | اگر با `OWNER_CHAT_ID` فرق دارد |
| GitHub Actions secret (مخزن خصوصی) | `INGEST_URL` | `https://<worker>.<account>.workers.dev/ingest` |
| GitHub Actions secret (مخزن خصوصی) | `INGEST_HMAC_SECRET` | همان مقدار Worker |
| محلی (اختیاری، برای گزارش‌ها) | `ALERTS_WORKER_URL`، `INGEST_HMAC_SECRET` | `npm run alerts:minutes` و بخش v3 در `alerts:report` از D1 |

رانر Actions **هیچ** متغیر تلگرام/کاربر/dispatch را نمی‌پذیرد: اگر `TELEGRAM_BOT_TOKEN`، `TELEGRAM_CHAT_ID`، `OWNER_CHAT_ID`، `OWNER_USER_ID`،
`TELEGRAM_WEBHOOK_SECRET` یا `GH_DISPATCH_TOKEN` در محیطش باشد، شروع نمی‌شود (`runnerEnvGuard`).

متغیرهای غیرمحرمانه در `worker/wrangler.toml` (الگو با جای‌نگهدار): `GH_OWNER`، `GH_REPO`، `GH_WORKFLOW_FILE` (`alerts.yml`)، `GH_REF` (`main`)،
`ALERTS_MODE` (`dry_run` تا بازبینی مالک، سپس `telegram`)، `BETA_OPEN` (`0`)، `BETA_CAP` (`20`)، `STALE_GUARD_BARS` (`3`)، `MON_LATENCY_SEC` (`600`)، `ALARM_NO_RUN_MIN` (`45`).

## توکن fine-grained گیت‌هاب (A35)

GitHub → Settings → Developer settings → Personal access tokens → **Fine-grained tokens** → Generate:
- **Resource owner:** حساب مالک مخزن خصوصی.
- **Repository access:** *Only select repositories* → **فقط همان یک مخزن خصوصی**.
- **Repository permissions:** **Actions: Read and write** (لازم برای `POST /repos/{owner}/{repo}/actions/workflows/{file}/dispatches`).
  «Metadata: Read-only» را گیت‌هاب خودکار اضافه می‌کند. **هیچ مجوز دیگری** (Contents، Secrets، Workflows، Administration …) و هیچ مجوز Account.
- **Expiration:** کوتاه (مثلاً ۹۰ روز) و یادآور تمدید؛ هشدار «بدون اجرا» مالک انقضای توکن را هم نشان می‌دهد (dispatch → HTTP 401/403 در خط پایش).
- فقط در `wrangler secret put GH_DISPATCH_TOKEN`؛ در Actions لازم نیست و نباید باشد.

## مراحل (مالک)
1. مخزن **خصوصی** تازه بسازید و این کد را خودتان در آن push کنید (این کار عمداً انجام نشده). `public-repo/` منتشر نمی‌شود.
2. Actions secrets: `INGEST_URL`، `INGEST_HMAC_SECRET`.
3. `wrangler d1 create <name>` → `database_id` را در نسخه محلی `worker/wrangler.toml` بگذارید (commit نکنید)؛
   `wrangler d1 execute <name> --remote --file worker/schema.sql`.
4. `wrangler secret put` برای هر راز Worker بالا؛ `wrangler deploy` از پوشه `worker/`.
5. webhook: `setWebhook` با `url=https://<worker>/telegram`، `secret_token=<TELEGRAM_WEBHOOK_SECRET>`، `allowed_updates=["message","callback_query"]`.
6. ابتدا `ALERTS_MODE=dry_run` و `BETA_OPEN=0`؛ پس از بازبینی، `ALERTS_MODE=telegram`.

## سرعت و هزینه (A34)
- workflow: `workflow_dispatch` فقط (بدون `schedule`)، `concurrency: alerts-runner`، `timeout-minutes: 2`، checkout کم‌عمق و sparse، **بدون `npm ci`**
  (`dist/alerts-gha.mjs` = یک فایل bundle با esbuild؛ `npm run build:runner`؛ تست برابری bundle با build تازه)، کش کوچک وضعیت
  (`actions/cache` restore/save: state.json، ذخیره ۱۵ دقیقه، outbox؛ رویدادها ۷ روز و لاگ‌ها ۳۰ روز نگه داشته می‌شوند).
- اندازه‌گیری محلی (2026-12-11، سندباکس، Binance/Nobitex واقعی، Worker واقعی روی D1 ساختگی): اجرای سرد (بدون کش، ۶۰ روز داده) ≈ **۴٫۳ ثانیه**؛
  اجرای گرم بدون کندل تازه ≈ **۰٫۲ ثانیه**؛ وضعیت کش‌شده ≈ ۰٫۹۶ MB. زمان راه‌اندازی job در GitHub (ماشین، checkout، setup-node، کش) اندازه‌گیری
  نشده و باید از لاگ اولین اجراها خوانده شود.
- هر اجرا `durationMs` و `jobElapsedMs` (از اولین step تا POST) را می‌فرستد؛ Worker دقیقه صورت‌حساب = ⌈max(دو مقدار)/۶۰ s⌉ را در `gha_runs` ثبت می‌کند.
  `npm run alerts:minutes [YYYY-MM]`: جمع ماه، برآورد کل ماه، درصد از سهمیه ۲۰۰۰ دقیقه و معیار بتا v3 (< ۱۷۰۰). با ۴۸ اجرا در روز و ۱ دقیقه
  برای هر اجرا ≈ ۱۴۸۸ دقیقه در ماه ۳۱ روزه — حاشیه کم: هر اجرای بالای ۶۰ ثانیه ۲ دقیقه حساب می‌شود. «Set up job» و ذخیره کش پس از POST
  در `jobElapsedMs` نیستند ⇒ عدد صفحه صورت‌حساب GitHub مرجع نهایی است (طبق v3، عدد بزرگ‌تر).

## محدودیت‌ها و نکته‌های باز
- Worker رایگان: ۱۰ ms CPU برای هر درخواست؛ انتظار شبکه حساب نمی‌شود. ارسال صف بعد از پاسخ با `waitUntil` و حداکثر ۲۰ ثانیه در هر نوبت انجام
  می‌شود؛ باقی‌مانده در cron بعدی یا ingest بعدی. با ≤ ۲۰ کاربر و سقف ۱۰ هشدار در روز کافی است؛ با رشد کاربران باید بازبینی شود.
- محدودکننده‌های حافظه‌ای (پاسخ «بتا بسته»، نرخ فرمان/API) برای هر isolate Worker جدا هستند (سراسری نیستند).
- `wrangler` در سندباکس نصب نیست؛ Worker با esbuild (platform neutral) bundle و با D1 ساختگی تست شده، نه روی Cloudflare واقعی.
