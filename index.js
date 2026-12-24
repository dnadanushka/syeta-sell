// Syeta Sell: AI WhatsApp sales assistant for many shops — Meta Cloud API + Gemini.
// Each shop connects its own WhatsApp number and Gemini key. Every webhook, dashboard request
// and background job runs inside tenant.run(shop), so shops never see each other's data.
// Run: npm install && npm start   (Node 18+, needs DATABASE_URL and MASTER_KEY)

const express = require("express");
const crypto = require("crypto");
const path = require("path");
const wa = require("./lib/whatsapp");
const gemini = require("./lib/gemini");
const shop = require("./lib/shop");
const followups = require("./lib/followups");
const templates = require("./lib/templates");
const store = require("./lib/store");
const tenant = require("./lib/tenant");
const platform = require("./lib/platform");
const meta = require("./lib/meta");
const plans = require("./lib/plans");
const { money } = require("./lib/invoice");

const { BATCH_WAIT_MS = "2500", PORT = 3000, CRON_SECRET = "" } = process.env;
const WAIT = Number(BATCH_WAIT_MS);
const MAX_HISTORY = 16; // messages of chat memory kept per customer
const MAX_TOOL_ROUNDS = 6;

const app = express();
app.use(express.json({ verify: (req, _res, buf) => (req.rawBody = buf) }));
app.use(express.urlencoded({ extended: false }));
// Product photos: uploaded ones are kept in the shop's database, the demo ones are files.
app.get("/s/:slug/products/:file", async (req, res, next) => {
  const id = await platform.shopIdBySlug(req.params.slug);
  if (!id) return res.sendStatus(404);
  const t = await platform.loadTenant(id);
  const img = await tenant.run(t, () => store.get("img:" + req.params.file));
  if (!img) return next();
  res.set("Content-Type", img.mime).set("Cache-Control", "public, max-age=86400").send(Buffer.from(img.data, "base64"));
});
// Public shop page (trust profile): who the shop is, how delivery and payment work, policies, links.
app.get("/s/:slug", async (req, res) => {
  const id = await platform.shopIdBySlug(req.params.slug);
  if (!id) return res.status(404).send("Shop not found");
  const t = await platform.loadTenant(id);
  if (!t || t.status === "paused" || t.shop?.trust?.show_page === false) return res.status(404).send("Shop not found");
  res.set("Cache-Control", "public, max-age=300").send(require("./lib/profile").render(t));
});
app.use("/s/:slug/products", express.static(path.join(__dirname, "public", "products"), { maxAge: "1d" }));

const log = (...a) => console.log(new Date().toISOString(), tenant.tryCurrent()?.slug || "-", ...a);
const mem = () => tenant.current().mem; // per shop: message ids seen, message batches per customer

// ---------- Webhook ----------
// Each shop's Meta app points its webhook at /wa/<shop id> with the shop's own verify code.
app.get("/wa/:shopId", async (req, res) => {
  const row = await platform.getShopRow(req.params.shopId).catch(() => null);
  if (row && req.query["hub.mode"] === "subscribe" && req.query["hub.verify_token"] === row.settings?.verify_token) {
    return res.status(200).send(req.query["hub.challenge"]);
  }
  res.sendStatus(403);
});

function signatureOk(req, secret) {
  if (!secret) return true; // shops are asked to add their app secret; until then, accept
  const sig = req.get("x-hub-signature-256") || "";
  const expected = "sha256=" + crypto.createHmac("sha256", secret).update(req.rawBody || "").digest("hex");
  return sig.length === expected.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
}

app.post("/wa/:shopId", async (req, res) => {
  const t = await platform.loadTenant(req.params.shopId).catch(() => null);
  if (!t) return res.sendStatus(404);
  if (!signatureOk(req, t.keys.appSecret)) return res.sendStatus(401);
  res.sendStatus(200); // ack immediately
  tenant.run(t, () => dispatch(req.body));
});

