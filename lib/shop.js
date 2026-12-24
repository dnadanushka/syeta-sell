// The shop: catalog, stock, sessions (cart + chat memory), orders and the AI's tools.

const fs = require("fs");
const path = require("path");
const store = require("./store");
const wa = require("./whatsapp");
const { buildInvoice, money } = require("./invoice");
const templates = require("./templates");

const tenant = require("./tenant");
const lk = require("./lk");

const DATA_DIR = path.join(__dirname, "..", "data");
const readJson = (f) => JSON.parse(fs.readFileSync(path.join(DATA_DIR, f), "utf8"));
const DEFAULT_BOT = { business_type: "online shop", persona: "", rules: "", info: "" };

const { PUBLIC_URL = process.env.RENDER_EXTERNAL_URL || "", HANDOFF_TIMEOUT_MIN = "30" } = process.env;
const HANDOFF_MS = Number(HANDOFF_TIMEOUT_MIN) * 60 * 1000;

// Shop settings and the catalog belong to the shop in context. `shop` and `catalog` below are
// live views of the current shop's documents, so the rest of this file reads like a single shop.
function live(name) {
  const obj = () => tenant.current()[name];
  return new Proxy({}, {
    get: (_, k) => obj()[k],
    set: (_, k, v) => { obj()[k] = v; return true; },
    deleteProperty: (_, k) => delete obj()[k],
    has: (_, k) => k in obj(),
    ownKeys: () => Reflect.ownKeys(obj()),
    getOwnPropertyDescriptor: (_, k) => {
      const d = Object.getOwnPropertyDescriptor(obj(), k);
      if (d) d.configurable = true;
      return d;
    },
  });
}
const shop = live("shop");
const catalog = live("catalog");
const reindex = () => { const t = tenant.current(); t.byId = new Map(t.catalog.products.map((p) => [p.id, p])); };

// Starting settings for a brand-new shop. The demo shop ("demo") starts from data/*.json.
function newShopDefaults(name) {
  const demo = readJson("shop.json");
  return {
    ...demo,
    name: name || "My shop",
    tagline: "",
    phone: "",
    address: "",
    hours: "",
    bank: { bank: "", branch: "", account_name: "", account_number: "" },
    delivery: { ...demo.delivery, colombo_cities: demo.delivery.colombo_cities },
    payment_methods: ["bank_transfer", "cod"],
  };
}

// Loads the current shop's settings + catalog from the database (first time: writes the defaults).
async function loadConfig({ seed, name } = {}) {
  const t = tenant.current();
  const savedShop = await store.get("cfg:shop");
  const savedCat = await store.get("cfg:catalog");
  t.shop = savedShop || (seed === "demo" ? readJson("shop.json") : newShopDefaults(name));
  t.shop.bot = { ...DEFAULT_BOT, ...(seed === "demo" && !savedShop ? { business_type: "bag shop" } : {}), ...(t.shop.bot || {}) };
  t.catalog = savedCat || (seed === "demo" ? readJson("catalog.json") : { categories: [], products: [] });
  reindex();
  if (!savedShop) await store.set("cfg:shop", t.shop);
  if (!savedCat) await store.set("cfg:catalog", t.catalog);
}

async function saveShop() {
  await store.set("cfg:shop", tenant.current().shop);
}
async function saveCatalog() {
  reindex();
  await store.set("cfg:catalog", tenant.current().catalog);
}
const owners = () => tenant.current().owners;
// Public address of this server, for links Meta and customers open (photos, invoices).
const publicUrl = () => String(process.env.PUBLIC_URL || PUBLIC_URL || "").replace(/\/$/, "");

const isActive = (p) => p && p.active !== false;
const activeProducts = () => catalog.products.filter(isActive);
// Categories can have a parent ("Shoes" > "Sports shoes"). Products sit in any of them.
const catById = (id) => catalog.categories.find((c) => c.id === id);
const catName = (id) => {
  const c = catById(id);
  if (!c) return id;
  const parent = c.parent && catById(c.parent);
  return parent ? `${parent.name} › ${c.name}` : c.name;
};
// A category and all its sub-categories
const catFamily = (id) => [id, ...catalog.categories.filter((c) => c.parent === id).map((c) => c.id)];
const imageUrl = (p) => {
  if (!p.image || !publicUrl()) return null;
  return `${publicUrl()}/s/${tenant.current().slug}/products/${p.image}${p.image_v ? "?v=" + p.image_v : ""}`;
};
const findProduct = (id) => tenant.current().byId.get(String(id || "").trim().toUpperCase());
// ---------- Product options and variants ----------
// Any product can have up to 3 options (Colour, Size, Model…). Each combination is a variant with its own
// stock in p.colors (key "Black / M"), and optionally its own price in p.variant_prices.
// Old products with only colours keep working: their options are one "Colour" option.
const SEP = " / ";
const variantsOf = (p) => Object.keys(p.colors || {});
function optionsOf(p) {
  if (p.options?.length) return p.options;
  return [{ name: "Colour", values: variantsOf(p) }];
}
const optionLabel = (p) => optionsOf(p).map((o) => o.name.toLowerCase()).join(" / ");
const variantPrice = (p, v) => {
  const x = p.variant_prices?.[v];
  return x != null && x !== "" && !Number.isNaN(Number(x)) ? Number(x) : p.price;
};
const norm = (x) => String(x || "").toLowerCase().split(/\s*[\/,|]\s*|\s+-\s+|\s+/).filter(Boolean).sort().join(" ");
// Match what the customer or AI wrote ("m black", "Black/M") to a variant key
function findColor(p, wanted) {
  const keys = variantsOf(p);
  const w = String(wanted || "").trim().toLowerCase();
  if (!w) return keys.length === 1 ? keys[0] : undefined;
  return keys.find((k) => k.toLowerCase() === w) || keys.find((k) => norm(k) === norm(w));
}
// Every combination of option values, e.g. [["Black","M"],["Black","L"],...] -> "Black / M"
function combos(options) {
  return options.reduce((acc, o) => acc.flatMap((a) => o.values.map((v) => [...a, v])), [[]]).map((a) => a.join(SEP));
}
const paymentMethods = () => (shop.payment_methods?.length ? shop.payment_methods : ["bank_transfer"]);

