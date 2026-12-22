// Automatic messages that bring customers back:
//  1. Payment reminders for unpaid bank-transfer orders, then auto-cancel after the deadline.
//  2. Follow-ups for customers who went quiet with something in their cart (or after looking at a bag).
//
// WhatsApp only allows normal (non-template) messages within 24 hours of the customer's
// last message, so every message here is timed to go out inside that window.
// runDue() is called every few minutes while the server is awake, and by GET /cron
// (a GitHub Action calls it every 30 minutes, which also wakes Render's free server).

const store = require("./store");
const wa = require("./whatsapp");
const shop = require("./shop");
const { money } = require("./invoice");

const H = 3600 * 1000, M = 60 * 1000;
const num = (v, d) => (v === undefined || v === "" ? d : Number(v));
const cfg = () => ({
  pay1: num(process.env.PAYMENT_REMINDER_1_HOURS, 3) * H,  // first payment reminder
  pay2: num(process.env.PAYMENT_REMINDER_2_HOURS, 20) * H, // last reminder before the deadline
  deadline: num(process.env.PAYMENT_DEADLINE_HOURS, shop.shop.policies.payment_deadline_hours || 24) * H,
  autoCancel: process.env.AUTO_CANCEL_UNPAID !== "false",
  fu1: num(process.env.FOLLOWUP_1_MINUTES, 60) * M,        // first nudge after going quiet
  fu2: num(process.env.FOLLOWUP_2_HOURS, 20) * H,          // second (last) nudge, cart only
  window: 23.5 * H,                                         // stay inside WhatsApp's 24h window
});

const t = (iso) => Date.parse(iso || 0) || 0;
const fmtTime = (ms) => new Date(ms).toLocaleString("en-GB", { timeZone: "Asia/Colombo", weekday: "short", hour: "numeric", minute: "2-digit", hour12: true });
const firstName = (s) => String(s.customer?.name || s.profile_name || "").trim().split(/\s+/)[0];

let running = false;

// COD orders the customer hasn't confirmed: one reminder with the buttons, then cancel at the deadline.
async function codDue(o, now, c, sessions, done) {
  const age = now - t(o.created_at);
  const s = sessions.get(o.wa_id);
  if (c.autoCancel && age >= c.deadline) {
    await shop.setOrderStatus(o.id, "cancelled", `not confirmed within ${Math.round(c.deadline / H)} hours`);
    await notifyOwners(`⌛ ${o.id} (COD ${money(o.total)}) cancelled – the customer never confirmed. Stock released.`);
    done.cancelled++;
    return;
  }
  const inWindow = now - t(s?.last_customer_at || o.created_at) < c.window;
  if ((o.cod_reminders || 0) > 0 || age < c.pay1 || s?.paused || !inWindow) return;
  if (await shop.sendCodConfirm(o, "⏰ Just checking – ")) {
    o.cod_reminders = 1;
    await store.set("order:" + o.id, o);
    done.payment_reminders++;
  }
}