// One shared webhook for Syeta Sell's own Meta app (one-click connect / Embedded Signup).
// Every connected shop's messages arrive here; they're routed to the shop by phone number id.
app.get("/webhook", (req, res) => {
  if (req.query["hub.mode"] === "subscribe" && req.query["hub.verify_token"] === meta.verifyToken()) return res.status(200).send(req.query["hub.challenge"]);
  res.sendStatus(403);
});
app.post("/webhook", async (req, res) => {
  const secret = meta.appSecret();
  if (secret && !signatureOk(req, secret)) return res.sendStatus(401);
  // Split the delivery by number, so each shop only ever sees its own changes
  const byPhone = new Map();
  for (const e of req.body?.entry || []) for (const c of e.changes || []) {
    const pid = c.value?.metadata?.phone_number_id;
    if (!pid) { if (c.field && c.field !== "messages") log("meta webhook:", c.field, JSON.stringify(c.value || {}).slice(0, 300)); continue; }
    if (!byPhone.has(pid)) byPhone.set(pid, []);
    byPhone.get(pid).push(c);
  }
  const routed = [];
  for (const [pid, changes] of byPhone) {
    const id = await platform.shopIdByPhone(pid);
    const t = id && (await platform.loadTenant(id));
    if (!t) { log("webhook for unknown number", pid); continue; }
    if (!secret && !signatureOk(req, t.keys.appSecret)) return res.sendStatus(401);
    routed.push([t, { entry: [{ changes }] }]);
  }
  res.sendStatus(200); // ack immediately
  for (const [t, body] of routed) tenant.run(t, () => dispatch(body));
});

function dispatch(body) {
  const t = tenant.current();
  if (t.status === "paused") return log("shop paused, message ignored");
  if (plans.trialOver(t)) return log("trial ended, message ignored");
  for (const entry of body?.entry || []) {
    for (const change of entry.changes || []) {
      const value = change.value || {};
      // WhatsApp Business app (Coexistence): the owner's replies from the app, old chats and contacts
      if (change.field === "smb_message_echoes") { for (const m of value.message_echoes || []) if (!mem().seen.has(m.id)) { mem().seen.add(m.id); shop.ownerAppReply(m).catch((e) => console.error("echo error:", e)); } continue; }
      if (change.field === "history") { shop.importHistory(value.history || []).catch((e) => console.error("history error:", e)); continue; }
      if (change.field === "smb_app_state_sync") { shop.syncContacts(value.state_sync || []).catch((e) => console.error("contacts error:", e)); continue; }
      const names = Object.fromEntries((value.contacts || []).map((c) => [c.wa_id, c.profile?.name]));
      for (const msg of value.messages || []) {
        if (mem().seen.has(msg.id)) continue;
        mem().seen.add(msg.id);
        if (mem().seen.size > 5000) mem().seen.clear();
        onIncoming(msg, names[msg.from]).catch((e) => console.error("incoming error:", e));
      }
    }
  }
}

// Turn any WhatsApp message into { text, mediaId, tap, referral }
function parse(msg) {
  const out = { id: msg.id, referral: msg.referral || null };
  switch (msg.type) {
    case "text":
      out.text = msg.text.body.trim();
      break;
    case "image":
      out.mediaId = msg.image.id;
      out.text = msg.image.caption || "";
      break;
    case "interactive": {
      const r = msg.interactive.button_reply || msg.interactive.list_reply || {};
      out.tap = r.id;
      out.text = `[tapped: ${r.title}]`;
      break;
    }
    case "button": // quick reply on a template message
      out.tap = msg.button.payload;
      out.text = `[tapped: ${msg.button.text}]`;
      break;
    case "audio": // voice notes and audio files
      out.audioId = msg.audio.id;
      out.text = "[sent a voice note]";
      break;
    case "location":
      out.text = `[shared location: ${msg.location.name || ""} ${msg.location.address || ""} (${msg.location.latitude}, ${msg.location.longitude})]`;
      break;
    case "sticker":
    case "reaction":
      out.ignore = true;
      break;
    default:
      out.text = `[sent a ${msg.type} message]`;
  }
  return out;
}