// ---------- Stock (kept on each product's colours) ----------
async function getStock(p, color) {
  return Math.max(0, Number(p.colors[color]) || 0);
}
async function changeStock(p, color, delta) {
  p.colors[color] = Math.max(0, (Number(p.colors[color]) || 0) + delta);
  await saveCatalog();
  return p.colors[color];
}
async function setStock(p, color, n) {
  p.colors[color] = Math.max(0, Math.floor(Number(n) || 0));
  await saveCatalog();
}
async function productView(p) {
  const prices = {};
  for (const v of variantsOf(p)) if (variantPrice(p, v) !== p.price) prices[v] = variantPrice(p, v);
  return {
    id: p.id, name: p.name, category: catName(p.category), price: p.price,
    options: optionsOf(p).map((o) => `${o.name}: ${o.values.join(", ")}`),
    variants_in_stock: { ...p.colors },
    ...(Object.keys(prices).length ? { variant_prices: prices } : {}),
    ...(p.weight_kg ? { weight_kg: p.weight_kg } : {}),
    description: p.description,
  };
}

// ---------- Sessions ----------
const newSession = (wa_id) => ({ wa_id, history: [], cart: [], customer: {}, focus: null, referral: null, paused: false });
async function getSession(wa_id) {
  return (await store.get("session:" + wa_id)) || newSession(wa_id);
}
async function saveSession(s) {
  s.updated_at = new Date().toISOString();
  await store.set("session:" + s.wa_id, s);
}
async function resetSession(wa_id) {
  await store.del("session:" + wa_id);
}
// Adds a line to chat memory, merging with the previous entry if it has the same role
function remember(s, role, text) {
  const last = s.history[s.history.length - 1];
  if (last && last.role === role) last.parts[0].text += "\n" + text;
  else s.history.push({ role, parts: [{ text }] });
}

// ---------- Human handoff ----------
// A chat handed to staff stays paused until staff resume it, or until nobody from
// staff has written for HANDOFF_TIMEOUT_MIN minutes (then the bot takes over again).
function handoffActive(s) {
  if (!s.paused) return false;
  const last = Date.parse(s.staff_active_at || s.paused_at || 0) || 0;
  if (HANDOFF_MS > 0 && Date.now() - last > HANDOFF_MS) {
    s.paused = false;
    s.auto_resumed = true;
    return false;
  }
  return true;
}
async function pauseChat(wa_id, reason) {
  const s = await getSession(wa_id);
  Object.assign(s, { paused: true, paused_at: new Date().toISOString(), staff_active_at: null, waiting_note_at: null, handoff_reason: reason || "paused by staff" });
  await saveSession(s);
  return s;
}
async function resumeChat(wa_id) {
  const s = await getSession(wa_id);
  s.paused = false;
  await saveSession(s);
  return s;
}
// Staff writes to a customer as the shop (from /admin or the "reply" WhatsApp command)
async function staffReply(wa_id, text) {
  const s = await getSession(wa_id);
  const ok = await wa.sendText(wa_id, text);
  if (ok) {
    remember(s, "model", text);
    s.staff_active_at = new Date().toISOString();
    if (!s.paused) Object.assign(s, { paused: true, paused_at: s.staff_active_at, handoff_reason: "staff replied" });
    await saveSession(s);
  }
  return ok;
}
// ---------- WhatsApp Business app (Coexistence) ----------
// The owner keeps using the WhatsApp Business app on the same number. Meta copies their replies to us.
const echoText = (m) => m.text?.body || m.image?.caption || m.interactive?.body?.text || `[sent a ${m.type || "message"} from the WhatsApp Business app]`;
// The owner answered a customer from the app: remember it, and let the person handle that chat for now
async function ownerAppReply(m) {
  const to = String(m.to || "").replace(/\D/g, "");
  if (!to) return;
  const s = await getSession(to);
  remember(s, "model", echoText(m));
  s.staff_active_at = new Date().toISOString();
  s.waiting_note_at = s.staff_active_at; // they're talking to a person already: no "a team member will reply" note
  if (!s.paused) Object.assign(s, { paused: true, paused_at: s.staff_active_at, handoff_reason: "owner replied from the WhatsApp Business app" });
  await saveSession(s);
}
// Up to 180 days of old chats, sent in chunks after a Coexistence signup. Kept as chat memory
// (oldest first, last 40 lines per customer) so the bot knows the customer's past.
async function importHistory(chunks) {
  for (const chunk of chunks || []) {
    for (const th of chunk.threads || []) {
      const wa_id = String(th.id || "").replace(/\D/g, "");
      if (!wa_id) continue;
      const s = await getSession(wa_id);
      const seen = new Set(s.imported_ids || []);
      const msgs = (th.messages || []).filter((m) => m.id && !seen.has(m.id)).sort((a, b) => Number(a.timestamp) - Number(b.timestamp));
      if (!msgs.length) continue;
      const old = { history: [] };
      for (const m of msgs) {
        const fromCustomer = String(m.from || "").replace(/\D/g, "") === wa_id;
        const text = m.text?.body || m.image?.caption || `[${m.type || "message"}]`;
        remember(old, fromCustomer ? "user" : "model", text);
        seen.add(m.id);
      }
      s.history = [...old.history, ...s.history].slice(-40);
      s.imported_ids = [...seen].slice(-500);
      s.imported_at = new Date().toISOString();
      await saveSession(s);
    }
  }
}
// The app's contact names, so the dashboard and the bot use the name the owner saved
async function syncContacts(list) {
  for (const x of list || []) {
    const c = x.contact || {};
    const wa_id = String(c.phone_number || "").replace(/\D/g, "");
    if (!wa_id || x.action === "remove") continue;
    const s = await getSession(wa_id);
    s.contact_name = c.full_name || c.first_name || s.contact_name;
    await saveSession(s);
  }
}
async function waitingChats() {
  return (await store.list("session:")).filter((s) => s.paused);
}

