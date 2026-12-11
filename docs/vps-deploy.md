# استقرار ابزار هشدار روی VPS اروپا

> ابزار فقط اطلاع می‌دهد. هشدار اطلاعاتی است، توصیه معامله نیست.
> **آزمایش رسمی یک‌هفته‌ای از لحظه استقرار روی همین VPS شروع می‌شود** (`docs/alert-test-plan.md`).

## ۰. مشخصات پیشنهادی سرور
- منطقه: اتحادیه اروپا (مثلاً آلمان/هلند/فنلاند). ۱ vCPU، ۱ GB RAM، ۱۰ GB دیسک کافی است (هر تیک ~۱–۵ ثانیه، حافظه < ۲۰۰ MB).
- سیستم‌عامل: Ubuntu 24.04 یا Debian 12/13، ساعت سرور UTC.
- خروجی شبکه به `data-api.binance.vision`، `api.binance.com`، `api.telegram.org`، `apiv2.nobitex.ir`.

## ۱. اولین قدم بعد از خرید: تست اتصال (قبل از هر کار دیگر)
```bash
sudo apt-get update && sudo apt-get install -y git curl ca-certificates
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs build-essential
sudo useradd -m -s /bin/bash hark && sudo mkdir -p /opt/hark-alerts && sudo chown hark: /opt/hark-alerts
sudo -u hark git clone <آدرس مخزن> /opt/hark-alerts      # یا کپی پوشه code با scp/rsync
cd /opt/hark-alerts/code && sudo -u hark npm ci
sudo -u hark npm run check:connectivity
```
خروجی IP عمومی سرور و برای هر مقصد ✅/❌ را چاپ می‌کند و در آخر **حکم** می‌دهد:
- «قبول ✅»: ادامه بده. (اگر `api.binance.com` بسته بود ولی `data-api.binance.vision` باز بود، کافی است.)
- «رد ❌»: بایننس یا تلگرام از این IP در دسترس نیست → منطقه/سرور دیگر.
- نوبیتکس اختیاری است؛ اگر بسته باشد هشدارها بدون خط تومانی ارسال می‌شوند.

## ۲. توکن ربات (فقط روی سرور)
- از BotFather یک ربات **جدید** بساز. توکن ربات قدیمی (ذخیره‌شده در Hark) استفاده نمی‌شود.
- توکن را **هرگز** در چت، git یا فایل‌های پروژه نگذار. فقط:
```bash
sudo cp /opt/hark-alerts/code/deploy/hark-alerts.env.example /etc/hark-alerts.env
sudo chown root:root /etc/hark-alerts.env && sudo chmod 600 /etc/hark-alerts.env
sudo nano /etc/hark-alerts.env          # TELEGRAM_BOT_TOKEN=…  TELEGRAM_CHAT_ID=…
```
- `TELEGRAM_CHAT_ID`: به ربات جدید پیام بده، بعد `curl -s "https://api.telegram.org/bot$TOKEN/getUpdates"` و `chat.id` را بردار (در ترمینال سرور).
- دوباره تست (توکن از همان فایل خوانده می‌شود و چاپ نمی‌شود):
  `sudo bash -c 'set -a; . /etc/hark-alerts.env; set +a; cd /opt/hark-alerts/code && sudo -E -u hark npm run -s check:connectivity'` ⇒ باید «Telegram getMe ✅» بدهد.
- اول با `ALERTS_MODE=dry-run` اجرا کن؛ بعد از دیدن فایل `data/alerts/outbox/telegram-dryrun.txt` آن را `telegram` کن.

## ۳. زمان‌بندی با systemd (هر دقیقه)
```bash
sudo mkdir -p /var/log/hark-alerts && sudo chown hark: /var/log/hark-alerts
sudo cp /opt/hark-alerts/code/deploy/systemd/hark-alerts*.service /opt/hark-alerts/code/deploy/systemd/hark-alerts*.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now hark-alerts.timer hark-alerts-report.timer
systemctl list-timers | grep hark
journalctl -u hark-alerts.service -n 50 ; tail -f /var/log/hark-alerts/run.log
```
- `hark-alerts.timer`: هر دقیقه ثانیه ۲۰ ⇒ `npm run alerts -- --tick`.
  - در دقیقه‌های :۰۰/:۱۵/:۳۰/:۴۵ کندل ۱۵ دقیقه بسته‌شده جدید پردازش می‌شود (رسیدن به گره قوی، شکست، ریتست).
  - در بقیه دقیقه‌ها (با `ALERTS_INTRABAR=1`): **بررسی درون‌کندلی** — آخرین قیمت (ticker بایننس) با گره‌های قوی ذخیره‌شده در آخرین بسته‌شدن مقایسه می‌شود ⇒ «قیمت لحظه‌ای به گره قوی رسید»، حداکثر یکی برای هر ناحیه در هر کندل ۱۵ دقیقه. اگر این هشدار رفته باشد، هشدار ۱۵ دقیقه‌ای همان ناحیه در همان کندل تکرار نمی‌شود (`suppressed_by_intrabar`). وضعیت موتور ۱۵ دقیقه‌ای را تغییر نمی‌دهد.
- `hark-alerts-report.timer`: هر شب ۲۳:۵۵ تهران ⇒ `docs/alerts-daily/<روز>.md`.
- اجرای هم‌زمان با فایل قفل جلوگیری می‌شود؛ اجرای جاافتاده (ری‌استارت، قطعی) در تیک بعد کندل به کندل پر می‌شود و هشدار کندل‌های قدیمی‌تر از ۳۰ دقیقه ارسال نمی‌شود.

## ۴. فایل‌ها روی سرور (`/opt/hark-alerts/code/data/alerts/`)
| فایل | محتوا |
|---|---|
| `alerts.jsonl` | هر رویداد با کلید یکتا، وضعیت (sent / dry_run / suppressed_*)، زمان ارسال، **تأخیر از بسته‌شدن کندل** |
| `runs.jsonl` | شروع/پایان هر اجرا، کندل‌های جدید، مدت، تأخیر شروع |
| `errors.jsonl` | قطعی منبع، خطای نوبیتکس، خطای ارسال، حفره داده |
| `state.json`، `store/` | وضعیت موتور و کندل‌ها (پاک کردن = شروع دوباره با گرم‌کردن) |
| `outbox/` | پیام‌های dry-run |

## ۵. به‌روزرسانی و بازگشت
```bash
cd /opt/hark-alerts && sudo -u hark git pull && cd code && sudo -u hark npm ci && sudo -u hark npm test
```
تغییر هر آستانه هشدار = نسخه جدید `docs/spec-alert-*.md` با commit **قبل** از بررسی خروجی (`code/DECISIONS.md` A3).

## ۶. امنیت
- فقط توکن ربات (بدون هیچ کلید صرافی). `/etc/hark-alerts.env` با مجوز ۶۰۰.
- SSH با کلید، `ufw allow OpenSSH && ufw enable` (ورودی دیگری لازم نیست؛ ابزار فقط درخواست خروجی می‌زند).
- مینی‌اپ (`web/alerts-app`) آمار ژورنال شخصی دارد ⇒ قبل از انتشار عمومی روی GitHub Pages باید احراز initData تلگرام اضافه شود یا بخش ژورنال حذف شود.
