# معماری C — راه‌اندازی (Cloudflare Worker + D1 + GitHub Actions خصوصی)

تصمیم مهرداد 2026-12-11 06:19 تهران (DECISIONS.md A33–A38). **هیچ‌چیز از این مخزن push یا مستقر نشده**؛ این سند فقط مراحلی است که
مالک خودش انجام می‌دهد. توکن‌ها و رازها فقط در Cloudflare secrets و GitHub Actions secrets — هرگز در مخزن، چت یا فایل.

```
Cloudflare cron (*/15 از A45؛ قبلاً */30) ──POST workflow_dispatch──▶ GitHub Actions (مخزن خصوصی، آمریکا)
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
| Cloudflare Worker secret | `OWNER_CLAIM_SHA256` | SHA-256 هگز کد یک‌بارمصرف ثبت مالک (A40، پایین) — خود کد هیچ‌جا ذخیره نمی‌شود |
| (دیگر لازم نیست) | ~~`OWNER_CHAT_ID`~~، ~~`OWNER_USER_ID`~~ | از v0.5.1 مالک با `/claim` در D1 ثبت می‌شود. اگر در Worker تنظیم شوند هنوز **بر D1 مقدم‌اند** (فقط برای اجرای محلی/تست؛ در تولید نگذارید). مسیر long-polling محلی (`alerts:bot`) همچنان `OWNER_CHAT_ID` می‌خواهد |
| GitHub Actions secret (مخزن خصوصی) | `INGEST_URL` | `https://<worker>.<account>.workers.dev/ingest` |
| GitHub Actions secret (مخزن خصوصی) | `INGEST_HMAC_SECRET` | همان مقدار Worker |
| محلی (اختیاری، برای گزارش‌ها) | `ALERTS_WORKER_URL`، `INGEST_HMAC_SECRET` | `npm run alerts:minutes` و بخش v3 در `alerts:report` از D1 |

رانر Actions **هیچ** متغیر تلگرام/کاربر/dispatch را نمی‌پذیرد: اگر `TELEGRAM_BOT_TOKEN`، `TELEGRAM_CHAT_ID`، `OWNER_CHAT_ID`، `OWNER_USER_ID`،
`TELEGRAM_WEBHOOK_SECRET`، `GH_DISPATCH_TOKEN` یا `OWNER_CLAIM_SHA256` در محیطش باشد، شروع نمی‌شود (`runnerEnvGuard`).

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
4. `wrangler secret put` برای هر راز Worker بالا (`OWNER_CLAIM_SHA256` طبق بخش پایین)؛ `wrangler deploy` از پوشه `worker/`.
5. webhook: `setWebhook` با `url=https://<worker>/telegram`، `secret_token=<TELEGRAM_WEBHOOK_SECRET>`، `allowed_updates=["message","callback_query"]`.
6. ابتدا `ALERTS_MODE=dry_run` و `BETA_OPEN=0`؛ پس از بازبینی، `ALERTS_MODE=telegram`.
7. ثبت مالک با `/claim` (بخش پایین) — تا آن لحظه ربات به **هیچ‌کس** پاسخ نمی‌دهد.

## ثبت مالک با کد یک‌بارمصرف (A40، v0.5.1)

**ساخت کد** (روی رایانه مالک، در پوشه مخزن؛ هش مستقیم به secret می‌رود و روی صفحه نمی‌آید، کد فقط در فایلی با مجوز 0600 **بیرون از مخزن**):
```
node scripts/make-claim-code.mjs ~/hark-claim-code.txt | npx wrangler secret put OWNER_CLAIM_SHA256
```
(از پوشه `worker/` اجرا شود یا `--config worker/wrangler.toml` بدهید. از `npm run` استفاده نکنید: سرخط npm وارد stdout می‌شود.) اسکریپت فقط هش هگز
(۶۴ نویسه) را در stdout می‌نویسد؛ فایل موجود یا مسیر داخل مخزن را رد می‌کند.

**ثبت:** در چت **خصوصی** با ربات بفرستید: `/claim <کد داخل فایل>`. با کد درست شناسه چت و کاربر شما در جدول D1 `owner_claim` ذخیره، کد برای همیشه
مصرف‌شده و **یک** پیام تأیید فرستاده می‌شود؛ سپس فایل کد را پاک کنید (`rm ~/hark-claim-code.txt`). با `ALERTS_MODE=dry_run` ثبت انجام می‌شود ولی
پیام تأیید فقط در لاگ است؛ وضعیت را با `ALERTS_WORKER_URL=… INGEST_HMAC_SECRET=… npm run owner:status` (GET امضاشده `/admin/owner`؛ بدون شناسه) ببینید.

**قواعد:**
- پیش از ثبت مالک: هیچ پاسخی به هیچ به‌روزرسانی (حتی `/start`، `/claim` نادرست، گروه‌ها) — فقط 200 بی‌صدا به تلگرام؛ fan-out و ارسال صف انجام
  نمی‌شود؛ `/api/*` = 503؛ هشدار «بدون اجرا» فرستاده نمی‌شود (پایش از اولین تیک پس از ثبت شروع می‌شود)؛ یادداشت‌های خط پایش (مثلاً شکست dispatch)
  در D1 می‌مانند و پس از ثبت فرستاده می‌شوند.
- کد نادرست (هر `/claim` در چت خصوصی، حتی بدون کد): بی‌صدا، شمارش می‌شود؛ پس از **۵** تلاش نادرست در مجموع، ثبت برای همیشه قفل می‌شود.
- پس از مصرف، هر `/claim` (حتی با کد درست، از هر کسی) بی‌صدا نادیده گرفته می‌شود. `/claim` هرگز به handler ربات نمی‌رسد (در صف/پیام تماس/لاگ نمی‌آید).
- `/claim` در گروه هرگز پذیرفته نمی‌شود؛ اگر کد درست در گروه دیده شود، کد لو رفته فرض و ثبت قفل می‌شود.
- کد، هش و متن پیام `/claim` هرگز لاگ نمی‌شوند (فقط نتیجه، `update_id` و شمار تلاش‌ها). مقایسه: SHA-256 کد با هگز secret به‌صورت زمان‌ثابت.

**بازنشانی مدیریتی** (قفل شد، کد لو رفت، یا مالک باید عوض شود) — هر دو لازم است:
```
node scripts/make-claim-code.mjs ~/hark-claim-code-2.txt | npx wrangler secret put OWNER_CLAIM_SHA256
npx wrangler d1 execute <name> --remote --command "DELETE FROM owner_claim"
```
پس از `DELETE` تا `/claim` تازه، ربات دوباره برای همه بی‌صداست. فقط secret تازه بدون `DELETE` کافی نیست (ردیف مصرف‌شده/قفل‌شده می‌ماند)؛ فقط `DELETE` بدون
secret تازه کد قبلی را دوباره معتبر می‌کند — نکنید.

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