// ---------- Delivery + totals ----------
function isLocal(city) {
  const c = String(city || "").toLowerCase();
  return (shop.delivery.colombo_cities || []).some((x) => x && c.includes(String(x).toLowerCase()));
}
// Delivery fee = area fee (Colombo / outstation, or the shop's fee for the customer's district)
// + weight fee (per kg above the first kg(s), when products have a weight). null = city not known yet.
function totalWeight(items) {
  return (items || []).reduce((a, i) => a + (Number(findProduct(i.product_id)?.weight_kg) || 0) * (Number(i.qty) || 1), 0);
}
function areaFee(customer) {
  const d = shop.delivery;
  const city = customer?.city;
  if (d.mode === "district") {
    const dist = lk.districtOf(customer?.district, city);
    const fee = dist && d.districts?.[dist];
    if (fee != null && fee !== "") return { fee: Number(fee), district: dist };
    return { fee: isLocal(city) ? d.colombo_fee : d.outstation_fee, district: dist };
  }
  return { fee: isLocal(city) ? d.colombo_fee : d.outstation_fee };
}
function deliveryFee(customerOrCity, subtotal, items) {
  const customer = typeof customerOrCity === "object" && customerOrCity ? customerOrCity : { city: customerOrCity };
  const d = shop.delivery;
  if (d.free_over > 0 && subtotal >= d.free_over) return 0;
  if (!String(customer.city || customer.district || "").trim()) return null;
  let fee = areaFee(customer).fee;
  const w = d.weight || {};
  if (Number(w.per_kg) > 0) {
    const extra = Math.max(0, Math.ceil(totalWeight(items) - (Number(w.included_kg) || 0)));
    fee += extra * Number(w.per_kg);
  }
  return fee;
}
function cartSummary(s) {
  s.cart = s.cart.filter((i) => isActive(findProduct(i.product_id)));
  const items = s.cart.map((i) => {
    const p = findProduct(i.product_id);
    const price = variantPrice(p, i.color);
    return { product_id: p.id, name: p.name, color: i.color, qty: i.qty, unit_price: price, line_total: price * i.qty };
  });
  const subtotal = items.reduce((a, b) => a + b.line_total, 0);
  const fee = items.length ? deliveryFee(s.customer, subtotal, items) : 0;
  return { items, subtotal, delivery_fee: fee, total: fee == null ? null : subtotal + fee };
}

// ---------- Cash on delivery confirmation ----------
function codSummary(o) {
  const c = o.customer || {};
  return (
    `🧾 *Order ${o.id}* – cash on delivery\n` +
    o.items.map((i) => `• ${i.qty} x ${i.name}${i.color ? ` (${i.color})` : ""}`).join("\n") +
    `\nTotal to pay on delivery: *${money(o.total)}*\n📍 ${[c.name, c.address, c.city].filter(Boolean).join(", ")}\n\n` +
    `Please tap *Confirm order* so we can pack it. We only send cash-on-delivery orders that are confirmed.`
  );
}
async function sendCodConfirm(o, prefix = "") {
  return wa.sendButtons(o.wa_id, prefix + codSummary(o), [
    { id: `codok:${o.id}`, title: "✅ Confirm order" },
    { id: `codno:${o.id}`, title: "❌ Cancel order" },
  ]);
}
// The customer tapped Confirm or Cancel. Returns a short result for logs.
async function handleCodTap(from, tap) {
  const [kind, id] = tap.split(":");
  const o = await getOrder(id);
  if (!o || o.wa_id !== from) return "not-found";
  if (o.status !== "cod_pending") {
    await wa.sendText(from, `Order *${o.id}*: ${STATUS_TEXT[o.status]}.`);
    return "already";
  }
  if (kind === "codok") {
    await setOrderStatus(o.id, "cod_confirmed", "Confirmed by customer");
    await notifyOwners(`✅ ${o.id} confirmed by the customer (COD ${money(o.total)}). Ready to pack.`);
    return "confirmed";
  }
  await setOrderStatus(o.id, "cancelled", "Customer cancelled at COD confirmation");
  await notifyOwners(`❌ ${o.id} cancelled by the customer at COD confirmation.`);
  return "cancelled";
}

// ---------- Orders ----------
const STATUS_TEXT = {
  awaiting_payment: "Waiting for payment",
  slip_received: "Payment slip received, being checked",
  paid: "Paid, being packed",
  cod_pending: "Cash on delivery, waiting for the customer to confirm",
  cod_confirmed: "Confirmed (cash on delivery), being packed",
  shipped: "Shipped",
  delivered: "Delivered",
  cancelled: "Cancelled",
};
async function getOrder(id) {
  return store.get("order:" + String(id || "").trim().toUpperCase());
}
async function saveOrder(o) {
  await store.set("order:" + o.id, o);
}
async function listOrders() {
  const all = await store.list("order:");
  return all.sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
}
const orderLine = (o) => `${o.id} | ${money(o.total)} | ${STATUS_TEXT[o.status] || o.status} | ${o.customer?.name || "+" + o.wa_id}`;

async function notifyOwners(text) {
  // Outside the owner's 24h window this goes out as the "staff_alert" template (one line summary)
  const summary = text.split("\n").filter(Boolean).slice(0, 3).join(" | ");
  for (const n of owners()) await templates.notify(n, text, { name: "staff_alert", params: [summary] });
}