async function onIncoming(msg, profileName) {
  const from = msg.from;
  await templates.touch(from); // they wrote to us: 24h window open
  const m = parse(msg);
  if (m.ignore) return;
  log("in", from, msg.type, JSON.stringify(m.text || m.tap || ""));

  // Commands
  const lower = (m.text || "").toLowerCase();
  if (lower === "/reset") {
    mem().users.delete(from);
    await shop.resetSession(from);
    return wa.sendText(from, "Memory and cart cleared. Let's start fresh!");
  }
  if (shop.owners.includes(from) && (await ownerCommand(from, m.text || ""))) return;
  // Reminder opt-out / opt-in
  if (/^(stop|unsubscribe)$/i.test(lower) || /^(start)$/i.test(lower)) {
    const st = await shop.getSession(from);
    st.no_followups = /^(stop|unsubscribe)$/i.test(lower);
    await shop.saveSession(st);
    return wa.sendText(from, st.no_followups ? "Okay, we won't send you reminders 👍 (type *start* to turn them back on). You can still chat with us anytime." : "Reminders are on again 👍");
  }
  // Test helper: "/ad LB-001" pretends you came from a Facebook ad for that bag
  const fakeAd = lower.match(/^\/ad\s+(\S+)/);
  if (fakeAd) {
    m.referral = { source_type: "ad", source_id: "test", headline: fakeAd[1].toUpperCase(), body: "" };
    m.text = "Hi! I saw your ad. Can I get more info on this?";
  }

  // Chat handed to staff: keep the message for context, stay quiet (no "typing...")
  const sess = await shop.getSession(from);
  if (shop.handoffActive(sess)) {
    wa.markRead(msg.id);
    sess.last_customer_at = new Date().toISOString();
    if (/^(bot|assistant|බොට්)$/i.test((m.text || "").trim())) {
      sess.paused = false;
      sess.auto_resumed = true; // AI apologises for the wait and carries on
      await shop.saveSession(sess);
      log("customer resumed bot", from);
    } else {
      shop.remember(sess, "user", (m.mediaId ? "[sent a photo] " : "") + (m.text || ""));
      sess.history = sess.history.slice(-MAX_HISTORY);
      // Let the customer know they're not being ignored (at most every 10 min)
      const last = Date.parse(sess.waiting_note_at || 0) || 0;
      if (Date.now() - last > 10 * 60 * 1000) {
        sess.waiting_note_at = new Date().toISOString();
        await wa.sendText(from, "🙏 A team member has been notified and will reply here soon.\nType *bot* if you'd like to keep chatting with our assistant meanwhile.");
      }
      await shop.saveSession(sess);
      log("paused chat, message kept for staff", from);
      return;
    }
  }

  const u = mem().users.get(from) || { pending: [], timer: null, busy: false };
  mem().users.set(from, u);
  u.pending.push(m);
  u.profileName = profileName;
  wa.typing(msg.id);
  clearTimeout(u.timer);
  // Button taps feel instant, so don't wait as long for them
  u.timer = setTimeout(() => flush(from), m.tap ? 300 : WAIT);
}

async function flush(from) {
  const u = mem().users.get(from);
  if (!u || !u.pending.length || u.busy) return;
  const batch = u.pending.splice(0);
  u.busy = true;
  const t0 = Date.now();
  try {
    await handleBatch(from, batch, u.profileName);
    log("out", from, `${batch.length} msg(s) -> done in ${Date.now() - t0}ms`);
  } catch (e) {
    console.error("handle error:", e);
    await wa.sendText(from, "Sorry, something went wrong on our side. Please try again in a moment 🙏");
  } finally {
    u.busy = false;
    if (u.pending.length) {
      clearTimeout(u.timer);
      u.timer = setTimeout(() => flush(from), WAIT);
    }
  }
}

