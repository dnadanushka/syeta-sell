// End-to-end simulation with a fake WhatsApp API and a fake Gemini.
// Run: npm test
const http = require("http");
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const sent = [];          // everything the bot sent to WhatsApp
const geminiCalls = [];   // every request the bot sent to Gemini
let script = [];
let typingCount = 0;
const metaCalls = [];       // calls to the fake Meta during one-click connect
const tplStore = [];          // templates "created" in the fake WhatsApp account
const expired = new Set();    // numbers whose 24h window is closed (fake 131047 errors)          // queued fake Gemini answers

const fake = http.createServer((req, res) => {
  let body = [];
  req.on("data", (c) => body.push(c));
  req.on("end", () => {
    body = Buffer.concat(body);
    const json = (o) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(o)); };
    if (req.url.includes(":generateContent")) {
      geminiCalls.push(JSON.parse(body));
      const next = script.shift() || { text: "ok" };
      const parts = next.calls ? next.calls.map((c) => ({ functionCall: c })) : [{ text: next.text }];
      return json({ candidates: [{ content: { role: "model", parts } }] });
    }
    if (req.url.includes("/222/message_templates")) {
      if (req.method === "POST") { const b = JSON.parse(body); tplStore.push({ name: b.name, language: b.language, status: "APPROVED", category: b.category, text: b.components[0].text }); return json({ id: "t" + tplStore.length, status: "PENDING" }); }
      return json({ data: tplStore });
    }
    // Embedded Signup (one-click connect) on the fake Meta
    if (req.url.includes("/oauth/access_token")) {
      const code = new URL(req.url, "http://x").searchParams.get("code");
      metaCalls.push("exchange:" + code);
      if (!/^GOOD/.test(code)) { res.statusCode = 400; return json({ error: { message: "Invalid verification code format." } }); }
      return json({ access_token: "BT_" + code });
    }
    if (req.url.includes("/debug_token")) return json({ data: { granular_scopes: [{ scope: "whatsapp_business_management", target_ids: ["88001"] }] } });
    if (req.url.includes("/88001/phone_numbers")) return json({ data: [{ id: "888", display_phone_number: "+94 71 000 0888", verified_name: "Galle Fashion", platform_type: "NOT_APPLICABLE" }] });
    if (req.url.includes("/77001/phone_numbers")) return json({ data: [{ id: "777", display_phone_number: "+94 71 000 0777", verified_name: "Galle Fashion", is_on_biz_app: true, platform_type: "CLOUD_API" }] });
    if (/\/(77001|88001)\/subscribed_apps/.test(req.url)) { metaCalls.push("subscribe:" + req.url.match(/(77001|88001)/)[1] + ":" + req.headers.authorization); return json({ success: true }); }
    if (/\/(777|888)\/register/.test(req.url)) { const b = JSON.parse(body); metaCalls.push("register:" + req.url.match(/(777|888)/)[1] + ":" + /^\d{6}$/.test(b.pin)); return json({ success: true }); }
    if (req.url.includes("/777/smb_app_data")) { metaCalls.push("sync:" + JSON.parse(body).sync_type); return json({ request_id: "rq1" }); }
    if (req.url.endsWith("/media")) { sent.push({ upload: body.length }); return json({ id: "MEDIA_UP" }); }
    if (req.url.endsWith("/messages")) {
      const b = JSON.parse(body);
      if (b.type !== "template" && expired.has(b.to)) { res.statusCode = 400; return json({ error: { code: 131047, message: "Re-engagement message" } }); }
      if (!b.status) sent.push(b); else typingCount++;
      return json({ messages: [{ id: "wamid.out" }] });
    }
    if (req.url.endsWith("/PHOTO1")) return json({ url: `http://127.0.0.1:${fake.address().port}/file/PHOTO1`, mime_type: "image/jpeg" });
    if (req.url.endsWith("/VOICE1")) return json({ url: `http://127.0.0.1:${fake.address().port}/file/VOICE1`, mime_type: "audio/ogg; codecs=opus" });
    if (req.url.endsWith("/file/VOICE1")) { res.setHeader("content-type", "audio/ogg"); return res.end(Buffer.from("OggS-fake-voice")); }
    if (req.url.endsWith("/file/PHOTO1")) { res.setHeader("content-type", "image/jpeg"); return res.end(Buffer.from([0xff, 0xd8, 0xff, 0xd9])); }
    res.statusCode = 404; res.end("{}");
  });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CUSTOMER = "94770000001", OWNER = "94719507754";