// Changes an order's status and tells the customer. Used by owner WhatsApp commands and the admin page.
async function setOrderStatus(id, status, note, by) {
  const o = await getOrder(id);
  if (!o) return { error: `Order ${id} not found` };
  if (status === "cancelled" && !["cancelled", "shipped", "delivered"].includes(o.status)) {
    for (const it of o.items) {
      const p = findProduct(it.product_id);
      if (p) await changeStock(p, it.color, it.qty);
    }
  }
  o.status = status;
  if (status === "shipped" && note) o.tracking = note;
  o.history.push({ status, at: new Date().toISOString(), note: note || undefined, by: by || undefined });
  await saveOrder(o);

  const msgs = {
    paid: `✅ Payment received for order *${o.id}* (${money(o.total)}). Thank you! We're packing your order now and will message you when it ships.`,
    cod_confirmed: `✅ Your order *${o.id}* is confirmed. We'll message you when it ships.`,
    shipped: `🚚 Your order *${o.id}* has been shipped!${note ? "\nTracking: " + note : ""}\nExpected delivery: ${deliveryDays(o)}.`,
    delivered: `📦 Your order *${o.id}* was delivered. We hope you love it! Reply here if you need anything.`,
    cancelled: `Your order *${o.id}* has been cancelled.${note ? " Reason: " + note : ""} Message us if you'd like to order again.`,
  };
  // Inside 24h of the customer's last message: normal text. Later: the approved template.
  const tpl = {
    paid: { name: "order_payment_received", params: [o.id, money(o.total)] },
    cod_confirmed: { name: "order_confirmed_cod", params: [o.id, money(o.total)] },
    shipped: { name: "order_shipped", params: [o.id, note || "will be shared soon", deliveryDays(o)] },
    delivered: { name: "order_delivered", params: [o.id] },
    cancelled: { name: "order_cancelled", params: [o.id, note || "cancelled by the shop"] },
  }[status];
  if (msgs[status]) o.last_notice = await templates.notify(o.wa_id, msgs[status], tpl);
  return { ok: true, order: o, sent_as: o.last_notice };
}
const deliveryDays = (o) => (isLocal(o.customer?.city) ? shop.delivery.days_colombo : shop.delivery.days_outstation);