async function handleBatch(from, batch, profileName) {
  const s = await shop.getSession(from);
  if (profileName) s.profile_name = profileName;
  s.last_customer_at = new Date().toISOString(); // opens WhatsApp's 24h window
  s.followups = 0; // they're active again, so restart the follow-up sequence

  // A human took over this chat: stay quiet (staff send "resume <number>", or it times out)
  if (shop.handoffActive(s)) {
    await shop.saveSession(s);
    return;
  }
  let resumeNote = "";
  if (s.auto_resumed) {
    s.auto_resumed = false;
    resumeNote = "[System: the chat was handed to staff but nobody replied in time, so you are back. Apologise briefly for the wait, then help. If it still needs a person, say the team will contact them and don't call call_staff again.]";
  }

  // Customer arrived from a Click-to-WhatsApp ad: show that bag straight away
  const ref = batch.find((m) => m.referral)?.referral;
  let adNote = "";
  if (ref) {
    s.referral = { source_id: ref.source_id, headline: ref.headline, body: ref.body, source_url: ref.source_url };
    const p = plans.has("ad_card") ? shop.productFromReferral(ref) : null;
    if (p) {
      s.focus = p.id;
      await shop.sendProductCard(from, p);
      adNote = `[System: customer came from our Facebook ad for ${p.id} ${p.name}. Its product card is already sent.]`;
    } else {
      adNote = `[System: customer came from a Facebook ad: "${ref.headline || ""} ${ref.body || ""}". Work out which bag it was about, or ask.]`;
    }
  }

  // Instant answers for simple button taps (no AI needed)
  if (batch.length === 1 && batch[0].tap && !ref) {
    const tap = batch[0].tap;
    if (tap === "menu") { await shop.sendCategoryMenu(from); return shop.saveSession(s); }
    if (/^cod(ok|no):/.test(tap)) {
      const r = await shop.handleCodTap(from, tap);
      shop.remember(s, "user", batch[0].text);
      shop.remember(s, "model", `[COD order ${r}]`);
      return shop.saveSession(s);
    }
    if (tap.startsWith("cat:") && (await shop.sendCategoryList(from, tap.slice(4)))) return shop.saveSession(s);
    if (tap.startsWith("prod:")) {
      const p = shop.findProduct(tap.slice(5));
      if (p) { s.focus = p.id; await shop.sendProductCard(from, p); return shop.saveSession(s); }
    }
  }

  // Voice notes -> text (Sinhala, Tamil, English or mixed), in parallel
  await Promise.all(batch.filter((m) => m.audioId).map(async (m) => {
    try {
      const audio = await wa.downloadMedia(m.audioId);
      const said = await transcribe(audio);
      log("voice", from, JSON.stringify(said));
      m.text = said ? `[voice note] ${said}` : "[sent a voice note that was silent or unclear. Kindly ask them to repeat or type it.]";
    } catch (e) {
      console.error("voice note failed:", e.message);
      m.text = "[sent a voice note that could not be played. Kindly ask them to send it again or type it.]";
    }
  }));

  // Build the user's turn: all texts + the latest photo
  const texts = batch.map((m) => {
    if (m.tap === "checkout") return "I want to complete my order now.";
    if (m.tap?.startsWith("order:")) {
      const p = shop.findProduct(m.tap.slice(6));
      return p ? `I want to order the ${p.name} (${p.id}).` : m.text;
    }
    return m.text;
  }).filter(Boolean);
  if (adNote) texts.unshift(adNote);
  if (resumeNote) texts.unshift(resumeNote);
  const photoMsg = [...batch].reverse().find((m) => m.mediaId);
  if (photoMsg && !plans.has("photo_search")) texts.push("[System: this shop's plan has no photo search. If it looks like a payment slip, record it; otherwise ask the customer to tell you in words what they are looking for.]");
  let photo = null;
  if (photoMsg) {
    try {
      photo = await wa.downloadMedia(photoMsg.mediaId);
      texts.push("[Customer sent the photo above]");
    } catch (e) {
      console.error("photo download failed:", e.message);
      texts.push("[Customer sent a photo but it could not be opened. Ask them to send it again.]");
    }
  }

  const userParts = [];
  if (photo) userParts.push({ inline_data: { mime_type: photo.mime, data: photo.buffer.toString("base64") } });
  userParts.push({ text: texts.join("\n") || "(no text)" });

  // Monthly AI reply limit of the shop's plan
  if (!(await plans.useAI())) {
    log("AI limit reached", from);
    const today = new Date().toISOString().slice(0, 10);
    if (s.limit_notice !== today) {
      s.limit_notice = today;
      await wa.sendText(from, `Thank you for your message 🙏 Our team will reply to you shortly.${shop.shop.phone ? ` You can also call us on ${shop.shop.phone}.` : ""}`);
      const flag = "usage:ai_alert:" + plans.month();
      if (!(await store.get(flag))) {
        await store.set(flag, true);
        await shop.notifyOwners(`⚠️ Your Syeta Sell plan's ${plans.limit("ai_replies")} AI replies for this month are used up, so the bot is only sending a short "we'll reply soon" message. Reply to customers from the dashboard, or upgrade your plan.`);
      }
    }
    shop.remember(s, "user", texts.join("\n"));
    return shop.saveSession(s);
  }

  // AI loop with tools
  const system = await shop.systemPrompt(s);
  const contents = s.history.map((h) => ({ role: h.role, parts: h.parts.map((x) => ({ ...x })) }));
  if (contents.length && contents[contents.length - 1].role === "user") {
    // messages kept while the chat was with staff: merge them into this turn
    const prev = contents.pop();
    userParts[userParts.length - 1].text = prev.parts[0].text + "\n" + userParts[userParts.length - 1].text;
  }
  contents.push({ role: "user", parts: userParts });
  let reply = "";
  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const content = await gemini.generate({ system, contents, tools: shop.tools() });
    contents.push(content);
    const calls = content.parts.filter((p) => p.functionCall);
    const text = content.parts.filter((p) => p.text && !p.thought).map((p) => p.text).join("").trim();
    if (!calls.length) { reply = text; break; }
    if (text) await wa.sendText(from, text); // text said alongside a tool call
    const responses = [];
    for (const c of calls) {
      const { name, args = {} } = c.functionCall;
      let result;
      try {
        result = await shop.runTool(name, args, { session: s, photo });
      } catch (e) {
        console.error(`tool ${name} failed:`, e);
        result = { error: "Tool failed: " + e.message };
      }
      log("tool", from, name, JSON.stringify(args), "->", JSON.stringify(result).slice(0, 200));
      responses.push({ functionResponse: { name, ...(c.functionCall.id ? { id: c.functionCall.id } : {}), response: result } });
    }
    contents.push({ role: "user", parts: responses });
  }

  if (reply) await wa.sendText(from, reply);

  // Remember only plain text (no photos / tool calls) to keep memory small and fast
  shop.remember(s, "user", (photo ? "[sent a photo] " : "") + texts.join("\n"));
  if (reply) shop.remember(s, "model", reply);
  s.history = s.history.slice(-MAX_HISTORY);
  while (s.history.length && s.history[0].role !== "user") s.history.shift();
  await shop.saveSession(s);
}

