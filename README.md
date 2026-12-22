# Syeta Sell

A WhatsApp AI sales assistant that online shops sign up for themselves. Each shop connects its own
WhatsApp Cloud API number (from its own Meta app) and its own Gemini key, and gets an AI that sells in
Sinhala, Tamil and English, takes orders, collects payments, and a dashboard to run the shop.

Built by Syeta Labs. Started from the single-shop bag-shop demo (`dnadanushka/whatsapp-ai-bot`), which keeps running untouched.

## How it is built (phase 1)
- **One server, many shops.** Every shop's data lives in Postgres with a `shop_id`. Each request, webhook and
  background job runs inside one shop's context (`lib/tenant.js`); code that reads shop data outside a shop
  context throws, so shops can't see each other's data by mistake.
- **Tables:** `shops`, `users`, `memberships` (role per shop: owner / manager / staff), `shop_kv`
  (orders, chats, catalog, settings per shop), `audit_log`. Migrations run on start (`lib/db.js`).
- **Keys are encrypted** (AES-256-GCM with `MASTER_KEY`). The dashboard only ever shows the last 4 characters.
- **Sign-up:** `/admin/signup` creates the account, the shop and a 14-day trial. Login is by email.
- **Webhooks:** each shop gets its own callback URL `/wa/<shop id>` with its own verify token, and the
  signature is checked with the shop's app secret. `/webhook` also works and routes by phone number id.
- **Super admin:** `scripts/create-super-admin.js` makes a Syeta Labs account that can open any shop.

## Connect a shop (done by the shop in the dashboard)
Settings → WhatsApp: paste the Phone Number ID, WhatsApp Business Account ID, a permanent access token,
the app secret and a Gemini API key. Copy the callback URL and verify token shown there into the Meta app
(WhatsApp → Configuration), subscribe to `messages`, then press **Test connection**.

## Environment variables (Render → Environment)
| Name | What it is |
| --- | --- |
| `DATABASE_URL` | Postgres (Neon) connection string. Required. |
| `MASTER_KEY` | 64 hex characters (`openssl rand -hex 32`). Encrypts shop keys. Required. Never change it once shops have saved keys. |
| `SESSION_SECRET` | Optional, signs login cookies (defaults to a value derived from `MASTER_KEY`). |
| `PUBLIC_URL` | e.g. `https://sell.syetalabs.org`. Used for photo links and callback URLs. |
| `CRON_SECRET` | Protects `/cron`; the GitHub Action sends it (`secrets.CRON_SECRET`, `vars.SYETA_URL`). |
| `TRIAL_DAYS` | Free trial length, default 14. |
| `GEMINI_MODEL` | Optional model override. |
| `HANDOFF_TIMEOUT_MIN`, `PAYMENT_REMINDER_1_HOURS`, `PAYMENT_REMINDER_2_HOURS`, `PAYMENT_DEADLINE_HOURS`, `AUTO_CANCEL_UNPAID`, `FOLLOWUP_1_MINUTES`, `FOLLOWUP_2_HOURS` | Same timings as the demo, for every shop. |

WhatsApp tokens, phone ids, Gemini keys and owner numbers are **not** env vars any more: each shop saves its own.

## Scripts
- `node scripts/create-super-admin.js you@syetalabs.org "Name"`: create or promote a super admin.
- `OLD_DATABASE_URL=... node scripts/import-demo.js --name "Lanka Bag House" --owner-email you@... --owner-numbers 9477...`:
  copy the old demo bot's orders, chats, catalog and settings into a new shop (reads the old database only).

## Tests
`npm test` needs a Postgres it can create databases on (`TEST_DATABASE_URL`, default
`postgres://postgres@127.0.0.1:55432/postgres`). It makes a throwaway database, runs the whole bot against a
fake WhatsApp and Gemini, checks two shops can't see each other, and drops the database.

## What every shop gets (from the demo)
- **Ad click → product card.** Click-to-WhatsApp ad messages carry the ad info. The bot matches it to a bag
  (`ad_ids` or `ad_keywords` in `data/catalog.json`) and sends its photo, price, colours and an **Order** button.
  Test without an ad: send `/ad LB-001`.
- **Catalog browsing** with tappable lists and buttons (instant, no AI call).
- **Voice notes.** Sinhala, Tamil, English or mixed voice notes are transcribed by Gemini and answered like a typed message, in the language spoken.
- **Photo search.** Customer sends a bag photo → Gemini compares it with each bag's `look` description.
- **Correct prices.** Prices, stock, delivery fee and totals come from code, never from the AI.
- **Orders.** Cart → delivery details → summary → customer confirms → order `ORD-1001` is saved, stock is reserved.
- **Invoice + bank details** are sent automatically (PDF), or a COD confirmation.
- **Payment slip.** Customer sends the slip photo → order becomes "slip received" and the owner gets the photo.
- **Owner confirms from WhatsApp** (from a number in `OWNER_NUMBERS`): `paid ORD-1001`, `shipped ORD-1001 <tracking>`,
  `delivered ORD-1001`, `cancel ORD-1001`, `orders`, `stock LB-001 Black 10`, `chats`, `reply 9477xxxxxxx <msg>`, `pause/resume 9477xxxxxxx`, `help`.
  The customer gets a WhatsApp message on every change.
- **Order tracking.** "ORD-1001 koheda?" → status, tracking, expected delivery. Customers only see their own orders.
- **Human handoff.** The bot pauses that chat (no replies, no "typing…") and alerts the owner. Staff answer with
  `reply 9477xxxxxxx <message>` on WhatsApp or from `/admin` ("Chats waiting for staff"), then `resume`. If no staff member
  writes for `HANDOFF_TIMEOUT_MIN` minutes (default 30, `0` = never), the bot takes over again and apologises for the wait.
- **Admin dashboard** at `/admin` (login: `ADMIN_USERNAME`, default `admin`, and `ADMIN_PASSWORD`):
  - **Orders** with tabs (awaiting payment, slip to check, to ship, shipped…), order page with slip photo, status buttons, invoice PDF, and **manual orders** that reserve stock.
  - **Products**: add / edit / hide / delete, colours and stock, photo upload (kept in the database), categories.
  - **Customers**: chat history, reply as the shop, pause/resume the bot, reminders on/off.
  - **Settings**: shop name and details, delivery fees, payment methods and bank, policies, and **chatbot rules / extra info** that the bot follows.
- **Payment reminders.** Unpaid bank-transfer orders get a reminder with the bank details after 3 h and a
  "reserved until …" message after 20 h; after 24 h the order is auto-cancelled and stock released (owner is told).
- **Follow-ups.** A customer who goes quiet with something in the cart gets a nudge with a *Complete order* button
  after 1 h and a last one after 20 h; someone who only looked at a bag gets one nudge after 2 h.
  Customers can type *stop* / *start*. Everything stays inside WhatsApp's 24 h window, so no templates are needed.
  Timing env vars: `PAYMENT_REMINDER_1_HOURS`, `PAYMENT_REMINDER_2_HOURS`, `PAYMENT_DEADLINE_HOURS`,
  `AUTO_CANCEL_UNPAID` (`false` to disable), `FOLLOWUP_1_MINUTES`, `FOLLOWUP_2_HOURS`.
  The check runs every 5 min while the server is awake, and `.github/workflows/reminders.yml` calls `/cron` every 30 min.
- Message batching (several quick messages → one reply) and fast Gemini settings from v2 are kept.


## Next phases
See the build plan: bot per shop (phase 2), flexible catalog with variants (3), onboarding, plans and super
admin screens (4), pilot (5).