// Creates an order, checks and reserves stock. Used by the bot (place_order) and by staff
// creating an order by hand on the admin page.
// items: [{product_id, color, qty, unit_price?}]
async function createOrder({ wa_id, customer, items, payment_method, status, delivery_fee, source, notify, cod_limit, created_by }) {
  wa_id = normalizePhone(wa_id);
  if (!wa_id) return { error: "Customer WhatsApp number is missing" };
  const merged = [];
  for (const i of items || []) {
    const p = findProduct(i.product_id);
    const qty = Math.floor(Number(i.qty) || 0);
    if (!p || qty < 1) continue;
    const color = findColor(p, i.color);
    if (!color) return { error: `${p.name} has no option "${i.color}"` };
    const line = merged.find((x) => x.product_id === p.id && x.color === color);
    if (line) line.qty += qty;
    else merged.push({ product_id: p.id, name: p.name, color, qty, unit_price: i.unit_price != null && i.unit_price !== "" ? Number(i.unit_price) : variantPrice(p, color) });
  }
  if (!merged.length) return { error: "Add at least one item" };
  for (const it of merged) {
    const left = await getStock(findProduct(it.product_id), it.color);
    if (left < it.qty) return { error: `Only ${left} left of ${it.name} (${it.color}).` };
  }
  merged.forEach((it) => (it.line_total = it.unit_price * it.qty));
  const subtotal = merged.reduce((a, b) => a + b.line_total, 0);
  let fee = delivery_fee != null && delivery_fee !== "" ? Number(delivery_fee) : deliveryFee(customer || {}, subtotal, merged);
  if (fee == null) fee = shop.delivery.outstation_fee;
  const total = subtotal + fee;
  const method = paymentMethods().includes(payment_method) || created_by ? payment_method || "bank_transfer" : paymentMethods()[0];
  if (cod_limit && method === "cod" && shop.cod_max && total > shop.cod_max)
    return { error: `Cash on delivery is only for orders up to ${money(shop.cod_max)}. Ask them to pay by bank transfer.` };

  for (const it of merged) await changeStock(findProduct(it.product_id), it.color, -it.qty);
  // Orders the bot takes for cash on delivery wait for the customer to tap "Confirm" (fewer fake COD orders).
  // Orders staff create by hand are already confirmed.
  const codConfirm = shop.cod_confirm !== false && !created_by;
  const st = status || (method === "cod" ? (codConfirm ? "cod_pending" : "cod_confirmed") : "awaiting_payment");
  const now = new Date().toISOString();
  const n = await store.incr("order_seq", 1001);
  const order = {
    id: `ORD-${n}`, wa_id, created_at: now, items: merged, subtotal, delivery_fee: fee, total,
    customer: { ...(customer || {}) }, payment_method: method, status: st,
    history: [{ status: st, at: now, note: created_by ? `created by ${created_by}` : undefined }],
    source: source || null, created_by: created_by || undefined,
  };
  await saveOrder(order);

  let invoice_sent = false;
  if (notify) {
    // Invoice + payment details are sent by code, not by the AI, so the numbers are always right.
    try {
      const pdf = await buildInvoice(order, shop);
      invoice_sent = await wa.sendDocument(wa_id, pdf, `Invoice-${order.id}.pdf`, `Invoice for order ${order.id}`);
    } catch (e) {
      console.error("invoice error:", e.message);
    }
    if (st === "awaiting_payment") {
      const b = shop.bank;
      await wa.sendText(
        wa_id,
        `🧾 *Order ${order.id}* – total *${money(order.total)}*\n\n` +
          `Please transfer to:\n🏦 ${b.bank} – ${b.branch}\n👤 ${b.account_name}\n🔢 *${b.account_number}*\n` +
          `Reference: *${order.id}*\n\n` +
          `After paying, send a photo of the slip here 📸. Please pay within ${shop.policies.payment_deadline_hours} hours to keep your order reserved.`
      );
    } else if (st === "cod_pending") {
      await sendCodConfirm(order);
    } else if (st === "cod_confirmed") {
      await wa.sendText(wa_id, `🧾 *Order ${order.id}* is confirmed – pay *${money(order.total)}* in cash when it arrives. Delivery in ${deliveryDays(order)}.`);
    } else if (st === "paid") {
      await wa.sendText(wa_id, `🧾 *Order ${order.id}* is confirmed and paid (${money(order.total)}). Thank you! We'll message you when it ships.`);
    }
  }
  if (!created_by) {
    await notifyOwners(
      `🛍️ New order ${order.id}\n${order.items.map((i) => `${i.qty} x ${i.name} (${i.color})`).join("\n")}\n` +
        `Total ${money(order.total)} – ${method === "cod" ? (st === "cod_pending" ? "COD, waiting for the customer to confirm" : "COD") : "bank transfer"}\n${order.customer.name}, ${order.customer.address}, ${order.customer.city}\n+${wa_id}` +
        (order.source ? `\nFrom ad: ${order.source.headline || order.source.ad_id}` : "")
    );
  }
  // remember on the customer's chat so the bot knows about it
  const sess = await getSession(wa_id);
  if (created_by) {
    sess.last_order = order.id;
    if (!sess.customer?.address) sess.customer = { ...(sess.customer || {}), ...order.customer };
    await saveSession(sess);
  }
  return { ok: true, order, invoice_sent };
}
// 0771234567 / +94 77 123 4567 / 771234567 -> 94771234567
function normalizePhone(v) {
  let d = String(v || "").replace(/\D/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  if (d.length === 10 && d.startsWith("0")) d = "94" + d.slice(1);
  if (d.length === 9 && d.startsWith("7")) d = "94" + d;
  return d;
}

// ---------- WhatsApp UI pieces the AI (or a button tap) can trigger ----------
async function sendProductCard(to, p) {
  const v = await productView(p);
  const inStock = Object.entries(v.variants_in_stock).filter(([, n]) => n > 0).map(([c]) => c);
  const prices = variantsOf(p).map((x) => variantPrice(p, x));
  const lo = Math.min(...prices, p.price), hi = Math.max(...prices, p.price);
  const label = optionLabel(p);
  const body =
    `*${p.name}*\n${lo === hi ? money(p.price) : `${money(lo)} – ${money(hi)}`}\n\n${p.description}\n\n` +
    (inStock.length ? `In stock (${label}): ${inStock.join(", ")}` : "Sorry, this one is out of stock right now.");
  const buttons = [
    ...(inStock.length ? [{ id: `order:${p.id}`, title: "🛒 Order this" }] : []),
    { id: `cat:${p.category}`, title: "See similar" },
    { id: "menu", title: "All categories" },
  ];
  return wa.sendButtons(to, body, buttons, imageUrl(p));
}
async function sendCategoryMenu(to) {
  return wa.sendList(to, `What are you looking for today? 👜`, "View categories", [
    { title: "Categories", rows: catalog.categories.filter((c) => !c.parent || !catById(c.parent)).filter((c) => activeProducts().some((p) => catFamily(c.id).includes(p.category))).slice(0, 10).map((c) => ({ id: `cat:${c.id}`, title: c.name.slice(0, 24), description: (c.description || "").slice(0, 72) })) },
  ]);
}
async function sendCategoryList(to, categoryId) {
  // A parent category with sub-categories first offers the sub-categories
  const subs = catalog.categories.filter((c) => c.parent === categoryId && activeProducts().some((p) => p.category === c.id));
  const own = activeProducts().filter((p) => p.category === categoryId);
  if (subs.length && !own.length) {
    return wa.sendList(to, `*${catName(categoryId)}* – which type? 👇`, "View types", [
      { title: catName(categoryId).slice(0, 24), rows: subs.slice(0, 10).map((c) => ({ id: `cat:${c.id}`, title: c.name.slice(0, 24), description: (c.description || "").slice(0, 72) })) },
    ]);
  }
  const items = activeProducts().filter((p) => catFamily(categoryId).includes(p.category)).slice(0, 10);
  if (!items.length) return false;
  return wa.sendList(to, `Here are our *${catName(categoryId)}*. Tap one to see photos and options.`, "View products", [
    { title: catName(categoryId).slice(0, 24), rows: items.map((p) => ({ id: `prod:${p.id}`, title: p.name.slice(0, 24), description: `${money(p.price)} · ${variantsOf(p).join(", ")}`.slice(0, 72) })) },
  ]);
}

// Which product did a Click-to-WhatsApp ad point to?
function productFromReferral(ref) {
  if (!ref) return null;
  const byAd = activeProducts().find((p) => p.ad_ids?.includes(String(ref.source_id)));
  if (byAd) return byAd;
  const hay = [ref.headline, ref.body, ref.source_url].join(" ").toLowerCase();
  return (
    activeProducts().find((p) => hay.includes(p.id.toLowerCase()) || hay.includes(p.name.toLowerCase())) ||
    activeProducts().find((p) => p.ad_keywords?.some((k) => hay.includes(k.toLowerCase()))) ||
    null
  );
}

// ---------- AI tools ----------
const tools = () => [
  {
    name: "search_products",
    description: "Search the catalog. Use for any question about what we sell, prices, colours or stock. All filters optional.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Words to match, in English, e.g. 'laptop backpack', 'leather'" },
        category: { type: "string", enum: catalog.categories.map((c) => c.id) },
        max_price: { type: "number" },
      },
    },
  },
  {
    name: "show_product",
    description: "Send the customer a product card (photo, price, options, Order button). Use when a customer is interested in one specific product.",
    parameters: { type: "object", properties: { product_id: { type: "string" } }, required: ["product_id"] },
  },
  {
    name: "show_category",
    description: "Send a tappable list of the products in one category, or of all categories if category is omitted.",
    parameters: { type: "object", properties: { category: { type: "string", enum: catalog.categories.map((c) => c.id) } } },
  },
  {
    name: "add_to_cart",
    description: "Add a product to the customer's cart. If it has more than one variant in stock (colour, size, model…), ask which one first.",
    parameters: {
      type: "object",
      properties: { product_id: { type: "string" }, color: { type: "string", description: "The variant exactly as listed, e.g. 'Black' or 'Black / M'" }, quantity: { type: "integer" } },
      required: ["product_id", "color", "quantity"],
    },
  },
  {
    name: "remove_from_cart",
    description: "Remove a product (optionally only one variant) from the cart.",
    parameters: { type: "object", properties: { product_id: { type: "string" }, color: { type: "string" } }, required: ["product_id"] },
  },
  {
    name: "view_cart",
    description: "Get the cart with prices, delivery fee and total. Always use this before quoting a total.",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "save_delivery_details",
    description: "Save the customer's delivery details. Write the name, address and city in English letters even if the customer writes in Sinhala or Tamil.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string" },
        phone: { type: "string", description: "Contact number, if different from this WhatsApp number" },
        address: { type: "string" },
        city: { type: "string" },
        district: { type: "string", description: "Sri Lankan district of that city (e.g. Kandy, Gampaha), if you know it" },
      },
      required: ["name", "address", "city"],
    },
  },
  {
    name: "place_order",
    description:
      "Create the order from the cart. Only call after you showed the customer the full summary (items, delivery fee, total, address, payment method) and they clearly said yes. The system then sends the PDF invoice and payment details by itself.",
    parameters: {
      type: "object",
      properties: {
        payment_method: { type: "string", enum: paymentMethods() },
        customer_confirmed: { type: "boolean", description: "true only if the customer explicitly confirmed the summary" },
      },
      required: ["payment_method", "customer_confirmed"],
    },
  },
  {
    name: "get_order_status",
    description: "Look up this customer's order(s). Without order_id, returns their recent orders.",
    parameters: { type: "object", properties: { order_id: { type: "string", description: "e.g. ORD-1001" } } },
  },
  {
    name: "record_payment_slip",
    description: "Use when the customer has just sent a photo of a bank deposit slip or transfer receipt. Attaches it to the order and alerts staff to check it. This does NOT confirm the payment.",
    parameters: { type: "object", properties: { order_id: { type: "string" } }, required: ["order_id"] },
  },
  {
    name: "cancel_order",
    description: "Cancel this customer's order if it has not been paid or shipped yet. Ask them to confirm first.",
    parameters: { type: "object", properties: { order_id: { type: "string" }, reason: { type: "string" } }, required: ["order_id"] },
  },
  {
    name: "call_staff",
    description:
      "Hand the chat to a human staff member. ONLY for: returns, refunds or exchanges (after you collected the order ID and the reason), a damaged or wrong item, a delivery problem you can't solve with get_order_status, wholesale or custom orders, or when the customer clearly asks to talk to a person. NEVER for rude words, frustration with you, short or unclear messages, or questions you can answer. The bot stops replying in this chat until staff finish.",
    parameters: { type: "object", properties: { reason: { type: "string" } }, required: ["reason"] },
  },
];