// ---------- Voice notes ----------
const TRANSCRIBE_PROMPT =
  "You transcribe WhatsApp voice notes sent to a Sri Lankan shop. The speaker may use Sinhala, Tamil, English, " +
  "or a mix (e.g. Sinhala with English words). Write exactly what was said, in the language and script it was " +
  "spoken (Sinhala in Sinhala script, Tamil in Tamil script, English words in English). Keep product names, " +
  "numbers, colours and addresses exactly. Output ONLY the transcript, no quotes or notes. If there is no " +
  "speech or it is impossible to understand, output an empty line.";
const MAX_AUDIO_BYTES = 8 * 1024 * 1024;

async function transcribe({ buffer, mime }) {
  if (buffer.length > MAX_AUDIO_BYTES) throw new Error("voice note too long");
  const content = await gemini.generate({
    system: TRANSCRIBE_PROMPT,
    contents: [{
      role: "user",
      parts: [
        // WhatsApp voice notes are "audio/ogg; codecs=opus"; Gemini wants the plain type
        { inline_data: { mime_type: (mime || "audio/ogg").split(";")[0].trim(), data: buffer.toString("base64") } },
        { text: "Transcribe this voice note." },
      ],
    }],
  });
  return content.parts.filter((p) => p.text && !p.thought).map((p) => p.text).join("").trim().replace(/^["“]|["”]$/g, "");
}

// ---------- Owner commands (sent from an OWNER_NUMBERS WhatsApp) ----------
const OWNER_HELP = `Owner commands:
orders – open orders
order ORD-1001 – details
paid ORD-1001 – confirm payment
cod ORD-1001 – confirm COD order
shipped ORD-1001 [tracking] – mark shipped
delivered ORD-1001
cancel ORD-1001 [reason]
stock LB-001 Black 10 – set stock
chats – chats waiting for staff
reply 9477xxxxxxx <message> – message a customer as the shop
pause 9477xxxxxxx / resume 9477xxxxxxx – bot off/on for a chat
help`;

