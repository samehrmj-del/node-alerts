# Pre-registration record / سند پیش‌ثبت

The research and alert rules of this project were fixed **before** any result they govern was looked at. Each step was committed and
tagged in the **private archive repository**, which is retained unchanged (its history is never rewritten). The hashes below refer to
that private archive. This record is kept only beside the private archive (it is not part of the public repository). The public repository is a fresh,
history-free copy (personal names replaced, no data), so its own commit and file hashes differ; verification is done against the
private archive.

قواعد پژوهش و هشدار این پروژه **پیش از** دیدن هر نتیجه‌ای که به آن‌ها وابسته است، در مخزن **آرشیو خصوصی** commit و برچسب خوردند؛
آن مخزن بدون تغییر نگه داشته می‌شود (تاریخچه بازنویسی نمی‌شود). هش‌های زیر به همان آرشیو خصوصی اشاره دارند.

| Tag | Kind | Commit (full SHA-1) | Tag object (SHA-1) | Tagger date (UTC) | Unix | What was fixed |
|---|---|---|---|---|---|---|
| `config-v1` | annotated | `b01ad59ba9acc1f9f84f2a384237bcec1ea828dc` | `32e4306f68bb7bc844e325a008e197ce19313644` | 2026-12-10 18:02:38 | 1796925758 | locked strategy config v1 (score normalisation, veto, clamp, live sources) |
| `step4` | annotated | `198ba30d707cc2eb746fa4ca960a39e9d764a2f1` | `40a3f2ccf9094c674656d85cba475276a77a4236` | 2026-12-10 18:51:42 | 1796928702 | step-4 simulator results + report generator |
| `research-prereg-1` | lightweight | `c8347ea7b48e6df15dc01ab6cae73bebf35fa60e` | — (no tag object; committer date) | 2026-12-11 00:08:25 | 1796947705 | gate-1 definition, verdict mapping, holdout SHA256 manifest — before any gate number |
| `gate1-result` | lightweight | `948c5aac63dddc6b0265d0c57387a5404ef94ef2` | — (no tag object; committer date) | 2026-12-11 00:14:04 | 1796948044 | gate-1 result (verdict FAIL_BOTH) |
| `alert-v0-spec` | lightweight | `10bc2780db1f48f3f61b1d59fc2d20ab7d733bd8` | — (no tag object; committer date) | 2026-12-11 00:30:09 | 1796949009 | info-only alert rules A0–A8 + thresholds — before any alert output |
| `alert-v0.2` | annotated | `062847cb0729c8fd39b69b17b303d024df4ae742` | `ef0093d86e322f1ac98c8b9a677c55b2a6020374` | 2026-12-11 01:19:57 | 1796951997 | alert v0.2 (A9–A14), thresholds unchanged |
| `alert-v0.3` | annotated | `49dc9e1b7972449910b4bf771e103a3ae4022c48` | `f53c66b8ec772eec6a10ff5cfcbdb3011975963c` | 2026-12-11 01:33:32 | 1796952812 | alert v0.3 (A15–A20), thresholds unchanged |
| `alert-v0.4` | annotated | `d1cfc0a576490fbbbe81d92a2725e4afe84057d7` | `7511a4702ba600b533c042fc71031e679b1e8274` | 2026-12-11 02:03:53 | 1796954633 | multi-user closed beta (A21–A25), thresholds unchanged |
| `beta-criteria-v1` | annotated | `a7c98a8beb2f23750476bbe2317ea55e3c166a64` | `67a75d70272e51f164dcb215f0ed74ee69682b35` | 2026-12-11 02:04:35 | 1796954675 | **superseded-pending** (written for the VPS plan; left unchanged) — closed-beta exit criteria v1 (`docs/beta-exit-criteria.md`, SHA-256 `188f10d53f7a1212048a99c46385d6c4a14b733d7ec524815f2423c0ebc5efcb`) — before any beta data; cannot be loosened |
| `beta-criteria-v2` | annotated | `5bafc970d095fa40aea0b03eecf7bd78d4ee7687` | `711b3f5976de58db4332e0f629b46c073f325930` | 2026-12-11 02:13:28 | 1796955208 | **superseded by `beta-criteria-v3`** (2026-12-11 ~06:21 Tehran). Was **NOT a lock — draft** (tag created 05:43 Tehran, before the 05:46 instruction that criteria are locked only after the architecture is chosen; kept, not deleted; doc now marked «پیش‌نویس — قفل پس از انتخاب معماری») — v2 criteria (`docs/beta-exit-criteria-v2.md`, SHA-256 at tag time SHA-256 `d4a5a99d9559bf714252609015f4d4fe8763c5d8eef23a057b520a054e18cba6`): free architecture (GitHub Actions + Cloudflare, no VPS, decided 05:42 Tehran) ⇒ median latency < 5 min; rest unchanged; v1 untouched |
| `alert-v0.4.1` | annotated | `1466cfa035033c3dc093984ff8c607110e092777` | `e06bc6dfdf76a4282c031bf8ee2b2ff7fb53b565` | 2026-12-11 02:18:05 | 1796955485 | kill switch, stale-data guard, beta cap, rate limits, owner monitoring lane, drill, free-architecture defaults + storage interface (A26–A31); thresholds unchanged |
| `beta-criteria-v3` | annotated | `f1ec110339d5d1406586c5bddb53071ea57a6ab5` | `97d31edfcfe68f34550b0938848960ec7e573b22` | 2026-12-11 02:54:00 | 1796957640 | **LOCKED** 2026-12-11 ~06:21 Tehran — beta exit criteria v3 (`docs/beta-exit-criteria-v3.md`) for architecture C (Cloudflare cron every 30 min → private Actions `workflow_dispatch`, chosen 06:19 Tehran): aligned (:00/:30 UTC close) median latency < 3 min, non-aligned (:15/:45) < 18 min, each only with n ≥ 30; no gap > 90 min, 45–90 min gaps ≤ 3 % of runs; duplicates = 0; Actions < 1,700 min/month; rest as v2. Period ≥ 14 consecutive days AND until each latency group has n ≥ 30 sent alerts (never loosened; else «نمونه کافی نیست» + extension); n-independent criteria judged from day one, reported separately. Locked before the first scheduled run — **no architecture-C data existed** (`BETA_OPEN=0`). Supersedes v2 (v1/v2 files and tags untouched) |
| `alert-v0.5` | annotated | `31eb2e163023e15a3b8a632938cd0143a0f46546` | `802486a40b128b3fd1fc5a39e8f0224a2079dc6c` | 2026-12-11 03:16:52 | 1796959012 | architecture C (A33–A38): Worker cron → private Actions `workflow_dispatch`, runner computes market events only (HMAC ingest), users/settings/fan-out in Worker + D1; Nobitex unit guard 3 %; POC/VA switch removed; privacy v2; thresholds unchanged |
| `alert-v0.5.1` | annotated | `4efc9eba88423e0a2482a435ceca7ab3a69b7b07` | `145849234329dc1fcc49ceef7f4dcc85643cd5b6` | 2026-12-11 08:24:32 | 1796977472 | owner registration by one-time `/claim` code (A40, owner request 11:29 Tehran): Worker secret `OWNER_CLAIM_SHA256` replaces `OWNER_CHAT_ID`; bot silent to everyone before the claim; 5-attempt lockout; thresholds unchanged |
| `alert-v0.5.2` | annotated | `7500555215f04c0f2bf4fb635e660cf8b5fa3713` | `cc50f34878248e6f177f29716ffde0a5d90e09e1` | 2026-12-11 12:12:31 | 1796991151 | owner-live replies in dry_run (OWNER_LIVE, owner chat only, never alerts), main menu buttons, invite link with BOT_USERNAME (A42, owner request 15:34 Tehran); thresholds unchanged |

The `alert-v0.4` / `alert-v0.4.1` / `beta-criteria-v3` / `alert-v0.5` / `alert-v0.5.1` / `alert-v0.5.2` rows are filled in by the commit after the tagged one (a commit cannot contain its own hash).

Times: Tehran = UTC + 03:30 (e.g. `config-v1` 2026-12-10 21:32:38 Tehran). For lightweight tags git stores no tagger date, so the
committer date of the tagged commit is given.

**Holdout manifest:** `holdout-manifest.sha256` (106 files; committed in `research-prereg-1`, commit `c8347ea7b48e6df15dc01ab6cae73bebf35fa60e`)
— SHA-256 of the manifest file itself: `8c3d857fd8aaa84c647916a2df32fe9c348dfa5d1e5a39e19973074eec23b9f4`.
The holdout data is not published; the manifest lets anyone holding the data check it byte-for-byte.

How to verify (private archive): `git cat-file -p <tag>` (annotated: tag object hash = `git rev-parse <tag>`, tagger line = date),
`git rev-parse <tag>^{commit}`, `sha256sum holdout-manifest.sha256`.