// ctx: { session, photo: {buffer,mime}|null }
async function runTool(name, args, ctx) {
  const s = ctx.session;
  const to = s.wa_id;
  switch (name) {
    case "search_products": {
      const q = String(args.query || "").toLowerCase().split(/\s+/).filter(Boolean);
      let list = activeProducts();
      if (args.category) list = list.filter((p) => p.category === args.category);
      if (args.max_price) list = list.filter((p) => p.price <= args.max_price);
      if (q.length) {
        const scored = list
          .map((p) => {
            const hay = [p.id, p.name, p.description, p.look, catName(p.category), variantsOf(p).join(" "), (p.tags || []).join(" "), (p.ad_keywords || []).join(" ")].join(" ").toLowerCase();
            return { p, score: q.filter((w) => hay.includes(w)).length };
          })
          .filter((x) => x.score > 0)
          .sort((a, b) => b.score - a.score);
        list = scored.map((x) => x.p);
      }
      return { results: await Promise.all(list.slice(0, 8).map(productView)) };
    }
    case "show_product": {
      const p = findProduct(args.product_id);
      if (!isActive(p)) return { error: "Unknown product_id" };
      s.focus = p.id;
      await sendProductCard(to, p);
      return { sent: true, note: "Product card with photo, price and buttons is already sent. Keep your text short and don't repeat the details." };
    }
    case "show_category": {
      if (!args.category) await sendCategoryMenu(to);
      else if (!(await sendCategoryList(to, args.category))) return { error: "Unknown category" };
      return { sent: true, note: "A tappable list is already sent. Keep your text very short." };
    }
    case "add_to_cart": {
      const p = findProduct(args.product_id);
      if (!isActive(p)) return { error: "Unknown product_id" };
      const color = findColor(p, args.color);
      if (!color) return { error: `Not available. Choose one of (${optionLabel(p)}): ${variantsOf(p).join(", ")}` };
      const qty = Math.max(1, Math.floor(args.quantity || 1));
      const inCart = s.cart.filter((i) => i.product_id === p.id && i.color === color).reduce((a, b) => a + b.qty, 0);
      const stock = await getStock(p, color);
      if (qty + inCart > stock) return { error: `Only ${stock} left in ${color}`, in_cart_already: inCart };
      const line = s.cart.find((i) => i.product_id === p.id && i.color === color);
      if (line) line.qty += qty;
      else s.cart.push({ product_id: p.id, color, qty });
      s.focus = p.id;
      return { added: `${qty} x ${p.name} (${color})`, cart: cartSummary(s), delivery_details_saved: !!s.customer.address };
    }
    case "remove_from_cart": {
      const id = String(args.product_id).toUpperCase();
      s.cart = s.cart.filter((i) => !(i.product_id === id && (!args.color || i.color.toLowerCase() === String(args.color).toLowerCase())));
      return { cart: cartSummary(s) };
    }
    case "view_cart":
      return { cart: cartSummary(s), delivery_details: s.customer, note: s.customer.city ? undefined : "Delivery fee depends on the city; ask for it." };
    case "save_delivery_details": {
      s.customer = { ...s.customer, ...Object.fromEntries(Object.entries(args).filter(([, v]) => v)) };
      return { saved: s.customer, cart: cartSummary(s) };
    }
    case "place_order": {
      if (!args.customer_confirmed) return { error: "Show the summary and get the customer's clear yes first." };
      if (!s.cart.length) return { error: "Cart is empty" };
      if (!s.customer.name || !s.customer.address || !s.customer.city) return { error: "Missing delivery details (name, address, city)" };
      const r = await createOrder({ wa_id: to, customer: s.customer, items: s.cart, payment_method: args.payment_method, source: s.referral ? { ad_id: s.referral.source_id, headline: s.referral.headline } : null, notify: true, cod_limit: true });
      if (r.error) return { error: r.error };
      const order = r.order, invoiceSent = r.invoice_sent, method = order.payment_method;
      s.cart = [];
      s.focus = null;
      s.last_order = order.id;
      return {
        order_id: order.id,
        total: order.total,
        status: STATUS_TEXT[order.status],
        invoice_sent: invoiceSent,
        payment_details_sent: method === "bank_transfer",
        note: order.status === "cod_pending"
          ? "A confirmation message with Confirm / Cancel buttons is already sent. Thank them briefly and ask them to tap Confirm order. Do not say the order is confirmed yet."
          : "Invoice and payment details are already sent. Just thank them briefly and give the order ID. Do not repeat bank details.",
      };
    }
    case "get_order_status": {
      const mine = (await listOrders()).filter((o) => o.wa_id === to);
      const pick = args.order_id ? mine.filter((o) => o.id === String(args.order_id).trim().toUpperCase()) : mine.slice(0, 3);
      if (!pick.length) return { error: args.order_id ? "No order with that ID on this WhatsApp number" : "No orders yet" };
      return {
        orders: pick.map((o) => ({
          order_id: o.id,
          placed: o.created_at.slice(0, 10),
          items: o.items.map((i) => `${i.qty} x ${i.name} (${i.color})`),
          total: o.total,
          status: STATUS_TEXT[o.status] || o.status,
          tracking: o.tracking,
          expected_delivery: ["paid", "cod_confirmed", "shipped"].includes(o.status) ? deliveryDays(o) : undefined,
        })),
      };
    }
    case "record_payment_slip": {
      const o = await getOrder(args.order_id || s.last_order);
      if (!o || o.wa_id !== to) return { error: "Order not found for this customer" };
      if (!ctx.photo) return { error: "No photo in this message. Ask them to send the slip photo." };
      if (!["awaiting_payment", "slip_received"].includes(o.status)) return { error: `Order status is ${STATUS_TEXT[o.status]}, no slip needed` };
      o.status = "slip_received";
      o.has_slip = true;
      await store.set("slip:" + o.id, { mime: ctx.photo.mime, data: ctx.photo.buffer.toString("base64"), at: new Date().toISOString() });
      o.history.push({ status: "slip_received", at: new Date().toISOString() });
      await saveOrder(o);
      for (const n of owners()) {
        let ok = false;
        if (await templates.windowOpen(n)) {
          try {
            ok = await wa.sendImageBuffer(n, ctx.photo.buffer, ctx.photo.mime, `💰 Slip for ${o.id} – ${money(o.total)} – +${to}\nReply "paid ${o.id}" to confirm.`);
          } catch {}
        }
        if (!ok) {
          const text = `💰 Payment slip received for ${o.id} (${money(o.total)}) from +${to}. See it on the admin page. Reply "paid ${o.id}" to confirm.`;
          await templates.notify(n, text, { name: "staff_alert", params: [text] });
        }
      }
      return { ok: true, note: "Tell them we received the slip and staff will confirm shortly. Do NOT say payment is confirmed." };
    }
    case "cancel_order": {
      const o = await getOrder(args.order_id);
      if (!o || o.wa_id !== to) return { error: "Order not found for this customer" };
      if (!["awaiting_payment", "cod_pending", "cod_confirmed"].includes(o.status)) return { error: `Can't cancel automatically (status: ${STATUS_TEXT[o.status]}). Use call_staff.` };
      await setOrderStatus(o.id, "cancelled", args.reason || "Cancelled by customer");
      await notifyOwners(`❌ ${o.id} cancelled by customer (+${to}). ${args.reason || ""}`);
      return { ok: true, note: "Cancellation message already sent." };
    }
    case "call_staff": {
      if (!require("./plans").has("handoff"))
        return { error: `This shop has no live staff chat. Help them yourself as well as you can, and for anything you can't solve give the shop's phone number (${shop.phone || "on the shop page"}).` };
      Object.assign(s, { paused: true, paused_at: new Date().toISOString(), staff_active_at: null, waiting_note_at: null, handoff_reason: args.reason });
      await notifyOwners(
        `🙋 Customer +${to} needs a person: ${args.reason}\n` +
          `Reply to them with: reply ${to} <your message>\n` +
          `Or use the admin page. The bot stays quiet in this chat until you send "resume ${to}"` +
          (HANDOFF_MS > 0 ? ` or nobody replies for ${HANDOFF_TIMEOUT_MIN} min.` : ".")
      );
      return { ok: true, note: "Tell them a team member will reply soon." };
    }
  }
  return { error: "Unknown tool" };
}

