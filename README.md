# WhatsApp AI sales bot (bag shop demo)

Meta WhatsApp Cloud API + Gemini. A customer clicks a Facebook ad, lands in WhatsApp, and the bot
shows the bag from the ad, answers questions in Sinhala / Singlish / Tamil / English, takes the order,
sends a PDF invoice and bank details, collects the payment slip, and gives order updates.

## What it does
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

## Environment variables (Render → Environment)
| Name | Example | Notes |
|---|---|---|
| `WA_TOKEN`, `WA_PHONE_ID`, `VERIFY_TOKEN`, `GEMINI_API_KEY` | | same as before |
| `OWNER_NUMBERS` | `94719507754` | comma-separated; these numbers get alerts and can use owner commands |
| `WA_BUSINESS_ACCOUNT_ID` | `2249509822266657` | enables templates for updates after 24 h |
| `ADMIN_PASSWORD` | anything long | enables `/admin` |
| `ADMIN_USERNAME` | optional, default `admin` | dashboard login name |
| `DATABASE_URL` | `postgresql://...` | free Postgres from neon.tech. Without it, orders are lost when Render restarts |
| `PUBLIC_URL` | `https://whatsapp-ai-bot-3mau.onrender.com` | optional on Render (it sets `RENDER_EXTERNAL_URL`) – used for product photo links |
| `GEMINI_MODEL`, `GEMINI_FALLBACK_MODEL`, `BATCH_WAIT_MS`, `APP_SECRET` | | optional |

## Your shop's data
- `data/shop.json` – shop name, address, delivery fees, **bank details**, policies.
- `data/catalog.json` – categories and bags (price, colours with stock, description, `look`, photo, ad ids).
- `public/products/*.png` – product photos (the included ones are placeholders; replace with real photos, same file names).
- Shop settings and the catalog are copied from `data/*.json` into the database on first start; after that `/admin` is the place to edit them.

## Updates after 24 hours (templates)
WhatsApp only allows normal messages within 24 h of the person's last message. After that the bot sends
approved **utility templates** instead: `order_payment_received`, `order_confirmed_cod`, `order_shipped`,
`order_delivered`, `order_cancelled`, and `staff_alert` (owner alerts). With `WA_BUSINESS_ACCOUNT_ID` set
(the "Messaging account ID" on WhatsApp → API Setup) the bot creates any missing templates on startup; Meta
reviews them, usually within minutes. `/admin` shows their status and has a "Create missing / refresh" button.
Owner commands tell you whether the customer got a normal message or a template.

## Test
`npm test` runs an end-to-end simulation with a fake WhatsApp and fake Gemini.