(async () => {
  await new Promise((r) => fake.listen(0, r));
  const base = `http://127.0.0.1:${fake.address().port}`;
  // A fresh Postgres database for this run (TEST_DATABASE_URL points at a server we may create databases on)
  const { Client } = require("pg");
  const adminUrl = process.env.TEST_DATABASE_URL || "postgres://postgres@127.0.0.1:55432/postgres";
  const dbName = "syeta_test_" + process.pid;
  const c0 = new Client({ connectionString: adminUrl }); await c0.connect(); await c0.query(`CREATE DATABASE ${dbName}`); await c0.end();
  Object.assign(process.env, {
    GRAPH_BASE: base, GEMINI_BASE: base, BATCH_WAIT_MS: "300", HANDOFF_TIMEOUT_MIN: "0.03",
    PUBLIC_URL: "https://bot.example.com", DATABASE_URL: adminUrl.replace(/\/[^/]*$/, "/" + dbName),
    MASTER_KEY: "11".repeat(32),
  });
  const app = require("../index.js");
  const store = require("../lib/store");
  const tenant = require("../lib/tenant");
  const platform = require("../lib/platform");
  // Shop A: the demo bag shop, connected to the fake WhatsApp + Gemini
  const tA = await platform.createShop({ name: "Lanka Bag House", seed: "demo", ownerNumbers: [OWNER] });
  await platform.updateConnection(tA.id, { phone_number_id: "111", waba_id: "222", wa_token: "t", gemini_key: "k" });
  await platform.loadTenant(tA.id, { fresh: true });
  const ownerUser = await platform.createUser({ email: "owner@lankabag.lk", name: "Owner", password: "ownerpass1" });
  await platform.addMember(ownerUser.id, tA.id, "owner");
  await tenant.run(tA, async () => {
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  const url = `http://127.0.0.1:${server.address().port}`;
  let n = 0;
  const hook = (from, msg) =>
    fetch(url + "/wa/" + tA.id, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ entry: [{ changes: [{ value: { contacts: [{ wa_id: from, profile: { name: "Kasun" } }], messages: [{ from, id: "m" + ++n, ...msg }] } }] }] }),
    });
  const text = (from, body, extra = {}) => hook(from, { type: "text", text: { body }, ...extra });
  const to = (who) => sent.filter((m) => m.to === who);
  const reset = () => { sent.length = 0; geminiCalls.length = 0; };
  // admin login -> session cookie
  const login = async () => {
    const r = await fetch(url + "/admin/login", { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "email=owner@lankabag.lk&password=ownerpass1" });
    return r.headers.get("set-cookie").split(";")[0];
  };
  let cookie;
  const admin = async (p, opts = {}) => fetch(url + "/admin" + p, { redirect: "manual", ...opts, headers: { cookie, ...(opts.headers || {}) } });
  const form = (p, data) => admin(p, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(data).toString() });
  let pass = 0;
  const ok = (name) => { pass++; console.log("✓", name); };

  await text(OWNER, "help"); // owner chatted recently, so alerts can be normal messages
  await sleep(200);
  // 1. Customer arrives from a Facebook ad for the Urban Laptop Backpack
  script = [{ text: "Hi Kasun! 👋 This one is very popular. Which colour do you like?" }];
  await text(CUSTOMER, "Hi! Can I get more info on this?", { referral: { source_type: "ad", source_id: "1203", headline: "Urban Laptop Backpack – USB port, water-resistant", body: "" } });
  await sleep(700);
  let card = to(CUSTOMER)[0];
  assert.equal(card.type, "interactive");
  assert.equal(card.interactive.header.image.link, "https://bot.example.com/s/lanka-bag-house/products/LB-001.png");
  assert.match(card.interactive.body.text, /Rs\. 6,950/);
  assert.equal(card.interactive.action.buttons[0].reply.id, "order:LB-001");
  assert.match(geminiCalls[0].contents.at(-1).parts.at(-1).text, /Facebook ad for LB-001/);
  assert.equal(to(CUSTOMER)[1].text.body, "Hi Kasun! 👋 This one is very popular. Which colour do you like?");
  ok("ad click -> product card with photo, price, Order button, then AI reply");

  // 2. Burst of 3 messages -> one Gemini call, one reply
  reset();
  script = [{ text: "Black has 12 in stock, Grey 6 😊" }];
  await text(CUSTOMER, "colors?"); await text(CUSTOMER, "black thiyenawada"); await text(CUSTOMER, "grey?");
  await sleep(800);
  assert.equal(geminiCalls.length, 1);
  assert.equal(to(CUSTOMER).length, 1);
  assert.match(geminiCalls[0].contents.at(-1).parts.at(-1).text, /colors\?\nblack thiyenawada\ngrey\?/);
  assert.match(geminiCalls[0].systemInstruction.parts[0].text, /LB-001 \| Urban Laptop Backpack .*Navy \(out of stock\)/);
  ok("3 quick messages -> 1 combined reply; system prompt has live stock");

  // 3. Button taps are instant (no AI)
  reset();
  await hook(CUSTOMER, { type: "interactive", interactive: { type: "button_reply", button_reply: { id: "cat:side-bags", title: "Similar bags" } } });
  await sleep(500);
  assert.equal(geminiCalls.length, 0);
  assert.equal(to(CUSTOMER)[0].interactive.type, "list");
  assert.equal(to(CUSTOMER)[0].interactive.action.sections[0].rows.length, 3);
  ok("category tap -> list of side bags without calling AI");

  // 4. Full order with tool calls
  reset();
  script = [
    { calls: [{ name: "add_to_cart", args: { product_id: "LB-001", color: "black", quantity: 2 } }] },
    { calls: [{ name: "save_delivery_details", args: { name: "Kasun Perera", address: "45 Temple Rd", city: "Nugegoda" } }, { name: "view_cart", args: {} }] },
    { text: "2 x Urban Laptop Backpack (Black) Rs. 13,900 + delivery Rs. 350 = *Rs. 14,250*. Confirm?" },
  ];
  await text(CUSTOMER, "2ක් black ඕන. Kasun Perera, 45 Temple Rd, Nugegoda");
  await sleep(800);
  const fr = geminiCalls[2].contents.at(-1).parts;
  assert.equal(fr[1].functionResponse.response.cart.total, 14250);
  ok("add_to_cart + delivery details -> correct total from code (Rs 14,250)");

  reset();
  script = [{ calls: [{ name: "place_order", args: { payment_method: "bank_transfer", customer_confirmed: true } }] }, { text: "Thank you! Your order *ORD-1001* is placed 🙏" }];
  await text(CUSTOMER, "ow confirm, bank transfer");
  await sleep(1200);
  const c = to(CUSTOMER);
  assert.ok(sent.some((m) => m.upload > 1000), "invoice PDF uploaded");
  assert.equal(c[0].type, "document");
  assert.equal(c[0].document.filename, "Invoice-ORD-1001.pdf");
  assert.match(c[1].text.body, /ORD-1001.*Rs\. 14,250\.00[\s\S]*000 1234 5678/);
  assert.match(c[2].text.body, /ORD-1001/);
  assert.match(to(OWNER)[0].text.body, /New order ORD-1001[\s\S]*From ad: Urban Laptop Backpack/);
  ok("place_order -> PDF invoice + bank details to customer, alert to owner");

  // stock went down
  reset();
  script = [{ text: "x" }];
  await text(CUSTOMER, "stock?");
  await sleep(600);
  assert.match(geminiCalls[0].systemInstruction.parts[0].text, /Black \| .*|Black, Grey/);
  assert.match(geminiCalls[0].systemInstruction.parts[0].text, /Their orders: ORD-1001/);
  ok("order remembered in customer context");

  // 5. Customer sends payment slip photo
  reset();
  script = [{ calls: [{ name: "record_payment_slip", args: { order_id: "ORD-1001" } }] }, { text: "Got your slip 🙏 We'll confirm shortly." }];
  await hook(CUSTOMER, { type: "image", image: { id: "PHOTO1", mime_type: "image/jpeg" } });
  await sleep(1000);
  assert.ok(geminiCalls[0].contents.at(-1).parts[0].inline_data, "photo sent to Gemini");
  assert.equal(to(OWNER)[0].type, "image");
  assert.match(to(OWNER)[0].image.caption, /paid ORD-1001/);
  ok("slip photo -> Gemini sees it, owner gets the slip with confirm instructions");

  // 6. Owner confirms by WhatsApp
  reset();
  await text(OWNER, "paid ORD-1001");
  await sleep(300);
  assert.match(to(CUSTOMER)[0].text.body, /Payment received for order \*ORD-1001\*/);
  assert.match(to(OWNER)[0].text.body, /ORD-1001 → Paid/);
  assert.equal(geminiCalls.length, 0);
  await text(OWNER, "shipped ORD-1001 Pronto PX123");
  await sleep(300);
  assert.match(to(CUSTOMER)[1].text.body, /shipped[\s\S]*PX123/);
  ok("owner 'paid' and 'shipped' commands -> customer notified");

  // 7. Order tracking
  reset();
  script = [{ calls: [{ name: "get_order_status", args: { order_id: "ord-1001" } }] }, { text: "Shipped 🚚" }];
  await text(CUSTOMER, "ORD-1001 koheda?");
  await sleep(700);
  const st = geminiCalls[1].contents.at(-1).parts[0].functionResponse.response.orders[0];
  assert.equal(st.status, "Shipped");
  assert.equal(st.tracking, "Pronto PX123");
  ok("order status lookup");

  // 8. Another customer can't see this order
  reset();
  script = [{ calls: [{ name: "get_order_status", args: { order_id: "ORD-1001" } }] }, { text: "Not found" }];
  await text("94770000002", "ORD-1001 status?");
  await sleep(700);
  assert.ok(geminiCalls[1].contents.at(-1).parts[0].functionResponse.response.error);
  ok("orders are private to the customer's number");

  // 9. place_order refuses without confirmation / out of stock
  reset();
  script = [{ calls: [{ name: "add_to_cart", args: { product_id: "LB-003", color: "Black", quantity: 9 } }] }, { text: "Only 5 left" }];
  await text("94770000002", "9 executive bags");
  await sleep(700);
  assert.match(geminiCalls[1].contents.at(-1).parts[0].functionResponse.response.error, /Only 5 left/);
  ok("can't order more than stock");

  // 10. Handoff to staff: bot goes quiet (no typing), staff reply, auto-resume after timeout
  const C2 = "94770000002";
  reset();
  script = [{ calls: [{ name: "call_staff", args: { reason: "wants to return an order" } }] }, { text: "A team member will reply soon 🙏" }];
  await text(C2, "I want to return my bag");
  await sleep(700);
  assert.match(to(OWNER)[0].text.body, /needs a person[\s\S]*reply 94770000002/);
  reset(); typingCount = 0;
  await text(C2, "hello?");
  await sleep(500);
  assert.equal(geminiCalls.length, 0);
  assert.equal(typingCount, 1, "blue ticks only, no typing indicator while paused");
  assert.equal(to(C2).length, 1);
  assert.match(to(C2)[0].text.body, /team member has been notified[\s\S]*Type \*bot\*/);
  await text(C2, "anyone?"); await sleep(300);
  assert.equal(to(C2).length, 1, "waiting note not repeated within 10 min");
  ok("handoff -> owner alerted; bot quiet, one 'team will reply' note, no AI calls");

  reset();
  await text(OWNER, "reply 94770000002 Hi, this is Nimal from the shop. Sure, we can exchange it.");
  await sleep(300);
  assert.equal(to(C2)[0].text.body, "Hi, this is Nimal from the shop. Sure, we can exchange it.");
  cookie = await login();
  const listHtml = await (await admin("/customers?tab=waiting")).text();
  assert.match(listHtml, /94770000002[\s\S]*Waiting for staff/);
  const adminHtml = await (await admin("/customers/94770000002")).text();
  assert.match(adminHtml, /Waiting for staff[\s\S]*hello\?[\s\S]*this is Nimal/);
  ok("owner 'reply' command reaches customer; admin shows waiting chat with history");

  reset();
  await sleep(1900); // > HANDOFF_TIMEOUT
  script = [{ text: "Sorry for the wait! How can I help?" }];
  await text(C2, "thanks, what now?");
  await sleep(800);
  assert.equal(geminiCalls.length, 1);
  const turn = geminiCalls[0].contents.at(-1).parts.at(-1).text;
  assert.match(turn, /nobody replied in time/);
  assert.equal(geminiCalls[0].contents.at(-2).role, "model");
  assert.match(geminiCalls[0].contents.at(-2).parts[0].text, /Nimal/);
  ok("auto-resume after timeout; AI sees the staff reply in memory");

  // customer types "bot" to get the assistant back
  reset();
  script = [{ calls: [{ name: "call_staff", args: { reason: "refund" } }] }, { text: "ok" }];
  await text(C2, "refund please"); await sleep(600);
  reset(); script = [{ text: "Sorry for the wait, I'm here!" }];
  await text(C2, "bot"); await sleep(600);
  assert.equal(to(C2).at(-1).text.body, "Sorry for the wait, I'm here!");
  assert.match(geminiCalls[0].contents.at(-1).parts.at(-1).text, /nobody replied in time/);
  ok("customer types 'bot' -> assistant comes back");

  // owner commands work with a slash
  reset();
  await text(OWNER, "/orders"); await sleep(300);
  assert.equal(geminiCalls.length, 0);
  assert.match(to(OWNER)[0].text.body, /ORD-1001|No open orders/);
  ok("'/orders' works as an owner command");

  // resume command
  reset();
  script = [{ calls: [{ name: "call_staff", args: { reason: "x" } }] }, { text: "ok" }];
  await text(C2, "human please"); await sleep(600);
  await text(OWNER, "resume 94770000002"); await sleep(200);
  reset(); script = [{ text: "back" }];
  await text(C2, "hi"); await sleep(600);
  assert.equal(to(C2)[0].text.body, "back");
  ok("'resume' turns the bot back on");

  // 10b. Voice notes: transcribed, then handled like text (and remembered)
  reset();
  script = [{ text: "මට කළු පාට laptop backpack එකක් ඕන. කොච්චරද?" }, { text: "කළු Urban Laptop Backpack එක *Rs. 6,950*යි 😊" }];
  await hook("94770000005", { type: "audio", audio: { id: "VOICE1", mime_type: "audio/ogg; codecs=opus", voice: true } });
  await sleep(800);
  assert.equal(geminiCalls.length, 2);
  const tr = geminiCalls[0];
  assert.equal(tr.contents[0].parts[0].inline_data.mime_type, "audio/ogg");
  assert.match(tr.systemInstruction.parts[0].text, /Sinhala, Tamil, English/);
  assert.ok(!tr.tools, "no tools for transcription");
  assert.match(geminiCalls[1].contents.at(-1).parts.at(-1).text, /^\[voice note\] මට කළු පාට laptop backpack/);
  assert.equal(to("94770000005")[0].text.body, "කළු Urban Laptop Backpack එක *Rs. 6,950*යි 😊");
  ok("Sinhala voice note -> transcribed -> answered in Sinhala");

  reset();
  script = [{ text: "" }, { text: "Sorry, I couldn't hear that. Could you type it?" }];
  await hook("94770000005", { type: "audio", audio: { id: "VOICE1", mime_type: "audio/ogg; codecs=opus", voice: true } });
  await sleep(800);
  assert.match(geminiCalls[1].contents.at(-1).parts.at(-1).text, /silent or unclear/);
  ok("unclear voice note -> asks them to repeat");

  // 11. Follow-ups for quiet customers
  const followups = require("../lib/followups");
  const C3 = "94770000003", C4 = "94770000004";
  reset();
  script = [{ calls: [{ name: "add_to_cart", args: { product_id: "SB-001", color: "Olive", quantity: 1 } }] }, { text: "Added! Anything else?" }];
  await text(C3, "1 olive sling bag");
  await sleep(700);
  const t0 = Date.now();
  reset();
  await followups.runDue(t0 + 30 * 60e3);
  assert.equal(to(C3).length, 0, "too early");
  await followups.runDue(t0 + 61 * 60e3);
  assert.equal(to(C3).length, 1);
  assert.match(to(C3)[0].interactive.body.text, /Kasun|Crossbody Sling Bag \(Olive\) is still waiting in your cart/);
  assert.equal(to(C3)[0].interactive.action.buttons[0].reply.id, "checkout");
  await followups.runDue(t0 + 90 * 60e3);
  assert.equal(to(C3).length, 1, "not repeated");
  await followups.runDue(t0 + 20.5 * 3600e3);
  assert.equal(to(C3).length, 2);
  assert.match(to(C3)[1].interactive.body.text, /Last reminder/);
  await followups.runDue(t0 + 23.9 * 3600e3);
  assert.equal(to(C3).length, 2, "nothing after the 24h window / max 2");
  ok("quiet customer with a cart -> nudge after 1h, last nudge at 20h, then stop");

  // tapping "Complete order" goes to the AI, and resets the sequence
  reset();
  script = [{ text: "Great! What's your name and address?" }];
  await hook(C3, { type: "interactive", interactive: { type: "button_reply", button_reply: { id: "checkout", title: "✅ Complete order" } } });
  await sleep(600);
  assert.match(geminiCalls[0].contents.at(-1).parts.at(-1).text, /complete my order/);
  assert.match(geminiCalls[0].contents.at(-2).parts[0].text, /Last reminder/, "AI sees the reminder in memory");
  ok("'Complete order' button continues the order with the AI");

  // stop opts out
  reset();
  await text(C3, "STOP"); await sleep(300);
  assert.match(to(C3)[0].text.body, /won't send you reminders/);
  await followups.runDue(Date.now() + 2 * 3600e3);
  assert.equal(to(C3).length, 1);
  ok("'stop' turns reminders off");

  // 11b. Cash on delivery: the customer must tap Confirm; reminder, then cancel if never confirmed
  {
    const shopM = require("../lib/shop");
    const tap = (from, id, title) => hook(from, { type: "interactive", interactive: { type: "button_reply", button_reply: { id, title } } });
    const C6 = "94770000006", C7 = "94770000007";
    const codOrder = async (who) => {
      reset();
      script = [
        { calls: [{ name: "add_to_cart", args: { product_id: "WB-001", color: "Brown", quantity: 1 } }, { name: "save_delivery_details", args: { name: "Saman", address: "2 Hill St", city: "Kandy" } }] },
        { calls: [{ name: "place_order", args: { payment_method: "cod", customer_confirmed: true } }] },
        { text: "Thanks! Please tap Confirm order." },
      ];
      await text(who, "brown briefcase, Saman, 2 Hill St, Kandy, cash on delivery, yes");
      await sleep(1200);
      const msg = to(who).find((m) => m.type === "interactive");
      assert.ok(msg, "confirm buttons sent");
      assert.match(msg.interactive.body.text, /cash on delivery[\s\S]*Confirm order/);
      return msg.interactive.action.buttons[0].reply.id.split(":")[1];
    };
    const idA = await codOrder(C6);
    assert.equal((await shopM.getOrder(idA)).status, "cod_pending");
    assert.match(to(OWNER).map((m) => m.text?.body).join("\n"), /waiting for the customer to confirm/);
    reset();
    await tap(C6, "codok:" + idA, "✅ Confirm order"); await sleep(600);
    assert.equal((await shopM.getOrder(idA)).status, "cod_confirmed");
    assert.match(to(C6)[0].text.body, /confirmed/);
    assert.match(to(OWNER)[0].text.body, /confirmed by the customer/);
    // tapping again doesn't change anything; another customer can't confirm it
    reset(); await tap(C7, "codok:" + idA, "✅ Confirm order"); await sleep(600);
    assert.equal(to(OWNER).length, 0);
    ok("COD order waits for the customer's Confirm tap; owner told; others can't confirm it");

    const idB = await codOrder(C7);
    const t0 = Date.now();
    reset();
    await followups.runDue(t0 + 3.1 * 3600e3);
    assert.equal(to(C7).length, 1);
    assert.match(to(C7)[0].interactive.body.text, /Just checking/);
    await followups.runDue(t0 + 5 * 3600e3);
    assert.equal(to(C7).length, 1, "only one reminder");
    await followups.runDue(t0 + 24.1 * 3600e3);
    assert.equal((await shopM.getOrder(idB)).status, "cancelled");
    assert.match(to(OWNER).at(-1).text.body, /never confirmed/);
    ok("unconfirmed COD: one reminder with buttons, cancelled at the deadline (stock released)");
    // stop C6/C7 from getting unrelated follow-ups later
    for (const w of [C6, C7]) { const ss = await shopM.getSession(w); ss.no_followups = true; await shopM.saveSession(ss); }
  }

  // 12. Unpaid bank-transfer order: reminders then auto-cancel
  reset();
  script = [
    { calls: [{ name: "add_to_cart", args: { product_id: "WB-001", color: "Brown", quantity: 1 } }, { name: "save_delivery_details", args: { name: "Amali Silva", address: "1 Lake Rd", city: "Kandy" } }] },
    { calls: [{ name: "place_order", args: { payment_method: "bank_transfer", customer_confirmed: true } }] },
    { text: "Thanks! Order placed." },
  ];
  await text(C4, "order the brown briefcase, Amali Silva, 1 Lake Rd, Kandy, bank transfer, yes confirm");
  await sleep(1200);
  const orderId = to(C4).find((m) => m.type === "document").document.filename.match(/ORD-\d+/)[0];
  const stockAfterOrder = await require("../lib/shop").getStock(require("../lib/shop").findProduct("WB-001"), "Brown");
  const t1 = Date.now();
  reset();
  await followups.runDue(t1 + 2 * 3600e3);
  assert.equal(to(C4).length, 0);
  await followups.runDue(t1 + 3.1 * 3600e3);
  assert.equal(to(C4).length, 1);
  assert.match(to(C4)[0].text.body, new RegExp(`reminder about your order \\*${orderId}\\*[\\s\\S]*000 1234 5678`));
  await followups.runDue(t1 + 20.2 * 3600e3);
  assert.equal(to(C4).length, 2);
  assert.match(to(C4)[1].text.body, /reserved until/);
  await followups.runDue(t1 + 21 * 3600e3);
  assert.equal(to(C4).length, 2, "no extra reminders");
  ok("unpaid order -> reminder with bank details at 3h, 'reserved until' at 20h");

  reset();
  await followups.runDue(t1 + 24.1 * 3600e3);
  assert.match(to(C4)[0].text.body, new RegExp(`${orderId}\\* has been cancelled`));
  assert.match(to(OWNER)[0].text.body, /auto-cancelled/);
  const stockNow = await require("../lib/shop").getStock(require("../lib/shop").findProduct("WB-001"), "Brown");
  assert.equal(stockNow, stockAfterOrder + 1, "stock released");
  ok("not paid in 24h -> auto-cancelled, stock released, owner told");

  // paid orders get no reminders
  reset();
  await followups.runDue(t1 + 3.1 * 3600e3);
  assert.equal(to(CUSTOMER).length, 0);
  ok("paid/shipped orders are left alone");

  // /cron endpoint
  const cron = await (await fetch(url + "/cron")).json();
  assert.ok("followups" in cron["lanka-bag-house"]);
  ok("/cron endpoint runs the check");

  // 13. Templates: created automatically, used when the 24h window is closed
  const templates = require("../lib/templates");
  await templates.ensureTemplates();
  assert.deepEqual(tplStore.map((t) => t.name).sort(), Object.keys(templates.DEFS).sort());
  assert.ok(tplStore.every((t) => t.category === "UTILITY" && !/^\{\{|\}\}$/.test(t.text.trim())));
  await templates.ensureTemplates();
  assert.equal(tplStore.length, Object.keys(templates.DEFS).length, "not created twice");
  ok("templates created once in the WhatsApp account (utility, no variable at start/end)");

  // customer C2 last wrote 2 days ago -> "shipped" goes out as a template
  reset();
  await store.set("inbound:94770000002", new Date(Date.now() - 48 * 3600e3).toISOString());
  const o2 = { id: "ORD-2001", wa_id: "94770000002", created_at: new Date().toISOString(), items: [], subtotal: 100, delivery_fee: 450, total: 550, customer: {}, payment_method: "cod", status: "cod_confirmed", history: [] };
  await store.set("order:ORD-2001", o2);
  await text(OWNER, "shipped ORD-2001 Pronto PX9 9"); await sleep(400);
  const tmsg = to("94770000002")[0];
  assert.equal(tmsg.type, "template");
  assert.equal(tmsg.template.name, "order_shipped");
  assert.deepEqual(tmsg.template.components[0].parameters.map((p) => p.text), ["ORD-2001", "Pronto PX9 9", "2-4 working days"]);
  assert.match(to(OWNER)[0].text.body, /template, outside 24h/);
  ok("outside 24h -> 'shipped' sent as approved template; owner told how it was sent");

  // window looks open but WhatsApp says closed (131047) -> template fallback
  reset();
  expired.add("94770000002");
  await store.set("inbound:94770000002", new Date().toISOString());
  await text(OWNER, "delivered ORD-2001"); await sleep(400);
  assert.equal(to("94770000002")[0].template.name, "order_delivered");
  expired.delete("94770000002");
  ok("WhatsApp 'outside window' error -> falls back to the template");

  // inside 24h -> normal friendly text
  reset();
  await store.set("order:ORD-2002", { ...o2, id: "ORD-2002", status: "awaiting_payment" });
  await text(OWNER, "paid ORD-2002"); await sleep(400);
  assert.equal(to("94770000002")[0].type, "text");
  ok("inside 24h -> normal message");

  // owner alerts outside the owner's window -> staff_alert template
  reset();
  await store.set("inbound:" + OWNER, new Date(Date.now() - 30 * 3600e3).toISOString());
  await require("../lib/shop").notifyOwners("🛍️ New order ORD-3000\n1 x Bag\nTotal Rs. 1,000.00");
  assert.equal(to(OWNER)[0].template.name, "staff_alert");
  assert.match(to(OWNER)[0].template.components[0].parameters[0].text, /New order ORD-3000 \| 1 x Bag \| Total/);
  ok("owner alerts outside 24h -> staff_alert template");

  // 14. Admin dashboard
  const unauth = await fetch(url + "/admin/orders", { redirect: "manual" });
  assert.equal(unauth.status, 302);
  assert.match(unauth.headers.get("location"), /\/admin\/login/);
  const bad = await fetch(url + "/admin/login", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "email=owner@lankabag.lk&password=nope" });
  assert.equal(bad.status, 401);
  assert.equal((await fetch(url + "/admin/orders/new", { method: "POST", redirect: "manual" })).status, 401);
  cookie = await login();
  const page = await (await admin("/orders")).text();
  assert.match(page, /ORD-1001/);
  assert.match(page, /Kasun Perera/);
  assert.match(page, /Orders[\s\S]*Products[\s\S]*Customers[\s\S]*Settings/);
  assert.match(await (await admin("/settings?tab=whatsapp")).text(), /order_shipped[\s\S]*APPROVED/);
  for (const p of ["/orders?tab=toship", "/orders/ORD-1001", "/products", "/products/LB-001", "/products/new", "/products/categories", "/customers", "/settings?tab=delivery", "/settings?tab=chatbot", "/orders/new"])
    assert.equal((await admin(p)).status, 200, p);
  ok("dashboard: login screen, wrong password refused, all screens load");

  // templates: create one from the dashboard and see every template in the account
  let tpr = await form("/settings/templates/new", { name: "Order Packed", category: "UTILITY", language: "en", body: "Hi {{1}}, your order {{2}} is packed.", examples: "Nimal" });
  assert.match(new URL(tpr.headers.get("location"), url).searchParams.get("err") || "", /2 example value/);
  tpr = await form("/settings/templates/new", { name: "Order Packed", category: "UTILITY", language: "en", body: "Hi {{1}}, your order {{2}} is packed.", examples: "Nimal | ORD-1050" });
  assert.match(new URL(tpr.headers.get("location"), url).searchParams.get("ok") || "", /order_packed sent to Meta/);
  assert.match(await (await admin("/settings?tab=whatsapp")).text(), /All message templates[\s\S]*order_packed/);
  ok("dashboard creates a message template and lists every template in the account");

  // home screen with sales numbers
  const homeHtml = await (await admin("/home")).text();
  assert.match(homeHtml, /Needs your attention/);
  assert.match(homeHtml, /Daily sales[\s\S]*<svg/);
  assert.match(homeHtml, /Best-selling bags[\s\S]*sold/);
  assert.match(homeHtml, /ORD-1001/);
  for (const d of ["7", "90"]) assert.equal((await admin("/home?days=" + d)).status, 200);
  assert.match((await admin("/")).headers.get("location"), /\/admin\/home/);
  ok("home screen: attention tiles, sales stats, daily chart, best sellers");

  // search, filters and Excel export
  let fh = await (await admin("/orders?q=kasun")).text();
  assert.match(fh, /ORD-1001/);
  assert.doesNotMatch(await (await admin("/orders?q=nobody-like-this")).text(), /ORD-1001/);
  assert.match(await (await admin("/orders?range=today&pay=bank")).text(), /ORD-1001/);
  assert.doesNotMatch(await (await admin("/orders?range=custom&from=2020-01-01&to=2020-01-31")).text(), /ORD-1001<\/b>/);
  assert.doesNotMatch(await (await admin("/orders?src=manual")).text(), /ORD-1001<\/b>/);
  const csvRes = await admin("/orders.csv?q=kasun");
  assert.match(csvRes.headers.get("content-disposition"), /orders-.*\.csv/);
  const csv = await csvRes.text();
  assert.match(csv, /^\ufeff?Order,Date,Status/);
  assert.match(csv, /ORD-1001,.*Kasun Perera/);
  assert.match(await (await admin("/customers.csv")).text(), /Name,WhatsApp/);
  assert.match(await (await admin("/products.csv")).text(), /LB-001/);
  assert.equal((await admin("/customers?tab=repeat&sort=spent&city=col")).status, 200);
  assert.equal((await admin("/products?sort=stock_lo&q=black")).status, 200);
  ok("search + filters (date, payment, source) and Excel exports for orders, customers, stock");

  // staff logins and roles
  let tm = await form("/team/new", { name: "Nimal", email: "nimal@lankabag.lk", password: "staffpass1", role: "staff" });
  assert.match(tm.headers.get("location"), /ok=/);
  tm = await form("/team/new", { name: "Manel", email: "manel@lankabag.lk", password: "manager99", role: "manager" });
  assert.match(tm.headers.get("location"), /ok=/);
  const teamHtml = await (await admin("/settings?tab=team")).text(); assert.match(teamHtml, /Nimal/); assert.match(teamHtml, /Manel/);
  const loginAs = async (u, pw) => {
    const lr = await fetch(url + "/admin/login", { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `email=${u}@lankabag.lk&password=${pw}` });
    return (lr.headers.get("set-cookie") || "").split(";")[0];
  };
  assert.equal(await loginAs("nimal", "wrongpass"), "");
  const staffCookie = await loginAs("nimal", "staffpass1");
  assert.match(staffCookie, /^ss=/);
  const as = (ck, p, opts = {}) => fetch(url + "/admin" + p, { redirect: "manual", ...opts, headers: { cookie: ck, ...(opts.headers || {}) } });
  for (const p of ["/home", "/orders", "/orders/ORD-1001", "/customers", "/products", "/account"]) assert.equal((await as(staffCookie, p)).status, 200, "staff " + p);
  for (const p of ["/settings", "/settings?tab=team", "/products/LB-001", "/products/new", "/orders.csv", "/customers.csv"]) assert.equal((await as(staffCookie, p)).status, 403, "staff blocked " + p);
  const staffNav = await (await as(staffCookie, "/orders")).text();
  assert.doesNotMatch(staffNav, /Export to Excel/);
  assert.doesNotMatch(staffNav, /href="\/admin\/settings"/);
  // staff can change an order status, and it records who did it
  tm = await as(staffCookie, "/orders/ORD-1001/status", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "status=paid" });
  assert.equal(tm.status, 302);
  assert.match(await (await admin("/orders/ORD-1001")).text(), /by Nimal/);
  // manager: settings yes, team/whatsapp no
  const mgr = await loginAs("manel", "manager99");
  assert.equal((await as(mgr, "/settings?tab=delivery")).status, 200);
  assert.equal((await as(mgr, "/settings?tab=team")).status, 403);
  assert.equal((await as(mgr, "/settings?tab=whatsapp")).status, 403);
  assert.equal((await as(mgr, "/orders.csv")).status, 200);
  // disabling logs them out straight away
  const nimal = await platform.getUserByEmail("nimal@lankabag.lk");
  tm = await form("/team/" + nimal.id, { name: "Nimal", role: "staff" });
  assert.equal((await as(staffCookie, "/home")).status, 302);
  assert.equal(await loginAs("nimal", "staffpass1"), "");
  ok("staff logins: roles limit screens, actions are recorded, disabling blocks at once");

  // manual order reserves stock
  const shopMod = require("../lib/shop");
  const lb = shopMod.findProduct("LB-001");
  const before = await shopMod.getStock(lb, "Black");
  let r = await form("/orders/new", { wa_id: "+94 77 999 8887", name: "Walk-in Nimali", address: "5 Lake Rd", city: "Kandy", item: "LB-001|Black", qty: "2", price: "", payment_method: "cod", status: "cod_confirmed", delivery_fee: "" });
  assert.equal(r.status, 302);
  const newId = r.headers.get("location").match(/ORD-\d+/)[0];
  const mo = await shopMod.getOrder(newId);
  assert.equal(mo.wa_id, "94779998887");
  assert.equal(mo.total, 6950 * 2 + 450);
  assert.equal(await shopMod.getStock(lb, "Black"), before - 2);
  r = await form("/orders/new", { wa_id: "+94779998887", name: "X", address: "Y Road", city: "Kandy", item: "LB-001|Black", qty: "999", payment_method: "cod" });
  assert.equal(r.status, 400);
  assert.match(await r.text(), /Only \d+ left/);
  await form(`/orders/${newId}/status`, { status: "cancelled", note: "test" });
  assert.equal(await shopMod.getStock(lb, "Black"), before);
  ok("manual order: stock reserved, too much refused, cancel puts stock back");

  // stock edit + new product with photo
  await form("/products/LB-002/stock", { "s:Black": "1", "s:Brown": "0" });
  assert.equal(shopMod.findProduct("LB-002").colors.Black, 1);
  const fd = new FormData();
  Object.entries({ name: "Kids School Bag", price: "3500", category: "backpacks", description: "Light school bag", look: "small blue backpack with cartoon print", "color_name": "Blue", "color_stock": "7", active: "1" }).forEach(([k, v]) => fd.append(k, v));
  const png = fs.readFileSync(path.join(__dirname, "..", "public", "products", "LB-001.png"));
  fd.append("photo", new Blob([png], { type: "image/png" }), "kids.png");
  r = await admin("/products/new", { method: "POST", body: fd });
  assert.equal(r.status, 302, await r.clone().text());
  const kid = shopMod.findProduct("B-001");
  assert.ok(kid, "auto id from category");
  assert.equal(kid.colors.Blue, 7);
  assert.equal((await fetch(url + "/s/lanka-bag-house/products/" + kid.image)).status, 200);
  // hide another product
  const tb = shopMod.findProduct("TB-001");
  const tbForm = { name: tb.name, price: String(tb.price), category: tb.category, description: tb.description, look: tb.look };
  const tfd = new URLSearchParams(tbForm); Object.entries(tb.colors).forEach(([c, n]) => { tfd.append("color_name", c); tfd.append("color_stock", n); });
  r = await admin("/products/TB-001", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: tfd.toString() });
  assert.equal(r.status, 302);
  assert.equal(tb.active, false);
  ok("products: stock edit, add product with photo (served), hide product");

  // settings + custom chatbot rules reach the AI
  // Phone numbers need the country code
  let vr = await form("/settings", { section: "shop", name: "Colombo Bag Co", tagline: "", business_type: "bag shop", phone: "0112345678", hours: "9-5", address: "Colombo", low_stock: "2" });
  assert.match(decodeURIComponent(vr.headers.get("location") || "").replace(/\+/g, " "), /country code/);
  vr = await form("/settings", { section: "shop", name: "Colombo Bag Co", tagline: "", business_type: "bag shop", phone: "+94", hours: "9-5", address: "Colombo", low_stock: "abc" });
  assert.match(decodeURIComponent(vr.headers.get("location") || ""), /err=/);
  await form("/settings", { section: "shop", name: "Colombo Bag Co", tagline: "Bags for everyone", business_type: "bag shop", phone: "+94 11 234 5678", hours: "9-5", address: "Colombo", low_stock: "2" });
  await form("/settings", { section: "chatbot", persona: "Very polite", rules: "Never give discounts above 5%.", info: "Showroom in Nugegoda." });
  await form("/settings", { section: "delivery", colombo_fee: "300", outstation_fee: "500", days_colombo: "1 day", days_outstation: "3 days", free_over: "0", colombo_cities: "colombo, nugegoda", pm_bank: "1", cod_max: "0", bank: "B", branch: "Br", account_name: "AN", account_number: "1234567890", payment_deadline_hours: "24" });
  assert.equal((await store.get("cfg:shop")).bot.rules, "Never give discounts above 5%.");
  reset();
  script = [{ text: "Sure!" }];
  await text("94770000077", "any discount?");
  await sleep(700);
  const sys = geminiCalls[0].systemInstruction.parts[0].text;
  assert.match(sys, /assistant of Colombo Bag Co/);
  assert.match(sys, /SHOP RULES[\s\S]*Never give discounts above 5%[\s\S]*Showroom in Nugegoda/);
  assert.match(sys, /Colombo area Rs\. 300/);
  assert.match(sys, /Payment: bank transfer\./);
  assert.match(sys, /B-001 \| Kids School Bag/);
  assert.doesNotMatch(sys, /TB-001/);
  assert.deepEqual(geminiCalls[0].tools[0].functionDeclarations.find((f) => f.name === "place_order").parameters.properties.payment_method.enum, ["bank_transfer"]);
  assert.match(await (await admin("/orders")).text(), /Colombo Bag Co/);
  ok("settings saved; shop details, delivery, payments and owner's rules go into the chatbot");

  // 14b. Any product: options and variants, sub-categories, district and weight delivery fees, trust profile
  {
    const sm = require("../lib/shop");
    let r = await form("/products/categories/new", { name: "Office Backpacks", parent: "backpacks", description: "For work" });
    assert.equal(r.status, 302);
    const sub = sm.catalog.categories.find((c) => c.name === "Office Backpacks");
    assert.equal(sub.parent, "backpacks");
    assert.equal(sm.catName(sub.id), "Backpacks › Office Backpacks");
    const vfd = new URLSearchParams({ name: "Commuter Pack", price: "5000", category: sub.id, weight_kg: "1.5", description: "Daily pack", active: "1" });
    [["Colour", "Black, Blue"], ["Size", "M, L"], ["", ""]].forEach(([n, v]) => { vfd.append("opt_name", n); vfd.append("opt_values", v); });
    vfd.append("color_name", "Black / L"); vfd.append("color_stock", "4"); vfd.append("variant_price", "5500");
    r = await admin("/products/new", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: vfd.toString() });
    assert.equal(r.status, 302, await r.clone().text());
    const cp = sm.catalog.products.find((p) => p.name === "Commuter Pack");
    assert.deepEqual(Object.keys(cp.colors).sort(), ["Black / L", "Black / M", "Blue / L", "Blue / M"]);
    assert.equal(cp.colors["Black / L"], 4);
    assert.equal(cp.colors["Blue / M"], 0);
    assert.equal(sm.variantPrice(cp, "Black / L"), 5500);
    assert.equal(sm.variantPrice(cp, "Black / M"), 5000);
    assert.match(await (await admin("/products/" + cp.id)).text(), /Make variants from options[\s\S]*Black \/ L/);
    ok("products with options (colour × size): every variant made, stock and price per variant, sub-category");

    const sess = await sm.getSession("94770000088");
    let tr = await sm.runTool("add_to_cart", { product_id: cp.id, color: "l black", quantity: 1 }, { session: sess });
    assert.match(tr.added, /Black \/ L/);
    assert.equal(tr.cart.items[0].unit_price, 5500);
    tr = await sm.runTool("add_to_cart", { product_id: cp.id, color: "Blue / M", quantity: 1 }, { session: sess });
    assert.match(tr.error, /Only 0 left/);
    const sp = await sm.systemPrompt(sess); assert.match(sp, /Commuter Pack \| Backpacks › Office Backpacks \| Rs\. 5,000\.00 \| colour \/ size: .*Black \/ L Rs\. 5,500/, sp.split("\n").find((l) => l.includes("Commuter")));
    // the category menu shows the sub-category under its parent
    reset();
    await sm.sendCategoryList(CUSTOMER, "backpacks");
    const rowsB = to(CUSTOMER)[0].interactive.action.sections[0].rows.map((x) => x.title);
    assert.ok(rowsB.includes("Commuter Pack"), "parent category lists sub-category products too");
    ok("bot matches 'l black' to the right variant, uses its price and stock; parent category includes sub-categories");

    // delivery: district fee for Kandy + weight fee (1 kg included, Rs 100 per extra kg)
    const dform = { section: "delivery", colombo_fee: "300", outstation_fee: "500", days_colombo: "1 day", days_outstation: "3 days", free_over: "0", colombo_cities: "colombo, nugegoda", pm_bank: "1", pm_cod: "1", cod_confirm: "1", cod_max: "0", bank: "B", branch: "Br", account_name: "AN", account_number: "1234567890", payment_deadline_hours: "24", mode_district: "1", "dist:Kandy": "650", "dist:Jaffna": "900", per_kg: "100", included_kg: "1" };
    await form("/settings", dform);
    assert.equal(sm.shop.delivery.districts.Kandy, 650);
    sess.customer = { name: "N", address: "1 Rd", city: "Peradeniya" };
    let cs = sm.cartSummary(sess);
    assert.equal(cs.delivery_fee, 650 + 100, "Peradeniya is in Kandy district; 1.5 kg -> 1 extra kg");
    sess.customer.city = "Nugegoda";
    assert.equal(sm.cartSummary(sess).delivery_fee, 300 + 100);
    sess.customer = { ...sess.customer, city: "Some Village", district: "Jaffna" };
    assert.equal(sm.cartSummary(sess).delivery_fee, 900 + 100);
    sess.customer = { ...sess.customer, city: "Badulla", district: undefined };
    assert.equal(sm.cartSummary(sess).delivery_fee, 500 + 100, "no district fee set -> outstation fee");
    assert.match(await sm.systemPrompt(sess), /Kandy Rs\. 650[\s\S]*per kg above 1 kg/);
    ok("delivery fee by district (city matched to its district) plus weight fee");

    // trust profile: public page + the bot knows it
    const bad = await form("/settings", { section: "policies", returns: "7-day exchange", warranty: "6 months", legal_name: "Lanka Bag House (Pvt) Ltd", br_number: "PV 12345", since: "2021", couriers: "Pronto", facebook: "facebook.com/lankabag", instagram: "javascript:alert(1)", about: "2,000+ happy customers", show_page: "1" });
    assert.match(bad.headers.get("location") || "", /err=Instagram/); // unsafe links are refused, not saved
    await form("/settings", { section: "policies", returns: "7-day exchange", warranty: "6 months", legal_name: "Lanka Bag House (Pvt) Ltd", br_number: "PV 12345", since: "2021", couriers: "Pronto", facebook: "facebook.com/lankabag", instagram: "", about: "2,000+ happy customers", show_page: "1" });
    const pg = await fetch(url + "/s/lanka-bag-house");
    assert.equal(pg.status, 200);
    const html = await pg.text();
    assert.match(html, /Lanka Bag House \(Pvt\) Ltd[\s\S]*PV 12345[\s\S]*Kandy/);
    assert.match(html, /href="https:\/\/facebook\.com\/lankabag"/);
    assert.doesNotMatch(html, /javascript:/);
    assert.match(await sm.systemPrompt(sess), /Trust: registered as Lanka Bag House[\s\S]*https:\/\/bot\.example\.com\/s\/lanka-bag-house/);
    await form("/settings", { section: "policies", returns: "7-day exchange", warranty: "6 months" });
    assert.equal((await fetch(url + "/s/lanka-bag-house")).status, 404, "page can be turned off");
    assert.equal((await fetch(url + "/s/no-such-shop")).status, 404);
    ok("trust profile: public shop page (safe links only, can be turned off) and the bot shares it");
    await form("/settings", dform); // leave delivery as above for later checks
    sess.cart = []; await sm.saveSession(sess);
  }

  // 15. Product image served
  const img = await fetch(url + "/s/lanka-bag-house/products/LB-001.png");
  assert.equal(img.status, 200);
  ok("product photos served at /s/<shop>/products/");


  // 16. A second shop signs up by itself and never sees shop A's data
  {
    const su = await fetch(url + "/admin/signup", { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ name: "Sachini", shop_name: "Kandy Shoe Store", shop_type: "shoes", whatsapp: "+94 77 111 2223", email: "sachini@shoes.lk", password: "shoes12345" }).toString() });
    assert.equal(su.status, 302, await su.clone().text());
    assert.match(su.headers.get("location"), /\/admin\/setup/);
    const ckB = su.headers.get("set-cookie").split(";")[0];
    const asB = (p, opts = {}) => fetch(url + "/admin" + p, { redirect: "manual", ...opts, headers: { cookie: ckB, ...(opts.headers || {}) } });
    const homeB = await (await asB("/home")).text();
    assert.match(homeB, /Kandy Shoe Store/);
    assert.doesNotMatch(await (await asB("/orders")).text(), /ORD-1001|Kasun/);
    assert.doesNotMatch(await (await asB("/orders/ORD-1001")).text(), /Kasun/);
    assert.doesNotMatch(await (await asB("/products")).text(), /LB-001/);
    const dup = await fetch(url + "/admin/signup", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ name: "X", shop_name: "Other", email: "SACHINI@shoes.lk", password: "shoes12345" }).toString() });
    assert.equal(dup.status, 400);
    ok("sign-up creates a new shop; it sees none of shop A's orders or products; same email can't sign up twice");

    const sB = await platform.getUserByEmail("sachini@shoes.lk");
    const shopB = (await platform.shopsOfUser(sB.id))[0];
    const form2 = (p, o) => asB(p, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(o).toString() });
    let r = await form2("/settings/connection", { phone_number_id: "999", waba_id: "", wa_token: "tokenB-secret", gemini_key: "geminiB-secret", app_secret: "", owner_numbers: "94771112223" });
    assert.equal(r.status, 302);
    const rowB = await platform.getShopRow(shopB.id);
    assert.ok(!JSON.stringify(rowB.secrets).includes("tokenB-secret"), "token encrypted at rest");
    const tB = await platform.loadTenant(shopB.id, { fresh: true });
    assert.equal(tB.keys.waToken, "tokenB-secret");
    assert.doesNotMatch(await (await asB("/settings?tab=whatsapp")).text(), /tokenB-secret/);
    r = await form2("/settings/connection", { phone_number_id: "111" });
    assert.match(new URL(r.headers.get("location"), url).searchParams.get("err") || "", /another shop/);
    ok("shop B's keys are encrypted at rest, never shown in full, and it can't claim shop A's number");

    reset();
    script = [{ text: "Hi from the shoe store" }];
    await fetch(url + "/wa/" + shopB.id, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ entry: [{ changes: [{ value: { contacts: [{ wa_id: "94775550000", profile: { name: "Ruwan" } }], messages: [{ from: "94775550000", id: "mB1", type: "text", text: { body: "hello" } }] } }] }] }) });
    await sleep(1200);
    assert.ok(await tenant.run(tB, () => store.get("session:94775550000")), "chat saved in shop B");
    assert.equal(await tenant.run(tA, () => store.get("session:94775550000")), null, "shop A has no such chat");
    script = [{ text: "Routed by number" }];
    await fetch(url + "/webhook", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ entry: [{ changes: [{ value: { metadata: { phone_number_id: "999" }, contacts: [], messages: [{ from: "94775550001", id: "mB2", type: "text", text: { body: "hi" } }] } }] }] }) });
    await sleep(1200);
    assert.ok(await tenant.run(tB, () => store.get("session:94775550001")));
    ok("messages to shop B (own webhook, or shared webhook by number) land in shop B only");

    r = await admin("/switch", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "shop=" + shopB.id });
    assert.doesNotMatch(r.headers.get("location") || "", /home$/);
    assert.doesNotMatch(await (await admin("/orders")).text(), /Ruwan/);
    const forged = cookie.replace(tA.id, shopB.id);
    assert.equal((await fetch(url + "/admin/home", { redirect: "manual", headers: { cookie: forged } })).status, 302);
    await platform.updateConnection(shopB.id, { app_secret: "appsecretB" });
    await platform.loadTenant(shopB.id, { fresh: true });
    r = await fetch(url + "/wa/" + shopB.id, { method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": "sha256=bad" }, body: "{}" });
    assert.equal(r.status, 401);
    const bodyB = JSON.stringify({ entry: [] });
    r = await fetch(url + "/wa/" + shopB.id, { method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": "sha256=" + require("crypto").createHmac("sha256", "appsecretB").update(bodyB).digest("hex") }, body: bodyB });
    assert.equal(r.status, 200);
    const vt = (await platform.getShopRow(shopB.id)).settings.verify_token;
    assert.equal(await (await fetch(url + `/wa/${shopB.id}?hub.mode=subscribe&hub.verify_token=${vt}&hub.challenge=42`)).text(), "42");
    assert.equal((await fetch(url + `/wa/${tA.id}?hub.mode=subscribe&hub.verify_token=${vt}&hub.challenge=42`)).status, 403);
    ok("no switching into another shop, forged cookies refused, per-shop signature and verify token");
    // 17. Phase 4: shop type, setup guide, plans and limits, super admin
    assert.ok(shopB, "shop B");
    const tB2 = await platform.loadTenant(shopB.id, { fresh: true });
    assert.ok(tB2.catalog.categories.some((c) => c.name === "Sports"), "shoe shop starts with shoe categories");
    assert.ok(tB2.catalog.categories.some((c) => c.parent === "men-shoes"), "with sub-categories");
    assert.equal(tB2.shop.bot.business_type, "shoe shop");
    assert.match(await (await asB("/products/new")).text(), /value="38, 39, 40, 41, 42, 43"/);
    const setupHtml = await (await asB("/setup")).text();
    assert.match(setupHtml, /Set up your shop[\s\S]*Add your Gemini AI key[\s\S]*aistudio\.google\.com\/apikey/);
    assert.match(setupHtml, new RegExp(`/wa/${shopB.id}`));
    assert.match(await (await asB("/home")).text(), /Finish setting up/);
    r = await form2("/setup/gemini", { gemini_key: "not a key" });
    assert.match(new URL(r.headers.get("location") || "/", url).searchParams.get("err") || "", /doesn.t look like/, r.status + " " + r.headers.get("location"));
    ok("sign-up with a shop type gives starter categories and options; setup guide with Gemini key steps");

    // super admin
    assert.equal((await asB("/super")).status, 403, "shop owners can't open the super admin");
    const su2 = await platform.createUser({ email: "admin@syetalabs.org", name: "Syeta", password: "superpass1" });
    await require("../lib/db").query("UPDATE users SET is_super=true WHERE id=$1", [su2.id]);
    const sl = await fetch(url + "/admin/login", { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "email=admin@syetalabs.org&password=superpass1" });
    const ckS = sl.headers.get("set-cookie").split(";")[0];
    const asS = (p, opts = {}) => fetch(url + "/admin" + p, { redirect: "manual", ...opts, headers: { cookie: ckS, ...(opts.headers || {}) } });
    const formS = (p, o) => asS(p, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(o).toString() });
    const allHtml = await (await asS("/super")).text();
    assert.match(allHtml, /lanka-bag-house/); assert.match(allHtml, /Kandy Shoe Store/);
    assert.match(await (await asS("/super/shops/" + shopB.id)).text(), /sachini@shoes\.lk/);
    const usedB = await tenant.run(tB2, () => require("../lib/plans").aiUsed());
    r = await formS("/super/shops/" + shopB.id, { plan: "starter", status: "active", trial_ends_at: "", "l:ai_replies": String(usedB + 1), "l:products": "0", note: "pilot" });
    assert.equal(r.status, 302);
    let rowB2 = await platform.getShopRow(shopB.id);
    assert.equal(rowB2.plan, "starter"); assert.equal(rowB2.status, "active"); assert.equal(rowB2.settings.limits.ai_replies, usedB + 1);
    ok("super admin sees every shop, opens one, and sets plan, status and limits");

    // super admin has its own area with no shop tabs
    assert.equal(sl.headers.get("location"), "/admin/super", "super admin lands on All shops");
    assert.doesNotMatch(allHtml, /href="\/admin\/orders"|href="\/admin\/products"/, "no shop tabs in the admin area");
    r = await asS("/orders");
    assert.equal(r.status, 302); assert.equal(r.headers.get("location"), "/admin/super");
    r = await formS("/switch", { shop: tA.id });
    const ckS2 = r.headers.get("set-cookie").split(";")[0];
    const inShop = await (await fetch(url + "/admin/home", { headers: { cookie: ckS2 } })).text();
    assert.match(inShop, /as Syeta admin[\s\S]*Back to All shops/); assert.match(inShop, /href="\/admin\/orders"/);
    r = await fetch(url + "/admin/switch", { method: "POST", redirect: "manual", headers: { cookie: ckS2, "content-type": "application/x-www-form-urlencoded" }, body: "shop=_" });
    assert.equal(r.headers.get("location"), "/admin/super");
    // shop owners can't use the admin-area cookie trick
    r = await form2("/switch", { shop: "_" });
    assert.notEqual(r.headers.get("location"), "/admin/super");
    // delete a shop (needs the exact name)
    const tmp = await platform.signUp({ email: "tmp@x.lk", password: "tmppass12", name: "T", shopName: "Temp Shop", whatsapp: "" });
    r = await formS("/super/shops/" + tmp.shop.id + "/delete", { confirm: "temp" });
    assert.ok(await platform.getShopRow(tmp.shop.id), "wrong name keeps the shop");
    r = await formS("/super/shops/" + tmp.shop.id + "/delete", { confirm: "Temp Shop" });
    assert.equal(await platform.getShopRow(tmp.shop.id), null);
    assert.equal(await platform.getUserByEmail("tmp@x.lk"), null, "its only login is removed");
    ok("super admin area is separate, opens shops with a banner, and deletes shops");

    // Starter: no Excel export, product limit, AI reply limit
    r = await asB("/orders.csv");
    assert.equal(r.status, 302);
    assert.match(new URL(r.headers.get("location"), url).searchParams.get("err"), /Growth and Pro/);
    r = await form2("/products/new", { name: "X", price: "1", category: "sports-shoes", active: "1" });
    assert.match(new URL(r.headers.get("location") || "/", url).searchParams.get("err") || "", /plan allows 0 products/);
    assert.match(await (await asB("/settings?tab=plan")).text(), /Your plan: Starter[\s\S]*AI replies this month/);
    const msgB = (from, id) => fetch(url + "/wa/" + shopB.id, { method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": "sha256=" + require("crypto").createHmac("sha256", "appsecretB").update(JSON.stringify({ entry: [{ changes: [{ value: { contacts: [], messages: [{ from, id, type: "text", text: { body: "hi" } }] } }] }] })).digest("hex") },
      body: JSON.stringify({ entry: [{ changes: [{ value: { contacts: [], messages: [{ from, id, type: "text", text: { body: "hi" } }] } }] }] }) });
    reset(); script = [{ text: "Hello from the AI" }];
    await msgB("94775550009", "mL1"); await sleep(900);
    assert.equal(to("94775550009").at(-1).text.body, "Hello from the AI");
    reset(); script = [{ text: "should not be used" }];
    await msgB("94775550009", "mL2"); await sleep(900);
    assert.match(to("94775550009").at(-1).text.body, /team will reply/);
    assert.equal(await tenant.run(tB2, () => store.get("usage:ai_alert:" + require("../lib/plans").month())), true, "owner alerted once");
    assert.equal(geminiCalls.length, 0, "no AI call after the limit");
    ok("Starter plan: no Excel export, product limit, monthly AI reply limit with a polite reply and an owner alert");

    // trial ended -> bot quiet, owner sees why
    await formS("/super/shops/" + shopB.id, { plan: "growth", status: "trial", trial_ends_at: "2020-01-01" });
    reset(); script = [{ text: "nope" }];
    await msgB("94775550010", "mT1"); await sleep(900);
    assert.equal(to("94775550010").length, 0);
    assert.match(await (await asB("/home")).text(), /free trial has ended/);
    await formS("/super/shops/" + shopB.id, { plan: "growth", status: "active", trial_ends_at: "" });
    ok("ended trial: the bot stops replying and the shop is told; super admin can turn it back on");

  }

    // 17. One-click connect (Embedded Signup) and the WhatsApp Business app (Coexistence)
    {
      Object.assign(process.env, { META_APP_ID: "1483", META_APP_SECRET: "metasecret", META_CONFIG_ID: "cfg9" });
      // Sign-up needs a WhatsApp number with country code
      const noCc = await fetch(url + "/admin/signup", { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ name: "Dilini", shop_name: "Galle Fashion", shop_type: "clothing", whatsapp: "0771234000", email: "dilini@galle.lk", password: "galle12345" }).toString() });
      assert.equal(noCc.status, 400);
      assert.match(await noCc.text(), /country code/);
      const su = await fetch(url + "/admin/signup", { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ name: "Dilini", shop_name: "Galle Fashion", shop_type: "clothing", whatsapp: "+94771234000", email: "dilini@galle.lk", password: "galle12345" }).toString() });
      const ckC = su.headers.get("set-cookie").split(";")[0];
      const asC = (p, opts = {}) => fetch(url + "/admin" + p, { redirect: "manual", ...opts, headers: { cookie: ckC, ...(opts.headers || {}) } });
      const formC = (p, o) => asC(p, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(o).toString() });
      // Delivery and payment isn't ticked until it's saved with complete bank details
      const stepDone = async () => /<li class="done"><a href="\/admin\/settings\?tab=delivery"/.test(await (await asC("/setup")).text());
      assert.equal(await stepDone(), false);
      const dl = { section: "delivery", colombo_fee: "350", outstation_fee: "450", days_colombo: "1-2 days", days_outstation: "2-4 days", free_over: "0", colombo_cities: "colombo", pm_bank: "1", cod_max: "0", bank: "", branch: "", account_name: "", account_number: "", payment_deadline_hours: "24" };
      assert.match((await formC("/settings", dl)).headers.get("location") || "", /err=Bank/);
      assert.equal(await stepDone(), false);
      await formC("/settings", { ...dl, bank: "BOC", account_name: "Galle Fashion", account_number: "0012345678" });
      assert.equal(await stepDone(), true);
      const page = await (await asC("/settings?tab=whatsapp")).text();
      assert.match(page, /Connect with Facebook/);
      assert.match(page, /config_id: "cfg9"/);
      assert.match(page, /appId: "1483"/);
      assert.ok(page.indexOf("Gemini AI key and order alerts") < page.indexOf("Advanced: use your own Meta app"), "Gemini key is outside the advanced section");
      assert.match(page, /You type your WhatsApp number inside that window/);
      const setupPage = await (await asC("/setup")).text();
      assert.match(setupPage, /Connect with Facebook/);
      assert.match(setupPage, /<details class="card"><summary><b>Advanced: use your own Meta app instead/);
      const shopC = (await platform.shopsOfUser((await platform.getUserByEmail("dilini@galle.lk")).id))[0];

      // a bad code is reported, nothing saved
      let r = await formC("/settings/connect-whatsapp", { code: "expired", waba_id: "", phone_number_id: "" });
      assert.match(new URL(r.headers.get("location"), url).searchParams.get("err") || "", /Couldn't connect WhatsApp: Invalid verification code/);
      // a brand-new number: account found from the token, webhooks subscribed, number registered with a PIN
      metaCalls.length = 0;
      r = await formC("/settings/connect-whatsapp", { code: "GOOD1", waba_id: "", phone_number_id: "", is_on_biz_app: "", event: "FINISH" });
      assert.match(new URL(r.headers.get("location"), url).searchParams.get("ok") || "", /WhatsApp connected: \+94 71 000 0888/);
      assert.deepEqual(metaCalls, ["exchange:GOOD1", "subscribe:88001:Bearer BT_GOOD1", "register:888:true"]);
      let tC = await platform.loadTenant(shopC.id, { fresh: true });
      assert.equal(tC.keys.phoneId, "888"); assert.equal(tC.keys.wabaId, "88001"); assert.equal(tC.keys.waToken, "BT_GOOD1");
      assert.ok(!JSON.stringify((await platform.getShopRow(shopC.id)).secrets).includes("BT_GOOD1"), "business token encrypted");
      // the same shop moves to its WhatsApp Business app number: no register, contacts + history sync asked for
      metaCalls.length = 0;
      r = await formC("/settings/connect-whatsapp", { code: "GOOD2", waba_id: "77001", phone_number_id: "777", is_on_biz_app: "1", event: "FINISH" });
      assert.match(new URL(r.headers.get("location"), url).searchParams.get("ok") || "", /Business app keeps working/);
      assert.deepEqual(metaCalls, ["exchange:GOOD2", "subscribe:77001:Bearer BT_GOOD2", "sync:smb_app_state_sync", "sync:history"]);
      tC = await platform.loadTenant(shopC.id, { fresh: true });
      assert.equal(tC.keys.phoneId, "777"); assert.equal(tC.settings.coexistence, true);
      assert.match(await (await asC("/settings?tab=whatsapp")).text(), /also in your WhatsApp Business app/);
      // staff can't connect numbers
      ok("one-click connect: code swapped for a token, account and number found, webhooks on, new numbers registered, Business app numbers synced");

      // the shared webhook: signed by the Syeta app, routed by number
      const signed = (obj) => { const raw = JSON.stringify(obj); return fetch(url + "/webhook", { method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": "sha256=" + require("crypto").createHmac("sha256", "metasecret").update(raw).digest("hex") }, body: raw }); };
      assert.equal((await fetch(url + "/webhook", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 401, "unsigned rejected");
      const v = await fetch(url + "/webhook?hub.mode=subscribe&hub.verify_token=" + require("../lib/meta").verifyToken() + "&hub.challenge=abc");
      assert.equal(await v.text(), "abc");
      reset(); script = [{ text: "Hello from Galle Fashion" }];
      r = await signed({ entry: [{ id: "77001", changes: [{ field: "messages", value: { metadata: { phone_number_id: "777" }, contacts: [{ wa_id: "94776660001", profile: { name: "Nadee" } }], messages: [{ from: "94776660001", id: "mC1", type: "text", text: { body: "hi" } }] } }] }] });
      assert.equal(r.status, 200);
      await sleep(1000);
      assert.equal(to("94776660001").at(-1)?.text?.body, "Hello from Galle Fashion");
      // old chats and contact names from the app
      await signed({ entry: [{ id: "77001", changes: [{ field: "history", value: { messaging_product: "whatsapp", metadata: { phone_number_id: "777" }, history: [{ metadata: { phase: 0, chunk_order: 1, progress: 100 }, threads: [{ id: "94776660002", messages: [
        { from: "94776660002", id: "h1", timestamp: "1700000000", type: "text", text: { body: "Do you have red sarees?" } },
        { from: "94710000777", id: "h2", timestamp: "1700000100", type: "text", text: { body: "Yes, Rs. 8,500" } }] }] }] } }] }] });
      await signed({ entry: [{ id: "77001", changes: [{ field: "smb_app_state_sync", value: { metadata: { phone_number_id: "777" }, state_sync: [{ type: "contact", action: "add", contact: { full_name: "Ishara Perera", phone_number: "94776660002" } }] } }] }] });
      await sleep(400);
      let sC = await tenant.run(tC, () => store.get("session:94776660002"));
      assert.equal(sC.history.map((h) => h.role + ":" + h.parts[0].text).join("|"), "user:Do you have red sarees?|model:Yes, Rs. 8,500");
      assert.equal(sC.contact_name, "Ishara Perera");
      // the owner answers from the WhatsApp Business app -> the bot steps back for that chat
      await signed({ entry: [{ id: "77001", changes: [{ field: "smb_message_echoes", value: { metadata: { phone_number_id: "777" }, message_echoes: [{ from: "94710000777", to: "94776660001", id: "e1", timestamp: "1700000200", type: "text", text: { body: "I'll send photos now" } }] } }] }] });
      await sleep(300);
      sC = await tenant.run(tC, () => store.get("session:94776660001"));
      assert.equal(sC.paused, true);
      assert.match(sC.history.at(-1).parts[0].text, /I'll send photos now/);
      reset(); script = [{ text: "should stay quiet" }];
      await signed({ entry: [{ id: "77001", changes: [{ field: "messages", value: { metadata: { phone_number_id: "777" }, contacts: [], messages: [{ from: "94776660001", id: "mC2", type: "text", text: { body: "ok thanks" } }] } }] }] });
      await sleep(900);
      assert.equal(to("94776660001").length, 0, "bot quiet while the owner is chatting from the app");
      assert.equal(await tenant.run(tA, () => store.get("session:94776660001")), null, "nothing leaked to shop A");
      ok("shared webhook: signed, routed by number; Business app history, contacts and owner replies handled (bot steps back)");
      for (const k of ["META_APP_ID", "META_APP_SECRET", "META_CONFIG_ID"]) delete process.env[k];
    }

    assert.throws(() => require("child_process").execFileSync(process.execPath, ["-e", "require('./lib/tenant').current()"], { cwd: path.join(__dirname, ".."), stdio: "pipe" }), /No shop in context/);
    ok("shop data can only be read inside a shop's context");

    console.log(`\nAll ${pass} checks passed`);
    server.close(); fake.close();
  });
  await require("../lib/db").pool.end();
  const c1 = new Client({ connectionString: adminUrl }); await c1.connect(); await c1.query(`DROP DATABASE IF EXISTS ${dbName}`); await c1.end();
  setTimeout(() => process.exit(0), 300);
})().catch((e) => { console.error("FAILED:", e); process.exit(1); });