// What the bot can say when a customer asks if the shop is real / safe to buy from
function trustLine() {
  const tr = shop.trust || {};
  const bits = [
    tr.legal_name && `registered as ${tr.legal_name}`,
    tr.br_number && `BR no. ${tr.br_number}`,
    tr.since && `selling since ${tr.since}`,
    tr.couriers && `couriers: ${tr.couriers}`,
    tr.about,
  ].filter(Boolean);
  const page = tr.show_page !== false && publicUrl() ? `${publicUrl()}/s/${tenant.current().slug}` : "";
  if (!bits.length && !page) return "";
  return `\n- Trust: ${bits.join("; ")}${page ? `${bits.length ? ". " : ""}Shop page with details and policies: ${page}` : ""}. If a customer asks whether the shop is genuine or safe, share these facts${page ? " and the shop page link" : ""}. Cash on delivery (if offered) also lets them pay only when the parcel arrives.`;
}

// ---------- System prompt ----------
async function systemPrompt(s) {
  const lines = [];
  for (const p of activeProducts()) {
    const v = await productView(p);
    const cols = Object.entries(v.variants_in_stock)
      .map(([c, n]) => (n > 0 ? c : `${c} (out of stock)`) + (v.variant_prices?.[c] ? ` ${money(v.variant_prices[c])}` : ""))
      .join(", ");
    lines.push(`- ${p.id} | ${p.name} | ${catName(p.category)} | ${money(p.price)} | ${optionLabel(p)}: ${cols}${p.look ? ` | looks like: ${p.look}` : ""}`);
  }
  const d = shop.delivery;
  const recentOrders = (await listOrders()).filter((o) => o.wa_id === s.wa_id).slice(0, 3).map(orderLine);
  const bot = shop.bot || DEFAULT_BOT;
  const custom = [
    bot.persona && `PERSONALITY AND TONE (from the owner)\n${bot.persona}`,
    bot.rules && `SHOP RULES (from the owner – always follow these, they override the defaults above)\n${bot.rules}`,
    bot.info && `EXTRA SHOP INFORMATION AND FAQ (from the owner – use it to answer questions)\n${bot.info}`,
  ].filter(Boolean).join("\n\n");
  const pay = paymentMethods().map((m) => (m === "cod" ? `cash on delivery${shop.cod_max ? ` for orders up to ${money(shop.cod_max)}` : ""}` : "bank transfer")).join(", or ");
  return `You are the WhatsApp sales assistant of ${shop.name}, a Sri Lankan ${bot.business_type || "shop"}. ${shop.tagline || ""}.
Your job: help customers find the right product, answer questions, take orders and give order updates. Only talk about this shop; politely decline unrelated requests.

STYLE
- Reply in the customer's language: Sinhala, Singlish (Sinhala in English letters), Tamil or English.
- WhatsApp style: short, warm, 1-4 short lines, a few emojis are fine. Use *bold* for prices and order IDs. No markdown tables or headings.
- The customer may send several messages in a row; answer them all in ONE reply.
- "[voice note] ..." is the transcript of a voice message. Reply in the language they spoke (Sinhala in Sinhala script, Tamil in Tamil script). If a name, address or number in it looks unclear, confirm it with them.

FACTS (never invent anything else)
- Prices, options (colour, size…) and stock are ONLY from the catalog below or tools. Never make up a product, price, discount or delivery date.
- Delivery: Colombo area ${money(d.colombo_fee)} (${d.days_colombo}), outstation ${money(d.outstation_fee)} (${d.days_outstation})${d.mode === "district" && d.districts && Object.keys(d.districts).length ? `; these districts have their own fee: ${Object.entries(d.districts).map(([k, v]) => `${k} ${money(v)}`).join(", ")}` : ""}${Number(d.weight?.per_kg) > 0 ? `; plus ${money(d.weight.per_kg)} per kg above ${Number(d.weight.included_kg) || 0} kg` : ""}${d.free_over > 0 ? `, FREE over ${money(d.free_over)}` : ""}. The exact fee is in view_cart once the city is saved.
- Payment: ${pay}.
- Returns: ${shop.policies.returns} Warranty: ${shop.policies.warranty}
- Shop: ${shop.address}. Hours: ${shop.hours}. Phone: ${shop.phone}.${trustLine()}

CATALOG (id | name | category | price | options and variants in stock | looks like)
${lines.join("\n")}

HOW TO SELL
1. If the customer came from an ad, the product card was already sent: answer their question about that product and invite them to order.
2. When someone is interested in a product, call show_product so they see the photo and buttons. For browsing, call show_category.
3. PHOTO from customer: if it's a product like ours, compare it with the "looks like" descriptions. If one clearly matches, say yes we have it and call show_product. If not sure, say what's closest and show it. If we don't sell anything like it, say so kindly and suggest the nearest category. If the photo looks like a bank slip or receipt and they have an order waiting for payment, call record_payment_slip.
4. ORDER: get product + variant (colour, size… as listed) + quantity -> add_to_cart. Ask "anything else?" once. Then collect name, address, city (and phone if different) -> save_delivery_details. Ask payment method. Call view_cart and show one clear summary with the total, ask them to confirm. Only after a clear yes call place_order.
5. After place_order the invoice PDF and bank details are sent automatically. Don't repeat them.
6. Never say a payment is confirmed. Staff confirm payments.
7. Products not in the catalog are not sold here. Hidden or removed products don't exist for the customer.
8. call_staff only for returns/refunds/exchanges (first get the order ID and reason), damaged or wrong items, delivery problems, wholesale/custom orders, or when they clearly ask for a person. If the customer is just annoyed, rude or confused, stay calm, apologise once and help; do not hand off for that.

${custom ? custom + "\n\n" : ""}CURRENT CUSTOMER
- WhatsApp: +${s.wa_id}${s.profile_name ? ` (${s.profile_name})` : ""}
- Came from ad: ${s.referral ? `${s.referral.headline || s.referral.source_id || "yes"}` : "no"}
- Product they are looking at: ${s.focus || "none"}
- Cart: ${s.cart.length ? s.cart.map((i) => `${i.qty} x ${i.product_id} ${i.color}`).join(", ") : "empty"}
- Delivery details: ${s.customer.address ? JSON.stringify(s.customer) : "not given yet"}
- Their orders: ${recentOrders.length ? recentOrders.join(" ; ") : "none"}
- Now (Sri Lanka): ${new Date().toLocaleString("en-GB", { timeZone: "Asia/Colombo" })}`;
}

module.exports = { sendCodConfirm, handleCodTap, cartSummary, combos, variantPrice, optionsOf, catFamily,
  loadConfig, reindex, publicUrl, saveShop, saveCatalog, createOrder, normalizePhone, saveOrder, deliveryFee, deliveryDays, catName, isActive, activeProducts, paymentMethods, imageUrl, DEFAULT_BOT,
  notifyOwners, shop, catalog, get owners() { return owners(); }, findProduct, findColor, getStock, setStock, productView,
  getSession, saveSession, resetSession, remember, handoffActive, pauseChat, resumeChat, staffReply, ownerAppReply, importHistory, syncContacts, waitingChats, getOrder, listOrders, setOrderStatus, orderLine, STATUS_TEXT,
  sendProductCard, sendCategoryMenu, sendCategoryList, productFromReferral, tools, runTool, systemPrompt,
};