async function runDue(now = Date.now()) {
  if (running) return { skipped: true };
  running = true;
  const done = { payment_reminders: 0, cancelled: 0, followups: 0 };
  try {
    const c = cfg();
    const sessions = new Map((await store.list("session:")).map((s) => [s.wa_id, s]));

    // ---- 1. Unpaid orders ----
    for (const o of await shop.listOrders()) {
      if (o.status === "cod_pending") { await codDue(o, now, c, sessions, done); continue; }
      if (o.status !== "awaiting_payment") continue;
      const age = now - t(o.created_at);
      const s = sessions.get(o.wa_id);
      const inWindow = now - t(s?.last_customer_at || o.created_at) < c.window;
      const sent = o.payment_reminders || 0;

      if (c.autoCancel && age >= c.deadline) {
        await shop.setOrderStatus(o.id, "cancelled", `not paid within ${Math.round(c.deadline / H)} hours`);
        await notifyOwners(`⌛ ${o.id} (${money(o.total)}) auto-cancelled – not paid in time. Stock released.`);
        done.cancelled++;
        continue;
      }
      if (s?.paused || !inWindow) continue;

      let text = null;
      if (sent === 0 && age >= c.pay1 && age < c.pay2) {
        const b = shop.shop.bank;
        text =
          `Hi${firstName(s || {}) ? " " + firstName(s) : ""} 👋 Just a reminder about your order *${o.id}* – *${money(o.total)}*.\n\n` +
          `🏦 ${b.bank} – ${b.branch}\n👤 ${b.account_name}\n🔢 *${b.account_number}*\nReference: *${o.id}*\n\n` +
          `Once paid, send a photo of the slip here 📸. Any questions? Just reply.`;
      } else if (sent <= 1 && age >= c.pay2) {
        text =
          `⏰ Your bag is reserved until *${fmtTime(t(o.created_at) + c.deadline)}*. ` +
          `Please complete the payment of *${money(o.total)}* for order *${o.id}* and send the slip, or reply if you'd like to switch to cash on delivery or need help.`;
      }
      if (text && (await wa.sendText(o.wa_id, text))) {
        o.payment_reminders = sent + 1;
        await store.set("order:" + o.id, o);
        if (s) { shop.remember(s, "model", text); await shop.saveSession(s); }
        done.payment_reminders++;
      }
    }

    // ---- 2. Customers who went quiet (a plan feature) ----
    for (const s of require("./plans").has("followups") ? sessions.values() : []) {
      if (s.paused || s.no_followups || shop.owners.includes(s.wa_id)) continue;
      const last = t(s.last_customer_at);
      if (!last) continue;
      const quiet = now - last;
      if (quiet >= c.window) continue;
      const sent = s.followups || 0;
      const hasCart = s.cart?.length > 0;
      const looking = !hasCart && s.focus;
      // the bot must have had the last word (otherwise we owe them a reply, not a nudge)
      if (s.history?.at(-1)?.role !== "model") continue;

      let msg = null;
      const name = firstName(s);
      if (hasCart && sent === 0 && quiet >= c.fu1) {
        const items = s.cart.map((i) => `${i.qty} x ${shop.findProduct(i.product_id)?.name || i.product_id} (${i.color})`).join(", ");
        msg = { body: `Hi${name ? " " + name : ""}! 👋 Your ${items} ${s.cart.length > 1 || s.cart[0].qty > 1 ? "are" : "is"} still waiting in your cart 🛒\nShall I complete the order for you?`, buttons: [{ id: "checkout", title: "✅ Complete order" }, { id: "menu", title: "Keep browsing" }] };
      } else if (hasCart && sent === 1 && quiet >= c.fu2) {
        const low = await lowStockNote(s.cart);
        msg = { body: `Last reminder from us 🙂 Your cart is still saved.${low} Reply *yes* to order, or *stop* if you don't want reminders.`, buttons: [{ id: "checkout", title: "✅ Complete order" }] };
      } else if (looking && sent === 0 && quiet >= c.fu1 * 2) {
        const p = shop.findProduct(s.focus);
        if (p) msg = { body: `Hi${name ? " " + name : ""}! Still thinking about the *${p.name}* (${money(p.price)})? 😊\nHappy to answer any questions – colours, size, delivery…`, buttons: [{ id: `order:${p.id}`, title: "🛒 Order this" }, { id: `cat:${p.category}`, title: "Similar bags" }] };
      }
      if (!msg) continue;
      if (await wa.sendButtons(s.wa_id, msg.body, msg.buttons)) {
        // re-read: the customer may have written while we were working
        const fresh = await shop.getSession(s.wa_id);
        if (t(fresh.last_customer_at) !== last) continue;
        fresh.followups = sent + 1;
        shop.remember(fresh, "model", msg.body);
        await shop.saveSession(fresh);
        done.followups++;
      }
    }
  } catch (e) {
    console.error("followups error:", e);
  } finally {
    running = false;
  }
  if (done.payment_reminders || done.cancelled || done.followups) console.log(new Date().toISOString(), "followups", JSON.stringify(done));
  return done;
}

async function lowStockNote(cart) {
  for (const i of cart) {
    const p = shop.findProduct(i.product_id);
    if (!p) continue;
    const left = await shop.getStock(p, i.color);
    if (left > 0 && left <= 3) return ` Only *${left}* left in ${i.color}!`;
  }
  return "";
}

const notifyOwners = (text) => shop.notifyOwners(text);

function start(everyMs = 5 * M) {
  const timer = setInterval(() => runDue().catch(() => {}), everyMs);
  timer.unref?.();
  return timer;
}

module.exports = { runDue, start };