async function ownerCommand(from, text) {
  const t = text.trim().replace(/^[#/]/, "");
  let m;
  if (/^(help|commands)$/i.test(t)) return wa.sendText(from, OWNER_HELP), true;
  if (/^orders$/i.test(t)) {
    const open = (await shop.listOrders()).filter((o) => !["delivered", "cancelled"].includes(o.status)).slice(0, 20);
    await wa.sendText(from, open.length ? open.map(shop.orderLine).join("\n") : "No open orders 🎉");
    return true;
  }
  if ((m = t.match(/^order\s+(ord-\d+)$/i))) {
    const o = await shop.getOrder(m[1]);
    await wa.sendText(from, o
      ? `${shop.orderLine(o)}\n${o.items.map((i) => `${i.qty} x ${i.name} (${i.color})`).join("\n")}\n${o.customer.address}, ${o.customer.city}\n+${o.wa_id}`
      : "Not found");
    return true;
  }
  if ((m = t.match(/^(paid|cod|shipped|delivered|cancel)\s+(ord-\d+)\s*(.*)$/i))) {
    const status = { paid: "paid", cod: "cod_confirmed", shipped: "shipped", delivered: "delivered", cancel: "cancelled" }[m[1].toLowerCase()];
    const r = await shop.setOrderStatus(m[2], status, m[3]);
    await wa.sendText(from, r.error || `✅ ${r.order.id} → ${shop.STATUS_TEXT[status]}. ${r.sent_as === "template" ? "Customer notified (template, outside 24h)." : r.sent_as ? "Customer notified." : "⚠️ Customer could NOT be notified (outside 24h and template not approved yet)."}`);
    return true;
  }
  if ((m = t.match(/^stock\s+(\S+)\s+(\S+)\s+(\d+)$/i))) {
    const p = shop.findProduct(m[1]);
    const color = p && shop.findColor(p, m[2]);
    if (!color) return wa.sendText(from, "Unknown product or colour"), true;
    await shop.setStock(p, color, Number(m[3]));
    await wa.sendText(from, `✅ ${p.name} ${color}: ${m[3]} in stock`);
    return true;
  }
  if ((m = t.match(/^(pause|resume)\s+\+?(\d{9,15})$/i))) {
    if (m[1].toLowerCase() === "pause") await shop.pauseChat(m[2], "paused by staff");
    else await shop.resumeChat(m[2]);
    await wa.sendText(from, `Bot ${m[1].toLowerCase() === "pause" ? "paused" : "resumed"} for +${m[2]}`);
    return true;
  }
  if ((m = t.match(/^reply\s+\+?(\d{9,15})\s+([\s\S]+)$/i))) {
    const ok = await shop.staffReply(m[1], m[2].trim());
    await wa.sendText(from, ok ? `✉️ Sent to +${m[1]}. Bot stays paused there; send "resume ${m[1]}" when done.` : `Couldn't send to +${m[1]} (WhatsApp only allows replies within 24h of their last message).`);
    return true;
  }
  if (/^chats$/i.test(t)) {
    const w = await shop.waitingChats();
    await wa.sendText(from, w.length ? w.map((s) => `+${s.wa_id} – ${s.handoff_reason || ""}`).join("\n") : "No chats waiting for staff");
    return true;
  }
  return false; // not a command: owner is chatting like a customer (handy for testing)
}

// ---------- Admin dashboard (/admin, see lib/admin.js) ----------
app.use("/admin", require("./lib/admin"));

// ---------- Reminders & follow-ups ----------
// Called by a GitHub Action every 30 min (also wakes the free Render server). Safe to call
// any time: it only sends messages that are due, and each one only once.
// Runs every shop that isn't paused, one after another.
async function runAllShops(job) {
  const out = {};
  for (const id of await platform.listShopIds({ status: ["trial", "active"] })) {
    try {
      const t = await platform.loadTenant(id);
      out[t.slug] = await tenant.run(t, job);
    } catch (e) {
      out[id] = { error: e.message };
      console.error("shop job error", id, e.message);
    }
  }
  return out;
}
app.get("/cron", async (req, res) => {
  if (CRON_SECRET && req.query.key !== CRON_SECRET) return res.sendStatus(403);
  res.json(await runAllShops(() => followups.runDue()));
});

// ---------- Server ----------
app.get("/", (_req, res) => res.redirect("/admin"));
app.get("/health", (_req, res) => res.json({ ok: true }));
if (require.main === module) {
  setInterval(() => runAllShops(() => followups.runDue()).catch(() => {}), 5 * 60 * 1000); // while awake
  // create the 24h+ update templates for every connected shop that doesn't have them yet
  runAllShops(() => (tenant.current().keys.wabaId ? templates.ensureTemplates() : null)).catch(() => {});
  app.listen(PORT, () => console.log(`Syeta Sell listening on :${PORT} (model ${gemini.MODEL}, batch wait ${WAIT}ms)`));
}
app.runAllShops = runAllShops;
module.exports = app;
