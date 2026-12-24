// Admin dashboard: /admin
// Login screen, then Orders, Products, Customers and Settings, each with its own tabs.
// Everything the bot knows (catalog, stock, prices, delivery, payments, policies and the
// owner's own chatbot rules) is edited here and saved in the database.

const express = require("express");
const crypto = require("crypto");
const multer = require("multer");
const shop = require("./shop");
const store = require("./store");
const templates = require("./templates");
const { buildInvoice, money } = require("./invoice");
const wa = require("./whatsapp");
const tenant = require("./tenant");
const lk = require("./lk");
const plans = require("./plans");
const platform = require("./platform");
const secrets = require("./secrets");
const meta = require("./meta");
const V = require("./validate");

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 3 * 1024 * 1024, files: 1 } });

const S = () => shop.shop;
const C = () => shop.catalog;
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const arr = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);
const when = (iso) => (iso ? new Date(iso).toLocaleString("en-GB", { timeZone: "Asia/Colombo", day: "numeric", month: "short", hour: "numeric", minute: "2-digit", hour12: true }) : "");
const ago = (iso) => {
  const m = Math.round((Date.now() - Date.parse(iso || 0)) / 60000);
  if (!iso || isNaN(m)) return "";
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  if (m < 48 * 60) return `${Math.round(m / 60)} h ago`;
  return `${Math.round(m / 1440)} days ago`;
};
const q = (o) => new URLSearchParams(o).toString();
const back = (res, path, msg, isErr) => {
  const [p, hash] = path.split("#");
  res.redirect(`/admin${p}${p.includes("?") ? "&" : "?"}${q({ [isErr ? "err" : "ok"]: msg })}${hash ? "#" + hash : ""}`);
};
const lowAt = () => Number(S().low_stock ?? 3);
const stockTotal = (p) => Object.values(p.colors).reduce((a, b) => a + (Number(b) || 0), 0);
const PM = { bank_transfer: "Bank transfer", cod: "Cash on delivery" };

// ---------- Users, roles and login (signed cookie) ----------
// People log in with their email. A person can belong to several shops, with one role in each
// (stored in the memberships table). The cookie says who they are and which shop they're in.
const ROLES = {
  owner: { label: "Owner", desc: "Everything, including team and WhatsApp settings" },
  manager: { label: "Manager", desc: "Orders, products, customers, exports and shop settings. No team or WhatsApp settings" },
  staff: { label: "Staff", desc: "Orders, chats with customers and stock counts. No settings, product editing or exports" },
};
// What each role may open. First match wins; anything not listed is owner-only.
const RULES = [
  [/^\/(home|account)(\/|$)/, ["owner", "manager", "staff"]],
  [/^\/orders\.csv/, ["owner", "manager"]],
  [/^\/orders(\/|$)/, ["owner", "manager", "staff"]],
  [/^\/customers\.csv/, ["owner", "manager"]],
  [/^\/customers\/[^/]+\/reset/, ["owner", "manager"]],
  [/^\/customers(\/|$)/, ["owner", "manager", "staff"]],
  [/^\/products\.csv/, ["owner", "manager"]],
  [/^\/products\/[^/]+\/stock$/, ["owner", "manager", "staff"]],
  [/^\/products\/?$/, ["owner", "manager", "staff"]],
  [/^\/products(\/|$)/, ["owner", "manager"]],
  [/^\/settings\/(templates|register-number|connect-whatsapp)/, ["owner"]],
  [/^\/settings(\/|$)/, ["owner", "manager"], (req) => (["whatsapp", "team", "plan"].includes(req.query.tab) || ["team"].includes(req.body?.section) ? ["owner"] : null)],
  [/^\/team(\/|$)/, ["owner"]],
];
function allowed(req, role) {
  const path = req.path;
  for (const [re, roles, special] of RULES) {
    if (!re.test(path)) continue;
    return (special && special(req)) ? special(req).includes(role) : roles.includes(role);
  }
  return role === "owner";
}
const can = (user, path, method = "GET", query = {}) => allowed({ path, method, query, body: {} }, user?.role);

const roleLabel = (r) => (r === "super" ? "Syeta admin" : ROLES[r]?.label || r);
const PLATFORM = "_"; // cookie shop id for the super admin area

const secret = crypto.createHash("sha256").update("syeta-sell-session:" + (process.env.SESSION_SECRET || process.env.MASTER_KEY || "")).digest();
const sign = (v) => crypto.createHmac("sha256", secret).update(v).digest("hex");
const DAYS = 7;
function cookies(req) {
  return Object.fromEntries((req.get("cookie") || "").split(";").map((c) => c.trim().split("=")).filter((x) => x[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join("="))]));
}
// cookie: userId~shopId~expiry~version~signature. Changing a password, blocking a person or
// changing their role bumps "version", which logs them out everywhere.
async function currentUser(req) {
  if (req._user !== undefined) return req._user;
  req._user = null;
  const parts = (cookies(req).ss || "").split("~");
  if (parts.length !== 5) return null;
  const [uid, shopId, exp, ver, sig] = parts;
  if (Number(exp) < Date.now()) return null;
  const good = sign(`${uid}~${shopId}~${exp}~${ver}`);
  if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return null;
  const u = await platform.getUser(uid);
  if (!u || u.disabled || String(u.ver) !== ver) return null;
  // Super admin area: not inside any shop
  if (shopId === PLATFORM) {
    if (!u.is_super) return null;
    return (req._user = { id: u.id, username: u.email, email: u.email, name: u.name || u.email.split("@")[0], role: "super", isSuper: true, shopId: null, platform: true, t: null });
  }
  let role = await platform.membership(u.id, shopId);
  if (!role && u.is_super) role = "owner"; // Syeta support opening a shop
  if (!role) return null;
  const t = await platform.loadTenant(shopId);
  if (!t) return null;
  return (req._user = { id: u.id, username: u.email, email: u.email, name: u.name || u.email.split("@")[0], role, isSuper: u.is_super, shopId, viaSupport: u.is_super && !(await platform.membership(u.id, shopId)), t });
}
function setLogin(req, res, user, shopId, ver) {
  const exp = String(Date.now() + DAYS * 86400000);
  const v = `${user.id}~${shopId}~${exp}~${ver ?? user.ver}`;
  res.set("Set-Cookie", `ss=${encodeURIComponent(v + "~" + sign(v))}; Path=/admin; HttpOnly; SameSite=Lax; Max-Age=${DAYS * 86400}${req.secure ? "; Secure" : ""}`);
}
const failures = new Map(); // ip -> {n, until}

const BRAND = "Syeta Sell";
// Line icons (24px grid, drawn with currentColor)
const ICON_PATHS = {
  home: '<path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V21h14V9.5"/><path d="M10 21v-6h4v6"/>',
  orders: '<path d="M6 3h12v18l-3-2-3 2-3-2-3 2z"/><path d="M9 8h6M9 12h6"/>',
  products: '<path d="M3 7.5 12 3l9 4.5v9L12 21l-9-4.5z"/><path d="M3 7.5 12 12l9-4.5M12 12v9"/>',
  customers: '<path d="M4 5h16v11H9l-5 4z"/><path d="M8 9.5h8M8 12.5h5"/>',
  settings: '<path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/>',
  shield: '<path d="M12 3 4 6v6c0 4.5 3.4 8.2 8 9 4.6-.8 8-4.5 8-9V6z"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c1.5-4 4.5-6 8-6s6.5 2 8 6"/>',
  out: '<path d="M15 4h4v16h-4"/><path d="M10 8l-4 4 4 4M6 12h10"/>',
};
const icon = (n) => `<svg class="i" viewBox="0 0 24 24" aria-hidden="true">${ICON_PATHS[n] || ""}</svg>`;
const HEAD = `<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="theme-color" content="#12302b">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Manrope:wght@400;500;600;700;800&display=swap">`;
// Every form: a spinner on the button that was pressed, and no second submit while the page loads
const UI_JS = `<script>
(function(){
  var sending = new WeakSet();
  document.addEventListener("submit", function (e) {
    var f = e.target;
    if (e.defaultPrevented || f.method.toLowerCase() === "get" && !f.hasAttribute("data-busy")) return;
    if (sending.has(f)) { e.preventDefault(); return; }
    sending.add(f);
    var b = e.submitter || f.querySelector("button:not([type=button]),input[type=submit]");
    if (b) {
      b.classList.add("busy"); b.setAttribute("aria-busy", "true");
      setTimeout(function () { b.disabled = true; }, 0);
    }
    f.querySelectorAll("button,input[type=submit]").forEach(function (x) { if (x !== b) setTimeout(function () { x.disabled = true; }, 0); });
  });
  // Coming back with the browser's Back button: make the buttons usable again
  window.addEventListener("pageshow", function (e) { if (!e.persisted) return; document.querySelectorAll(".busy,[disabled]").forEach(function (x) { x.classList.remove("busy"); x.disabled = false; x.removeAttribute("aria-busy"); }); sending = new WeakSet(); });
  // Clear a field's error message as soon as it's edited
  document.addEventListener("input", function (e) { if (e.target.setCustomValidity) e.target.setCustomValidity(""); });
  document.addEventListener("invalid", function (e) {
    var x = e.target; if (x.validity.patternMismatch && x.title) x.setCustomValidity(x.title);
  }, true);
})();
</script>`;
const authPage = (title, body) => `<!doctype html><html lang="en"><head>${HEAD}<title>${esc(title)} · ${BRAND}</title><style>${CSS}</style></head>
<body class="login"><div class="login-side"><div class="brand big"><span class="mark">S</span>${BRAND}</div><p>Your AI sales assistant on WhatsApp. It answers customers, shows products and takes orders, in Sinhala, Tamil and English.</p></div><div class="login-main">${body}</div>${UI_JS}</body></html>`;
const loginPage = (err, next, email) => authPage("Log in", `<form class="card login-card" method="post" action="/admin/login">
  <h1>Log in</h1><p class="muted">Welcome back. Log in to your shop.</p>
  ${err ? `<div class="flash err">${esc(err)}</div>` : ""}
  <input type="hidden" name="next" value="${esc(next || "/admin/home")}">
  <label>Email<input name="email" type="email" autocomplete="username" autocapitalize="none" value="${esc(email || "")}" required></label>
  <label>Password<input name="password" type="password" autocomplete="current-password" required></label>
  <button class="btn primary wide">Log in</button>
  <p class="muted sm">New here? <a href="/admin/signup">Create your shop</a>, free for 14 days.</p>
</form>`);
const signupPage = (err, v = {}) => authPage("Create your shop", `<form class="card login-card" method="post" action="/admin/signup">
  <h1>Create your shop</h1><p class="muted">Free for 14 days. No card needed.</p>
  ${err ? `<div class="flash err">${esc(err)}</div>` : ""}
  <label>Your name<input name="name" autocomplete="name" value="${esc(v.name || "")}" required maxlength="80"></label>
  <label>Shop name<input name="shop_name" value="${esc(v.shop_name || "")}" required minlength="2" maxlength="60" placeholder="e.g. Lanka Bag House"></label>
  <label>What do you sell?<select name="shop_type">${Object.entries(require("./shoptypes").TYPES).map(([k, x]) => `<option value="${k}"${v.shop_type === k ? " selected" : ""}>${esc(x.label)}</option>`).join("")}</select></label>
  <label>Your WhatsApp number <span class="muted">(with country code; order alerts come here)</span><input name="whatsapp" ${V.PHONE_ATTRS} value="${esc(v.whatsapp || "")}" required></label>
  <label>Email<input name="email" type="email" autocomplete="username" autocapitalize="none" value="${esc(v.email || "")}" required></label>
  <label>Password <span class="muted">(at least 8 characters)</span><input name="password" type="password" autocomplete="new-password" minlength="8" required></label>
  <button class="btn primary wide">Create my shop</button>
  <p class="muted sm">By signing up you agree to the <a href="https://syetalabs.org/terms" target="_blank">Terms</a> and <a href="https://syetalabs.org/privacy" target="_blank">Privacy Policy</a>. Already have an account? <a href="/admin/login">Log in</a></p>
</form>`);

function tooMany(req) {
  const f = failures.get(req.ip);
  return f && f.until > Date.now();
}
function failed(req) {
  const f = failures.get(req.ip);
  const n = (f?.n || 0) + 1;
  failures.set(req.ip, { n, until: n >= 10 ? Date.now() + 10 * 60000 : 0 });
}

router.get("/login", async (req, res) => ((await currentUser(req)) ? res.redirect("/admin/home") : res.send(loginPage(req.query.err, req.query.next))));
router.post("/login", async (req, res) => {
  if (tooMany(req)) return res.status(429).send(loginPage("Too many wrong tries. Wait 10 minutes and try again."));
  const r = await platform.authenticate(req.body.email, req.body.password);
  if (r.error) { failed(req); return res.status(401).send(loginPage(r.error, req.body.next, req.body.email)); }
  failures.delete(req.ip);
  if (r.user.is_super) {
    setLogin(req, res, r.user, PLATFORM);
    await platform.audit(r.user.id, null, "login", { ip: req.ip });
    return res.redirect("/admin/super");
  }
  const shops = await platform.shopsOfUser(r.user.id);
  if (!shops.length) return res.status(403).send(loginPage("Your account isn't part of any shop yet.", req.body.next, req.body.email));
  const shopId = shops[0].id;
  setLogin(req, res, r.user, shopId);
  await platform.audit(r.user.id, shopId, "login", { ip: req.ip });
  const next = String(req.body.next || "");
  res.redirect(next.startsWith("/admin/") && !next.startsWith("//") ? next : "/admin/home");
});
router.get("/signup", (req, res) => res.send(signupPage()));
router.post("/signup", async (req, res) => {
  if (tooMany(req)) return res.status(429).send(signupPage("Too many tries. Wait 10 minutes and try again.", req.body));
  const b = req.body;
  const chk = V.all({
    name: V.text(b.name, { label: "Your name", required: true, max: 80 }),
    shop_name: V.text(b.shop_name, { label: "Shop name", required: true, min: 2, max: 60 }),
    whatsapp: V.phone(b.whatsapp, { label: "Your WhatsApp number", required: true }),
    email: V.email(b.email),
  });
  if (chk.error) return res.status(400).send(signupPage(chk.error, b));
  if (String(b.password || "").length < 8) return res.status(400).send(signupPage("The password must be at least 8 characters.", b));
  try {
    const { user, shop: t } = await platform.signUp({ email: chk.values.email, password: b.password, name: chk.values.name, shopName: chk.values.shop_name, whatsapp: chk.values.whatsapp });
    const type = require("./shoptypes").TYPES[b.shop_type] || require("./shoptypes").TYPES.other;
    await tenant.run(t, async () => {
      t.catalog.categories = JSON.parse(JSON.stringify(type.categories));
      t.shop.product_options = type.options;
      t.shop.shop_type = b.shop_type in require("./shoptypes").TYPES ? b.shop_type : "other";
      t.shop.bot = { ...t.shop.bot, business_type: type.business_type };
      await shop.saveCatalog();
      await shop.saveShop();
    });
    const fresh = await platform.getUser(user.id);
    setLogin(req, res, fresh, t.id);
    res.redirect("/admin/setup?" + q({ ok: `Welcome to ${BRAND}! Your 14-day free trial has started. Follow these steps to go live.` }));
  } catch (e) {
    failed(req);
    res.status(400).send(signupPage(e.message, b));
  }
});
router.post("/logout", (_req, res) => {
  res.set("Set-Cookie", "ss=; Path=/admin; HttpOnly; SameSite=Lax; Max-Age=0");
  res.redirect("/admin/login");
});

router.use(async (req, res, next) => {
  const u = await currentUser(req);
  if (u) {
    // forms only from this site
    const origin = req.get("origin");
    if (req.method === "POST" && origin && origin !== "null") {
      try { if (new URL(origin).host !== req.get("host")) return res.status(403).send("Forbidden"); } catch { return res.status(403).send("Forbidden"); }
    }
    req.user = u;
    if (u.platform) {
      // The super admin area has no shop tabs: only All shops, My account and opening a shop
      if (/^\/(super(\/|$)|account(\/|$)|switch$)/.test(req.path)) return next();
      return req.method === "GET" ? res.redirect("/admin/super") : res.status(403).send("Open a shop first");
    }
    // Everything after this runs for the logged-in shop only.
    return tenant.run(u.t, async () => {
      // Excel exports are part of the full dashboard (Growth and Pro)
      if (/\.csv$/.test(req.path) && !plans.has("full_dashboard")) return back(res, req.path.replace(/\.csv$/, ""), "Excel exports are on the Growth and Pro plans.", true);
      if (!allowed(req, u.role)) {
        if (req.method === "GET") return res.status(403).send(await page(req, "No access", "", `<div class="card empty"><h2>You don't have access to this page</h2><p class="muted">Your role is <b>${esc(roleLabel(u.role))}</b>. Ask the shop owner if you need it.</p><a class="btn" href="/admin/home">Go to Home</a></div>`));
        return res.status(403).send("Your role can't do this");
      }
      next();
    });
  }
  if (req.method === "GET") return res.redirect("/admin/login?" + q({ next: req.originalUrl }));
  res.status(401).send("Login required");
});

// =====================================================================
// SUPER ADMIN (Syeta Labs): every shop, plans, status, trials, usage
// =====================================================================
router.use("/super", (req, res, next) => (req.user?.isSuper ? next() : res.status(403).send("Syeta Labs admins only")));
async function shopStats(id) {
  const t = await platform.loadTenant(id);
  if (!t) return {};
  return tenant.run(t, async () => {
    const orders = await shop.listOrders();
    const m = plans.month();
    const sales = orders.filter((o) => o.status !== "cancelled" && String(o.created_at).slice(0, 7) === m).reduce((a, o) => a + (o.total || 0), 0);
    return { t, orders: orders.length, sales, ai: await plans.aiUsed(), products: (t.catalog?.products || []).length };
  });
}
router.get("/super", async (req, res) => {
  const all = await platform.listShops();
  const f = String(req.query.tab || "all");
  const list = f === "all" ? all : all.filter((r) => r.status === f);
  const rows = [];
  for (const r of list) {
    const st = await shopStats(r.id);
    const live = r.phone_number_id && r.has_token && r.has_gemini;
    const trial = r.status === "trial" && r.trial_ends_at ? Math.ceil((new Date(r.trial_ends_at) - Date.now()) / 864e5) : null;
    rows.push(`<tr><td><a href="/admin/super/shops/${esc(r.id)}"><b>${esc(r.name)}</b></a><div class="muted sm">${esc(r.slug)} · since ${esc(plainDate(r.created_at))}</div></td>
      <td>${esc(plans.PLANS[r.plan]?.name || r.plan)}</td>
      <td><span class="pill ${r.status === "paused" ? "st-cancelled" : r.status === "active" ? "st-paid" : "st-awaiting_payment"}">${esc(r.status)}</span>${trial != null ? `<div class="muted sm">${trial > 0 ? trial + " days left" : "trial ended"}</div>` : ""}</td>
      <td>${live ? "✓ connected" : `<span class="muted">not connected</span>`}</td>
      <td class="num">${st.orders ?? 0}</td><td class="num">${esc(money(st.sales || 0))}</td>
      <td class="num">${(st.ai || 0).toLocaleString()} / ${plans.limit("ai_replies", st.t || { plan: r.plan, settings: r.settings }).toLocaleString()}</td></tr>`);
  }
  const counts = Object.fromEntries(["trial", "active", "paused"].map((x) => [x, all.filter((r) => r.status === x).length]));
  res.send(await page(req, "All shops", "super", `
  <div class="head"><h1>All shops</h1></div>
  <div class="stats"><div class="stat"><span>Shops</span><b>${all.length}</b></div><div class="stat"><span>Paying</span><b>${counts.active}</b></div><div class="stat"><span>On trial</span><b>${counts.trial}</b></div><div class="stat"><span>Paused</span><b>${counts.paused}</b></div></div>
  ${tabs("/admin/super", f, [["all", "All", all.length], ["trial", "Trial", counts.trial], ["active", "Active", counts.active], ["paused", "Paused", counts.paused]])}
  <div class="card table-wrap"><table><tr><th>Shop</th><th>Plan</th><th>Status</th><th>WhatsApp + Gemini</th><th class="num">Orders</th><th class="num">Sales this month</th><th class="num">AI replies this month</th></tr>
  ${rows.join("") || `<tr><td colspan="7" class="empty">No shops.</td></tr>`}</table></div>
  <div class="card" style="margin-top:16px"><h2>One-click WhatsApp connect (Syeta Assist app)</h2>
    <p>${meta.enabled() ? `<b class="green">On</b>: shops see "Connect with Facebook" in Settings → WhatsApp.` : `<b class="amber">Off</b>: set ${["META_APP_ID", "META_APP_SECRET", "META_CONFIG_ID"].filter((k) => !process.env[k] && !(k === "META_APP_SECRET" && process.env.APP_SECRET)).map((k) => `<code>${k}</code>`).join(", ")} on the server.`}</p>
    <p class="sm">Webhook for the Meta app (WhatsApp → Configuration): Callback URL <code>${esc(shop.publicUrl() || "https://YOUR-SERVER")}/webhook</code> · Verify token <code>${esc(meta.verifyToken())}</code><br>
    Subscribe the fields <code>messages</code>, <code>account_update</code>, <code>history</code>, <code>smb_app_state_sync</code> and <code>smb_message_echoes</code>.</p></div>`));
});
router.get("/super/shops/:id", async (req, res) => {
  const r = await platform.getShopRow(req.params.id);
  if (!r) return back(res, "/super", "Shop not found", true);
  const st = await shopStats(r.id);
  const members = await platform.membersOfShop(r.id);
  const log = await platform.auditFor(r.id);
  const fo = r.settings?.features || {}, lo = r.settings?.limits || {};
  const featRows = Object.entries(plans.FEATURES).map(([k, l]) => `<label>${esc(l)}<select name="f:${k}">${[["", `Plan default (${plans.PLANS[r.plan]?.features.includes(k) ? "on" : "off"})`], ["on", "Always on"], ["off", "Always off"]].map(([v, t]) => `<option value="${v}"${(fo[k] === true ? "on" : fo[k] === false ? "off" : "") === v ? " selected" : ""}>${t}</option>`).join("")}</select></label>`).join("");
  const limRows = ["products", "team", "ai_replies"].map((k) => `<label>${esc({ products: "Products", team: "Team logins", ai_replies: "AI replies a month" }[k])} <span class="muted sm">(plan: ${plans.PLANS[r.plan]?.limits[k]})</span><input name="l:${k}" type="number" min="0" value="${esc(lo[k] ?? "")}" placeholder="Plan default"></label>`).join("");
  res.send(await page(req, r.name, "super", `
  <div class="head"><h1>${esc(r.name)}</h1><div><form method="post" action="/admin/switch" class="inline"><input type="hidden" name="shop" value="${esc(r.id)}"><button class="btn primary">Open this shop's dashboard</button></form> <a class="btn" href="/admin/super">← All shops</a></div></div>
  <div class="stats"><div class="stat"><span>Orders</span><b>${st.orders ?? 0}</b></div><div class="stat"><span>Sales this month</span><b>${esc(money(st.sales || 0))}</b></div><div class="stat"><span>AI replies this month</span><b>${(st.ai || 0).toLocaleString()}</b></div><div class="stat"><span>Products</span><b>${st.products ?? 0}</b></div></div>
  <form method="post" action="/admin/super/shops/${esc(r.id)}" class="grid2">
    <div class="card"><h2>Plan and status</h2>
      <label>Plan<select name="plan">${Object.entries(plans.PLANS).map(([k, p]) => `<option value="${k}"${k === r.plan ? " selected" : ""}>${esc(p.name)} (${esc(money(p.price))}/month)</option>`).join("")}</select></label>
      <label>Status<select name="status">${platform.STATUSES.map((x) => `<option value="${x}"${x === r.status ? " selected" : ""}>${x}</option>`).join("")}</select></label>
      <label>Trial ends<input type="date" name="trial_ends_at" value="${r.trial_ends_at ? new Date(r.trial_ends_at).toISOString().slice(0, 10) : ""}"></label>
      <label>Notes (only Syeta Labs sees this)<textarea name="note" rows="3">${esc(r.settings?.admin_note || "")}</textarea></label>
      <p class="muted sm">Paused shops and ended trials: the bot stops replying and the shop sees a banner.</p>
    </div>
    <div class="card"><h2>Feature and limit overrides</h2>${featRows}${limRows}</div>
    <button class="btn primary wide">Save</button>
  </form>
  <div class="card table-wrap"><h2>Team</h2><table>${members.map((m) => `<tr><td>${esc(m.name || "")}</td><td>${esc(m.email)}</td><td>${esc(roleLabel(m.role))}</td></tr>`).join("")}</table></div>
  <div class="card"><h2>Delete this shop</h2><p class="muted sm">Removes the shop and all its orders, customers, chats, products and settings. Logins that belong only to this shop are removed too. This can't be undone.</p>
    <form method="post" action="/admin/super/shops/${esc(r.id)}/delete" class="inline"><input name="confirm" placeholder="Type ${esc(r.name)} to confirm" class="grow" autocomplete="off" required><button class="btn danger">Delete shop</button></form></div>
  <div class="card table-wrap"><h2>Recent activity</h2><table>${log.map((a) => `<tr><td class="sm">${esc(new Date(a.at).toLocaleString("en-GB", { timeZone: "Asia/Colombo" }))}</td><td>${esc(a.email || "")}</td><td>${esc(a.action)}</td></tr>`).join("") || `<tr><td class="empty">Nothing yet.</td></tr>`}</table></div>`));
});
router.post("/super/shops/:id", async (req, res) => {
  const b = req.body;
  const features = {}, limits = {};
  for (const k of Object.keys(plans.FEATURES)) if (b["f:" + k] === "on") features[k] = true; else if (b["f:" + k] === "off") features[k] = false;
  for (const k of ["products", "team", "ai_replies"]) { const v = String(b["l:" + k] ?? "").trim(); if (v !== "" && Number(v) >= 0) limits[k] = Math.floor(Number(v)); }
  try {
    await platform.adminUpdateShop(req.params.id, { plan: b.plan, status: b.status, trial_ends_at: b.trial_ends_at || null, features, limits, note: b.note ?? "" });
  } catch (e) { return back(res, `/super/shops/${req.params.id}`, e.message, true); }
  await platform.audit(req.user.id, req.params.id, "super.update", { plan: b.plan, status: b.status, trial_ends_at: b.trial_ends_at || null });
  if (req.params.id === req.user.shopId) await platform.loadTenant(req.params.id, { fresh: true });
  back(res, `/super/shops/${req.params.id}`, "Saved.");
});

router.post("/super/shops/:id/delete", async (req, res) => {
  const r = await platform.getShopRow(req.params.id);
  if (!r) return back(res, "/super", "Shop not found", true);
  if (String(req.body.confirm || "").trim() !== r.name) return back(res, `/super/shops/${r.id}`, `Type the shop name exactly (${r.name}) to delete it.`, true);
  await platform.deleteShop(r.id);
  await platform.audit(req.user.id, r.id, "super.delete", { name: r.name });
  back(res, "/super", `Deleted ${r.name}.`);
});

// =====================================================================
// SETUP GUIDE for a new shop
// =====================================================================
// Delivery and payment counts as done once the payment methods that are turned on are complete
// (new shops start with bank transfer on and empty bank details, so it starts unticked)
function payReady(s) {
  const pm = s.payment_methods || [];
  if (!pm.length) return false;
  if (pm.includes("bank_transfer") && !(s.bank?.bank && s.bank?.account_name && s.bank?.account_number && !/SAMPLE/i.test(s.bank.account_number))) return false;
  return true;
}
async function setupSteps() {
  const t = tenant.current(), s = S(), k = t.keys;
  const test = await store.get("setup:test");
  return [
    { id: "shop", title: "Shop details", done: !!(s.phone && s.address), href: "/admin/settings?tab=shop", text: "Your phone number, address and opening hours. The bot tells customers these." },
    { id: "pay", title: "Delivery and payment", done: payReady(s), href: "/admin/settings?tab=delivery", text: "Delivery fees, bank account for transfers, cash on delivery." },
    { id: "products", title: "Add your products", done: C().products.length > 0, href: "/admin/products/new", text: "Name, price, photo, and options like colour or size." },
    { id: "gemini", title: "Add your Gemini AI key", done: !!k.geminiKey, href: "#gemini", text: "The AI that chats with your customers. Free to start." },
    { id: "whatsapp", title: "Connect your WhatsApp number", done: !!(k.phoneId && k.waToken), href: meta.enabled() ? "#whatsapp" : "/admin/settings?tab=whatsapp", text: meta.enabled() ? "Log in with Facebook and pick your number. Works with a number already on the WhatsApp Business app." : "Your WhatsApp Business API number from your own Meta app." },
    { id: "test", title: "Test it", done: !!test?.ok, href: "#test", text: "We check WhatsApp and Gemini and send you a test message." },
  ];
}
router.get("/setup", async (req, res) => {
  const steps = await setupSteps();
  const n = steps.filter((x) => x.done).length;
  const t = tenant.current();
  const cb = `${shop.publicUrl()}/wa/${t.id}`;
  res.send(await page(req, "Set up", "home", `
  <div class="head"><h1>Set up your shop</h1><a class="btn" href="/admin/home">Home</a></div>
  <div class="card"><b>${n} of ${steps.length} done</b><div class="meter"><i style="width:${Math.round((n / steps.length) * 100)}%"></i></div></div>
  <div class="card"><ol class="steps">${steps.map((x) => `<li class="${x.done ? "done" : ""}"><a href="${x.href}"><b>${x.done ? "✓ " : ""}${esc(x.title)}</b></a><div class="muted sm">${esc(x.text)}</div></li>`).join("")}</ol></div>

  <div class="card" id="gemini"><h2>Gemini AI key</h2>
    <ol class="sm"><li>Open <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener">aistudio.google.com/apikey</a> and sign in with a Google account.</li>
    <li>Click <b>Create API key</b>. If asked, pick or create a project.</li>
    <li>Copy the key (it starts with <code>AQ.</code> or <code>AIza</code>) and paste it here.</li></ol>
    <p class="muted sm">The free tier is enough to start. Each shop uses its own key, so you see and control your own AI usage at Google.</p>
    <form method="post" action="/admin/setup/gemini" class="inline"><input name="gemini_key" type="password" autocomplete="new-password" data-lpignore="true" placeholder="${t.keys.geminiKey ? "Saved (" + secrets.mask(t.keys.geminiKey) + "). Paste a new one to replace it" : "Paste your Gemini API key"}" class="grow"><button class="btn primary">Save and check</button></form>
  </div>

  ${meta.enabled() ? connectCard(t, "setup") : ""}
  ${meta.enabled() ? `<details class="card"><summary><b>Advanced: use your own Meta app instead</b> <span class="muted sm">(only for developers)</span></summary>` : `<div class="card" id="whatsapp">`}<h2>WhatsApp number${meta.enabled() ? " with your own Meta app" : ""}</h2>
    <ol class="sm"><li>At <a href="https://developers.facebook.com/apps" target="_blank" rel="noopener">developers.facebook.com/apps</a>, create a <b>Business</b> app and add the <b>WhatsApp</b> product.</li>
    <li>Add your phone number (one that isn't on the WhatsApp app) and verify it.</li>
    <li>In Business settings → System users, make a system user, give it the app and your WhatsApp account, and generate a <b>permanent token</b> with <i>whatsapp_business_messaging</i> and <i>whatsapp_business_management</i>.</li>
    <li>In the app's WhatsApp → Configuration, set the callback URL to <code>${esc(cb)}</code> and the verify token to <code>${esc(t.settings.verify_token || "")}</code>, then subscribe to <b>messages</b>.</li>
    <li>Paste the Phone Number ID, WhatsApp Business Account ID, token and app secret in <a href="/admin/settings?tab=whatsapp">Settings → WhatsApp</a>.</li></ol>
    <p class="muted sm">Prefer us to do it? Syeta Labs can set it up for you (one-time setup fee).</p>
  ${meta.enabled() ? "</details>" : "</div>"}

  <div class="card" id="test"><h2>Test it</h2><p class="muted sm">We check your WhatsApp number and Gemini key, and send a test message to your WhatsApp.</p>
    <form method="post" action="/admin/settings/test"><input type="hidden" name="from" value="setup"><button class="btn primary">Run the test</button></form></div>`));
});
router.post("/setup/gemini", async (req, res) => {
  const key = String(req.body.gemini_key || "").trim();
  if (!key) return back(res, "/setup#gemini", "Paste your key first.", true);
  if (!/^[A-Za-z0-9._-]{20,}$/.test(key)) return back(res, "/setup#gemini", "That doesn't look like a Gemini key. Copy it again from aistudio.google.com/apikey, with no spaces.", true);
  await platform.updateConnection(req.user.shopId, { gemini_key: key });
  await platform.audit(req.user.id, req.user.shopId, "connection.update", { gemini: true });
  const t = await platform.loadTenant(req.user.shopId, { fresh: true });
  try {
    await tenant.run(t, () => require("./gemini").ping());
    back(res, "/setup", "Gemini key saved and working ✓");
  } catch (e) {
    back(res, "/setup#gemini", "Key saved, but Google said: " + e.message, true);
  }
});

// Switch to another shop this person belongs to
router.post("/switch", async (req, res) => {
  const target = String(req.body.shop || "");
  if (target === PLATFORM && req.user.isSuper) {
    setLogin(req, res, await platform.getUser(req.user.id), PLATFORM);
    return res.redirect("/admin/super");
  }
  const role = (await platform.membership(req.user.id, target)) || (req.user.isSuper && (await platform.getShopRow(target)) ? "owner" : null);
  if (!role) return back(res, "/home", "You're not part of that shop.", true);
  const u = await platform.getUser(req.user.id);
  setLogin(req, res, u, target);
  res.redirect("/admin/home");
});

// ---------- My account ----------
router.get("/account", async (req, res) => {
  const u = req.user;
  const shops = await platform.shopsOfUser(u.id);
  res.send(await page(req, "My account", "", `<div class="head"><h1>My account</h1></div>
  <div class="card settings"><p><b>${esc(u.name)}</b> · <span class="pill">${esc(roleLabel(u.role))}</span><br><span class="muted sm">${esc(u.email)}</span></p>
  <form method="post" action="/admin/account/password" class="stack">
    <label>Current password<input type="password" name="current" autocomplete="current-password" required></label>
    <div class="pair"><label>New password<input type="password" name="password" autocomplete="new-password" minlength="8" required></label><label>Repeat new password<input type="password" name="password2" autocomplete="new-password" minlength="8" required></label></div>
    <button class="btn primary">Change password</button></form></div>
  ${shops.length > 1 ? `<div class="card settings"><h2>Your shops</h2>${shops.map((s) => `<form method="post" action="/admin/switch" class="inline"><input type="hidden" name="shop" value="${esc(s.id)}"><button class="btn${s.id === u.shopId ? " primary" : ""}">${esc(s.name)} · ${esc(roleLabel(s.role))}</button></form>`).join(" ")}</div>` : ""}`));
});
router.post("/account/password", async (req, res) => {
  const u = await platform.getUser(req.user.id);
  if (!platform.checkPw(req.body.current, u.password_hash)) return back(res, "/account", "Current password is wrong.", true);
  const pw = String(req.body.password || "");
  if (pw.length < 8) return back(res, "/account", "Use at least 8 characters.", true);
  if (pw !== req.body.password2) return back(res, "/account", "The two new passwords don't match.", true);
  await platform.setPassword(u.id, pw);
  setLogin(req, res, await platform.getUser(u.id), req.user.shopId);
  back(res, "/account", "Password changed. Other devices using this login were logged out.");
});

// ---------- Team (owner only) ----------
// A team member's password can only be set here if they belong to this shop alone,
// so one shop can never change the login of someone who also works for another shop.
const roleSelect = (cur) => `<select name="role">${["staff", "manager", "owner"].map((r) => `<option value="${r}"${r === cur ? " selected" : ""}>${ROLES[r].label}</option>`).join("")}</select>`;
async function onlyThisShop(userId, shopId) {
  const shops = await platform.shopsOfUser(userId);
  return shops.length === 1 && shops[0].id === shopId;
}
async function teamBody(req) {
  const users = await platform.membersOfShop(req.user.shopId);
  const rows = users.map((u) => `<tr><td><b>${esc(u.name || u.email)}</b>${u.id === req.user.id ? ` <span class="muted sm">(you)</span>` : ""}<div class="muted sm">${esc(u.email)}</div></td>
    <td><span class="pill">${esc(roleLabel(u.role))}</span>${u.disabled ? ` <span class="pill st-cancelled">Blocked</span>` : ""}</td>
    <td>${u.id === req.user.id ? "" : `<a class="btn sm" href="/admin/team/${esc(u.id)}">Edit</a>`}</td></tr>`).join("");
  return `<div class="card table-wrap"><table class="ml ml-team"><tr><th>Name</th><th>Role</th><th></th></tr>${rows}</table></div>
  <form method="post" action="/admin/team/new" class="card stack settings"><h2>Add a team member</h2>
    <div class="pair"><label>Name<input name="name" required placeholder="Nimal"></label><label>Email <span class="muted">(for logging in)</span><input name="email" type="email" required autocapitalize="none" placeholder="nimal@example.com"></label></div>
    <div class="pair"><label>Password <span class="muted">(at least 8 characters; not needed if they already have a ${BRAND} login)</span><input name="password" type="text" minlength="8" autocomplete="new-password"></label><label>Role${roleSelect("staff")}</label></div>
    <button class="btn primary">Add member</button></form>
  <div class="card sm"><h3>What each role can do</h3>${Object.values(ROLES).map((r) => `<p><b>${r.label}:</b> ${esc(r.desc)}.</p>`).join("")}</div>`;
}
router.post("/team/new", async (req, res) => {
  const b = req.body;
  const max = plans.limit("team");
  if ((await platform.membersOfShop(req.user.shopId)).length >= max) return back(res, "/settings?tab=team", `Your plan allows ${max} team login${max === 1 ? "" : "s"}. Upgrade to add more.`, true);
  const role = ROLES[b.role] ? b.role : "staff";
  const c = V.all({ name: V.text(b.name, { label: "Name", required: true, max: 80 }), email: V.email(b.email) });
  if (c.error) return back(res, "/settings?tab=team", c.error, true);
  try {
    let u = await platform.getUserByEmail(b.email);
    if (!u) u = await platform.createUser({ email: b.email, name: b.name, password: b.password });
    if (await platform.membership(u.id, req.user.shopId)) return back(res, "/settings?tab=team", `${u.email} is already in the team.`, true);
    await platform.addMember(u.id, req.user.shopId, role);
    await platform.audit(req.user.id, req.user.shopId, "team.add", { user: u.id, role });
    back(res, "/settings?tab=team", `${b.name || u.email} can now log in with ${u.email} (${ROLES[role].label}).`);
  } catch (e) {
    back(res, "/settings?tab=team", e.message, true);
  }
});
async function teamMember(req) {
  const id = String(req.params.userId);
  const role = await platform.membership(id, req.user.shopId);
  if (!role) return null;
  const u = await platform.getUser(id);
  return u && { ...u, role, solo: await onlyThisShop(id, req.user.shopId) };
}
router.get("/team/:userId", async (req, res) => {
  const u = await teamMember(req);
  if (!u) return back(res, "/settings?tab=team", "User not found", true);
  res.send(await page(req, "Edit " + (u.name || u.email), "settings", `<div class="head"><h1>${esc(u.name || u.email)}</h1><a class="btn" href="/admin/settings?tab=team">← Team</a></div>
  <form method="post" action="/admin/team/${esc(u.id)}" class="card stack settings">
    <p class="muted sm">Email: <b>${esc(u.email)}</b></p>
    <div class="pair"><label>Name<input name="name" value="${esc(u.name)}"${u.solo ? "" : " disabled"}></label><label>Role${roleSelect(u.role)}</label></div>
    ${u.solo ? `<label>New password <span class="muted">(leave empty to keep the current one)</span><input name="password" type="text" minlength="8" autocomplete="new-password"></label>
    <label class="check"><input type="checkbox" name="active" value="1"${!u.disabled ? " checked" : ""}> Can log in <span class="muted">(untick to block this person straight away)</span></label>` : `<p class="muted sm">This person also works for another shop, so only they can change their name and password.</p>`}
    <button class="btn primary">Save</button></form>
  <form method="post" action="/admin/team/${esc(u.id)}/delete" class="card" data-confirm="Remove ${esc(u.name || u.email)} from the team?"><button class="btn danger">Remove from team</button></form>`));
});
router.post("/team/:userId", async (req, res) => {
  const u = await teamMember(req);
  if (!u) return back(res, "/settings?tab=team", "User not found", true);
  const b = req.body;
  const newPw = String(b.password || "");
  if (u.solo && newPw && newPw.length < 8) return back(res, `/team/${u.id}`, "Password must be at least 8 characters.", true);
  if (ROLES[b.role] && b.role !== u.role) await platform.addMember(u.id, req.user.shopId, b.role); // also logs them out
  if (u.solo) {
    await platform.updateUser(u.id, { name: String(b.name || u.name).trim().slice(0, 60), disabled: !b.active });
    if (newPw) await platform.setPassword(u.id, newPw);
  }
  await platform.audit(req.user.id, req.user.shopId, "team.edit", { user: u.id, role: b.role, password: !!newPw, blocked: u.solo && !b.active });
  back(res, "/settings?tab=team", `Saved ${u.name || u.email}.${u.solo && newPw ? " New password set." : ""}${u.solo && !b.active ? " They can't log in now." : ""}`);
});
router.post("/team/:userId/delete", async (req, res) => {
  const u = await teamMember(req);
  if (!u) return back(res, "/settings?tab=team", "User not found", true);
  if (u.role === "owner" && (await platform.membersOfShop(req.user.shopId)).filter((m) => m.role === "owner").length < 2) return back(res, "/settings?tab=team", "A shop needs at least one owner.", true);
  await platform.removeMember(u.id, req.user.shopId);
  await platform.audit(req.user.id, req.user.shopId, "team.remove", { user: u.id });
  back(res, "/settings?tab=team", `Removed ${u.name || u.email}.`);
});

// ---------- Layout ----------
async function counts() {
  const orders = await shop.listOrders();
  const sessions = await store.list("session:");
  return {
    orders: orders.filter((o) => ["awaiting_payment", "slip_received", "cod_pending", "paid", "cod_confirmed"].includes(o.status)).length,
    slips: orders.filter((o) => o.status === "slip_received").length,
    low: C().products.filter((p) => shop.isActive(p) && Object.values(p.colors).some((n) => n <= lowAt())).length,
    waiting: sessions.filter((s) => shop.handoffActive({ ...s })).length,
  };
}
function platformPage(req, title, body) {
  const flash = (req.query.ok ? `<div class="flash ok">${esc(req.query.ok)}</div>` : "") + (req.query.err ? `<div class="flash err">${esc(req.query.err)}</div>` : "");
  const me = `<a class="me" href="/admin/account" title="My account">${icon("user")}<span><b>${esc(req.user.name)}</b><small>Syeta admin</small></span></a>`;
  return `<!doctype html><html lang="en"><head>${HEAD}<title>${esc(title)} · ${BRAND} admin</title><style>${CSS}</style></head><body class="app">
<aside class="side"><a class="brand" href="/admin/super"><span class="mark">S</span><span>${BRAND}<small>Admin</small></span></a>
<nav><a href="/admin/super" class="on">${icon("shield")}<span>All shops</span></a></nav>
<div class="side-foot">${me}<form method="post" action="/admin/logout"><button class="link">${icon("out")}<span>Log out</span></button></form></div></aside>
<header class="top"><a class="brand" href="/admin/super"><span class="mark">S</span><span>${BRAND} admin</span></a>${me}</header>
<main>${flash}${body}</main>${UI_JS}</body></html>`;
}
async function page(req, title, active, body) {
  if (req.user?.platform) return platformPage(req, title, body);
  const c = await counts();
  const badge = (n, cls = "") => (n ? `<span class="badge ${cls}">${n}</span>` : "");
  let nav = [
    ["home", "Home", ""],
    ["orders", "Orders", badge(c.orders)],
    ["products", "Products", badge(c.low, "warn")],
    ["customers", "Customers", badge(c.waiting, "alert")],
    ["settings", "Settings", ""],
  ];
  nav = nav.filter(([id]) => can(req.user, "/" + id));
  const navTop = nav.map(([id, label, b]) => `<a href="/admin/${id}" class="${active === id ? "on" : ""}">${icon(id)}<span>${label}</span>${b}</a>`).join("");
  const navBottom = nav.map(([id, label, b]) => `<a href="/admin/${id}" class="${active === id ? "on" : ""}"><span class="ic">${icon(id)}${b}</span><span>${label}</span></a>`).join("");
  const flash = (req.query.ok ? `<div class="flash ok">${esc(req.query.ok)}</div>` : "") + (req.query.err ? `<div class="flash err">${esc(req.query.err)}</div>` : "");
  const t = tenant.tryCurrent();
  let warn = "";
  if (req.user?.isSuper) warn += `<div class="flash err">You're viewing <b>${esc(S().name)}</b> as Syeta admin. <form method="post" action="/admin/switch" class="inline"><input type="hidden" name="shop" value="${PLATFORM}"><button class="btn">← Back to All shops</button></form></div>`;
  if (t && req.user?.role === "owner" && (!t.keys.waToken || !t.keys.phoneId || !t.keys.geminiKey)) warn += `<div class="flash err">Your bot isn't live yet. <a href="/admin/settings?tab=whatsapp">Connect your WhatsApp number and Gemini key</a> to start.</div>`;
  if (t?.status === "paused") warn += `<div class="flash err">This shop is paused, so the bot isn't replying to customers.</div>`;
  else if (t?.status === "trial" && t.trialEndsAt) {
    const days = plans.trialDaysLeft(t);
    warn += days > 0
      ? `<div class="flash ok sm">Free trial: ${days} day${days === 1 ? "" : "s"} left. <a href="/admin/settings?tab=plan">See plans</a></div>`
      : `<div class="flash err">Your free trial has ended, so the bot isn't replying to customers. <a href="/admin/settings?tab=plan">Choose a plan</a> to turn it back on.</div>`;
  }
  const mark = `<span class="mark">${esc((S().name || "S")[0].toUpperCase())}</span>`;
  const me = req.user ? `<a class="me" href="/admin/account" title="My account">${icon("user")}<span><b>${esc(req.user.name)}</b><small>${esc(roleLabel(req.user.role))}</small></span></a>` : "";
  return `<!doctype html><html lang="en"><head>${HEAD}<meta name="apple-mobile-web-app-capable" content="yes"><meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="${esc(S().name)}"><title>${esc(title)} · ${esc(S().name)}</title><style>${CSS}</style></head><body class="app">
<aside class="side"><a class="brand" href="/admin/home">${mark}<span>${esc(S().name)}<small>on ${BRAND}</small></span></a>
<nav>${navTop}</nav>
<div class="side-foot">${me}<form method="post" action="/admin/logout"><button class="link">${icon("out")}<span>Log out</span></button></form></div></aside>
<header class="top"><a class="brand" href="/admin/home">${mark}<span>${esc(S().name)}</span></a>${me}</header>
<main>${warn}${flash}${body}</main>
<nav class="bottom">${navBottom}</nav>${UI_JS}
<script>
document.addEventListener("click", (e) => {
  const add = e.target.closest("[data-add-row]");
  if (add) { const box = document.getElementById(add.dataset.addRow); const row = box.querySelector(".row-tpl").cloneNode(true); row.classList.remove("row-tpl"); row.querySelectorAll("input").forEach((i) => (i.value = i.dataset.default || "")); row.querySelectorAll("select").forEach((s) => (s.selectedIndex = 0)); box.appendChild(row); }
  const del = e.target.closest("[data-del-row]");
  if (del) { const box = del.closest(".rows"); if (box.querySelectorAll(".row").length > 1) del.closest(".row").remove(); else del.closest(".row").querySelectorAll("input").forEach((i) => (i.value = "")); }
});
document.querySelectorAll("[data-confirm]").forEach((f) => f.addEventListener("submit", (e) => { if (!confirm(f.dataset.confirm)) e.preventDefault(); }));
</script></body></html>`;
}
const tabs = (base, cur, list) =>
  `<div class="tabs">${list.map(([id, label, n]) => `<a href="${base}${base.includes("?") ? "&" : "?"}tab=${id}" class="${cur === id ? "on" : ""}">${esc(label)}${n != null ? ` <span class="count">${n}</span>` : ""}</a>`).join("")}</div>`;
const statusPill = (st) => `<span class="pill st-${esc(st)}">${esc(shop.STATUS_TEXT[st] || st)}</span>`;

router.get("/", (_req, res) => res.redirect("/admin/home"));

// =====================================================================
// HOME (sales overview)
// =====================================================================
const colomboDay = (d) => new Date(d).toLocaleDateString("en-CA", { timeZone: "Asia/Colombo" });
const CONFIRMED = ["paid", "cod_confirmed", "shipped", "delivered"];
const PERIODS = [["7", "Last 7 days"], ["30", "Last 30 days"], ["90", "Last 90 days"]];
const pct = (now, before) => {
  if (!before) return now ? `<small class="up">new</small>` : "";
  const p = Math.round(((now - before) / before) * 100);
  return `<small class="${p >= 0 ? "up" : "down"}">${p >= 0 ? "▲" : "▼"} ${Math.abs(p)}% vs previous</small>`;
};

function salesChart(days) {
  // One series: daily sales value (non-cancelled orders), as thin bars on a recessive grid.
  const W = 760, H = 220, L = 56, R = 8, T = 12, B = 28;
  const max = Math.max(...days.map((d) => d.value), 1);
  const step = niceStep(max / 4);
  const top = Math.ceil(max / step) * step;
  const pw = W - L - R, ph = H - T - B, bw = pw / days.length;
  const y = (v) => T + ph - (v / top) * ph;
  const grid = [];
  for (let v = 0; v <= top; v += step)
    grid.push(`<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" class="g"/><text x="${L - 6}" y="${y(v) + 4}" class="ax" text-anchor="end">${short(v)}</text>`);
  const every = Math.ceil(days.length / 8);
  const bars = days.map((d, i) => {
    const x = L + i * bw, h = Math.max(0, T + ph - y(d.value));
    const w = Math.max(2, bw - 2);
    const label = `${d.label}: ${money(d.value)} · ${d.orders} order${d.orders === 1 ? "" : "s"}`;
    const bar = d.value ? `<path class="bar" d="M${x + 1},${T + ph} v${-Math.max(h - 2, 0)} q0,-2 2,-2 h${w - 4} q2,0 2,2 v${Math.max(h - 2, 0)} z"/>` : "";
    const tick = i % every === 0 ? `<text x="${x + bw / 2}" y="${H - 8}" class="ax" text-anchor="middle">${esc(d.tick)}</text>` : "";
    return `<g class="hit" data-tip="${esc(label)}"><rect x="${x}" y="${T}" width="${bw}" height="${ph}" fill="transparent"/>${bar}</g>${tick}`;
  }).join("");
  return `<div class="chart"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Daily sales">${grid.join("")}${bars}<line x1="${L}" x2="${W - R}" y1="${T + ph}" y2="${T + ph}" class="base"/></svg><div class="tip" hidden></div></div>`;
}
function niceStep(raw) {
  const p = Math.pow(10, Math.floor(Math.log10(raw || 1)));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= raw) return m * p;
  return 10 * p;
}
const short = (v) => (v >= 1e6 ? (v / 1e6).toFixed(v % 1e6 ? 1 : 0) + "M" : v >= 1e3 ? (v / 1e3).toFixed(v % 1e3 ? 1 : 0) + "k" : String(v));

router.get("/home", async (req, res) => {
  const all = await shop.listOrders();
  const live = all.filter((o) => o.status !== "cancelled");
  const period = PERIODS.find((p) => p[0] === req.query.days) || PERIODS[1];
  const N = Number(period[0]);
  const today = colomboDay(Date.now());
  const dayKey = (offset) => colomboDay(Date.now() - offset * 864e5);
  const inRange = (o, from, to) => { const d = colomboDay(o.created_at); return d >= from && d <= to; };
  const from = dayKey(N - 1), prevFrom = dayKey(2 * N - 1), prevTo = dayKey(N);
  const cur = live.filter((o) => inRange(o, from, today));
  const prev = live.filter((o) => inRange(o, prevFrom, prevTo));
  const sum = (l) => l.reduce((a, o) => a + (o.total || 0), 0);
  const todays = live.filter((o) => colomboDay(o.created_at) === today);
  const confirmed = cur.filter((o) => CONFIRMED.includes(o.status));
  const pending = cur.filter((o) => ["awaiting_payment", "slip_received"].includes(o.status));

  // customers: first order date per customer
  const firstOrder = {};
  for (const o of [...live].reverse()) if (!firstOrder[o.wa_id]) firstOrder[o.wa_id] = colomboDay(o.created_at);
  const newCust = Object.values(firstOrder).filter((d) => d >= from).length;
  const prevNewCust = Object.values(firstOrder).filter((d) => d >= prevFrom && d <= prevTo).length;
  const repeat = new Set(cur.map((o) => o.wa_id).filter((w) => firstOrder[w] < from)).size;

  // daily series
  const days = [];
  for (let i = N - 1; i >= 0; i--) {
    const k = dayKey(i);
    const list = live.filter((o) => colomboDay(o.created_at) === k);
    const dt = new Date(k + "T12:00:00");
    days.push({ key: k, value: sum(list), orders: list.length, label: dt.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" }), tick: dt.toLocaleDateString("en-GB", { day: "numeric", month: "short" }) });
  }

  // top products
  const top = {};
  for (const o of cur) for (const i of o.items || []) {
    const t = (top[i.product_id] ||= { name: i.name, qty: 0, value: 0 });
    t.qty += i.qty; t.value += i.line_total || i.unit_price * i.qty;
  }
  const topList = Object.entries(top).sort((a, b) => b[1].qty - a[1].qty || b[1].value - a[1].value).slice(0, 5);
  const topMax = Math.max(1, ...topList.map(([, t]) => t.qty));

  // status breakdown (period)
  const byStatus = ["awaiting_payment", "slip_received", "cod_pending", "paid", "cod_confirmed", "shipped", "delivered", "cancelled"]
    .map((st) => [st, all.filter((o) => o.status === st && inRange(o, from, today)).length]).filter(([, n]) => n);

  const c = await counts();
  const action = (href, label, n, cls) => `<a class="stat act ${n ? cls : ""}" href="${href}"><span>${label}</span><b>${n}</b><small>${n ? "Open →" : "All clear"}</small></a>`;
  const recent = all.slice(0, 6).map((o) => `<tr class="click" onclick="location='/admin/orders/${esc(o.id)}'"><td><a href="/admin/orders/${esc(o.id)}"><b>${esc(o.id)}</b></a><div class="muted sm">${esc(when(o.created_at))}</div></td><td>${esc(o.customer?.name || "+" + o.wa_id)}</td><td class="num">${esc(money(o.total))}</td><td>${statusPill(o.status)}</td></tr>`).join("");
  const greet = (() => { const h = Number(new Date().toLocaleString("en-GB", { timeZone: "Asia/Colombo", hour: "numeric", hour12: false })); return h < 12 ? "Good morning" : h < 17 ? "Good afternoon" : "Good evening"; })();

  const steps = req.user.role === "owner" ? await setupSteps() : [];
  const left = steps.filter((x) => !x.done);
  const setupCard = left.length ? `<div class="card"><h2>Finish setting up (${steps.length - left.length} of ${steps.length} done)</h2><div class="meter"><i style="width:${Math.round(((steps.length - left.length) / steps.length) * 100)}%"></i></div><p>Next: <a href="/admin/setup">${esc(left[0].title)} →</a></p></div>` : "";
  res.send(await page(req, "Home", "home", `
  <div class="head"><h1>${greet} 👋</h1>
    <div class="seg">${PERIODS.map(([d, l]) => `<a href="?days=${d}" class="${d === period[0] ? "on" : ""}">${l}</a>`).join("")}</div></div>
  ${setupCard}

  <h2 class="sec">Needs your attention</h2>
  <div class="stats">
    ${action("/admin/orders?tab=slip", "Payment slips to check", c.slips, "red")}
    ${action("/admin/orders?tab=toship", "Orders to ship", all.filter((o) => ["paid", "cod_confirmed"].includes(o.status)).length, "amber")}
    ${action("/admin/customers?tab=waiting", "Chats waiting for staff", c.waiting, "red")}
    ${action("/admin/orders?tab=codconfirm", "COD orders not confirmed yet", all.filter((o) => o.status === "cod_pending").length, "amber")}
    ${action("/admin/products?tab=low", "Products low on stock", c.low, "amber")}
  </div>

  <h2 class="sec">Sales · ${esc(period[1].toLowerCase())}</h2>
  <div class="stats">
    <div class="stat"><span>Today</span><b>${esc(money(sum(todays)))}</b><small>${todays.length} order${todays.length === 1 ? "" : "s"}</small></div>
    <div class="stat"><span>Sales (all orders)</span><b>${esc(money(sum(cur)))}</b>${pct(sum(cur), sum(prev))}</div>
    <div class="stat"><span>Confirmed (paid or COD)</span><b>${esc(money(sum(confirmed)))}</b><small>${esc(money(sum(pending)))} still awaiting payment</small></div>
    <div class="stat"><span>Orders</span><b>${cur.length}</b>${pct(cur.length, prev.length)}</div>
    <div class="stat"><span>Average order</span><b>${esc(money(cur.length ? Math.round(sum(cur) / cur.length) : 0))}</b></div>
    <div class="stat"><span>New customers</span><b>${newCust}</b>${pct(newCust, prevNewCust)}<small>${repeat} returning customer${repeat === 1 ? "" : "s"} ordered again</small></div>
  </div>

  <div class="card"><div class="head"><h3>Daily sales</h3><span class="muted sm">Cancelled orders are not counted</span></div>
    ${cur.length ? salesChart(days) : `<p class="empty">No orders in this period yet.</p>`}
    <details class="sm"><summary>Show as table</summary><table><tr><th>Day</th><th class="num">Orders</th><th class="num">Sales</th></tr>${days.slice().reverse().map((d) => `<tr><td>${esc(d.label)}</td><td class="num">${d.orders}</td><td class="num">${esc(money(d.value))}</td></tr>`).join("")}</table></details>
  </div>

  <div class="grid2">
    <div class="card"><h3>Best-selling bags</h3>
      ${topList.length ? `<table class="best">${topList.map(([id, t], i) => `<tr><td class="muted">${i + 1}</td><td><a href="/admin/products/${esc(id)}">${esc(t.name)}</a><div class="meter"><i style="width:${Math.round((t.qty / topMax) * 100)}%"></i></div></td><td class="num"><b>${t.qty}</b> sold<div class="muted sm">${esc(money(t.value))}</div></td></tr>`).join("")}</table>` : `<p class="empty">No sales yet.</p>`}
    </div>
    <div class="card"><h3>Orders by status</h3>
      ${byStatus.length ? `<table>${byStatus.map(([st, n]) => `<tr><td>${statusPill(st)}</td><td class="num"><b>${n}</b></td></tr>`).join("")}</table>` : `<p class="empty">No orders yet.</p>`}
    </div>
  </div>

  <div class="card table-wrap"><div class="head pad"><h3>Latest orders</h3><a href="/admin/orders">All orders →</a></div>
    <table class="ml ml-latest"><tr><th>Order</th><th>Customer</th><th class="num">Total</th><th>Status</th></tr>${recent || `<tr><td colspan="4" class="empty">No orders yet.</td></tr>`}</table></div>
  <script>
  document.querySelectorAll(".chart").forEach((ch) => {
    const tip = ch.querySelector(".tip");
    ch.querySelectorAll(".hit").forEach((g) => {
      g.addEventListener("mouseenter", () => { g.classList.add("on"); tip.textContent = g.dataset.tip; tip.hidden = false; });
      g.addEventListener("mousemove", (e) => { const r = ch.getBoundingClientRect(); const x = Math.min(e.clientX - r.left + 12, r.width - tip.offsetWidth - 4); tip.style.left = x + "px"; tip.style.top = (e.clientY - r.top - 36) + "px"; });
      g.addEventListener("mouseleave", () => { g.classList.remove("on"); tip.hidden = true; });
      g.addEventListener("click", () => { tip.textContent = g.dataset.tip; tip.hidden = false; tip.style.left = "8px"; tip.style.top = "0px"; });
    });
  });
  </script>`));
});

// =====================================================================
// ORDERS
// =====================================================================
const ORDER_TABS = [
  ["all", "All", () => true],
  ["awaiting", "Awaiting payment", (o) => o.status === "awaiting_payment"],
  ["slip", "Slip to check", (o) => o.status === "slip_received"],
  ["codconfirm", "COD to confirm", (o) => o.status === "cod_pending"],
  ["toship", "To ship", (o) => ["paid", "cod_confirmed"].includes(o.status)],
  ["shipped", "Shipped", (o) => o.status === "shipped"],
  ["delivered", "Delivered", (o) => o.status === "delivered"],
  ["cancelled", "Cancelled", (o) => o.status === "cancelled"],
];

// ----- search + filters (shared by the list and the Excel export) -----
const RANGES = [["", "Any time"], ["today", "Today"], ["7", "Last 7 days"], ["30", "Last 30 days"], ["month", "This month"], ["lastmonth", "Last month"], ["custom", "Custom dates…"]];
const ORDER_SORTS = [["new", "Newest first"], ["old", "Oldest first"], ["high", "Highest total"], ["low", "Lowest total"]];
function orderFilters(query) {
  const f = {
    tab: ORDER_TABS.find((t) => t[0] === query.tab) || ORDER_TABS[0],
    q: String(query.q || "").trim(), range: String(query.range || ""), from: String(query.from || ""), to: String(query.to || ""),
    pay: String(query.pay || ""), src: String(query.src || ""), city: String(query.city || "").trim(), product: String(query.product || ""), sort: String(query.sort || "new"),
  };
  const today = colomboDay(Date.now());
  if (f.range === "today") f.from = f.to = today;
  else if (f.range === "7" || f.range === "30") { f.from = colomboDay(Date.now() - (Number(f.range) - 1) * 864e5); f.to = today; }
  else if (f.range === "month") { f.from = today.slice(0, 8) + "01"; f.to = today; }
  else if (f.range === "lastmonth") {
    const [y, m] = today.split("-").map(Number);
    const ly = m === 1 ? y - 1 : y, lm = m === 1 ? 12 : m - 1;
    f.from = `${ly}-${String(lm).padStart(2, "0")}-01`;
    f.to = `${ly}-${String(lm).padStart(2, "0")}-${new Date(ly, lm, 0).getDate()}`;
  } else if (f.range !== "custom") { f.from = f.to = ""; }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(f.from)) f.from = "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(f.to)) f.to = "";
  return f;
}
function applyOrderFilters(all, f, { skipTab = false } = {}) {
  const term = f.q.toLowerCase().replace(/^\+/, "");
  const digits = term.replace(/\D/g, "");
  let list = all.filter((o) => {
    if (!skipTab && !f.tab[2](o)) return false;
    const d = colomboDay(o.created_at);
    if (f.from && d < f.from) return false;
    if (f.to && d > f.to) return false;
    if (f.pay && (o.payment_method === "cod" ? "cod" : "bank") !== f.pay) return false;
    if (f.src === "manual" && !o.created_by) return false;
    if (f.src === "bot" && o.created_by) return false;
    if (f.city && !String(o.customer?.city || "").toLowerCase().includes(f.city.toLowerCase())) return false;
    if (f.product && !(o.items || []).some((i) => i.product_id === f.product)) return false;
    if (term) {
      const hay = [o.id, o.wa_id, o.customer?.name, o.customer?.city, o.customer?.phone, o.customer?.address, o.tracking, ...(o.items || []).map((i) => `${i.product_id} ${i.name} ${i.color}`)].join(" ").toLowerCase();
      const phoneHit = digits.length >= 4 && [o.wa_id, String(o.customer?.phone || "").replace(/\D/g, "")].some((p) => p.includes(digits.replace(/^0/, "")));
      if (!hay.includes(term) && !phoneHit) return false;
    }
    return true;
  });
  const by = { new: (a, b) => (a.created_at < b.created_at ? 1 : -1), old: (a, b) => (a.created_at > b.created_at ? 1 : -1), high: (a, b) => b.total - a.total, low: (a, b) => a.total - b.total }[f.sort] || null;
  if (by) list = list.sort(by);
  return list;
}
const filterQuery = (f, extra = {}) => {
  const o = { tab: f.tab[0], q: f.q, range: f.range, from: f.range === "custom" ? f.from : "", to: f.range === "custom" ? f.to : "", pay: f.pay, src: f.src, city: f.city, product: f.product, sort: f.sort === "new" ? "" : f.sort, ...extra };
  for (const k of Object.keys(o)) if (!o[k]) delete o[k];
  return q(o);
};
const sel = (name, cur, opts) => `<select name="${name}" onchange="this.form.submit()">${opts.map(([v, l]) => `<option value="${esc(v)}"${v === cur ? " selected" : ""}>${esc(l)}</option>`).join("")}</select>`;

router.get("/orders", async (req, res) => {
  const all = await shop.listOrders();
  const f = orderFilters(req.query);
  const base = applyOrderFilters(all, f, { skipTab: true }); // everything but the tab, for tab counts
  const list = base.filter(f.tab[2]);
  const active = [f.q, f.range, f.pay, f.src, f.city, f.product].filter(Boolean).length;
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Colombo" });
  const todays = all.filter((o) => o.status !== "cancelled" && colomboDay(o.created_at) === today);
  const month = today.slice(0, 7);
  const monthRev = all.filter((o) => CONFIRMED.includes(o.status) && colomboDay(o.created_at).startsWith(month)).reduce((a, o) => a + o.total, 0);
  const n = (fn) => all.filter(fn).length;
  const sum = list.filter((o) => o.status !== "cancelled").reduce((a, o) => a + o.total, 0);
  const products = C().products.map((p) => [p.id, `${p.id} · ${p.name}`]);
  const rows = list.map((o) => `<tr class="click" onclick="location='/admin/orders/${esc(o.id)}'">
    <td><a href="/admin/orders/${esc(o.id)}"><b>${esc(o.id)}</b></a><div class="muted sm">${esc(when(o.created_at))}${o.created_by ? " · manual" : ""}</div></td>
    <td>${esc(o.customer?.name || "")}<div class="muted sm">+${esc(o.wa_id)} · ${esc(o.customer?.city || "")}</div></td>
    <td class="sm">${o.items.map((i) => `${i.qty} × ${esc(i.name)} <span class="muted">(${esc(i.color)})</span>`).join("<br>")}</td>
    <td class="num"><b>${esc(money(o.total))}</b><div class="muted sm">${o.payment_method === "cod" ? "COD" : "Bank"}</div></td>
    <td>${statusPill(o.status)}</td></tr>`).join("");
  res.send(await page(req, "Orders", "orders", `
  <div class="head"><h1>Orders</h1><div>${can(req.user, "/orders.csv") ? `<a class="btn" href="/admin/orders.csv?${esc(filterQuery(f))}">⬇ Export to Excel</a> ` : ""}<a class="btn primary" href="/admin/orders/new">+ New order</a></div></div>
  <div class="stats">
    <div class="stat"><span>Today</span><b>${todays.length}</b><small>${esc(money(todays.reduce((a, o) => a + o.total, 0)))}</small></div>
    <div class="stat"><span>Paid this month</span><b>${esc(money(monthRev))}</b></div>
    <a class="stat" href="?tab=slip"><span>Slips to check</span><b class="${n((o) => o.status === "slip_received") ? "red" : ""}">${n((o) => o.status === "slip_received")}</b></a>
    <a class="stat" href="?tab=toship"><span>To ship</span><b>${n(ORDER_TABS[3][2])}</b></a>
  </div>
  <form class="filters card" method="get">
    <input type="hidden" name="tab" value="${esc(f.tab[0])}">
    <div class="frow"><input name="q" value="${esc(f.q)}" placeholder="Search order ID, name, phone, city, bag or tracking no." autocomplete="off"><button class="btn primary">Search</button></div>
    <details class="fmore"${active ? " open" : ""}><summary class="btn">⚙ Filters${active ? ` (${active})` : ""}</summary><div class="frow">
      ${sel("range", f.range, RANGES).replace('onchange="this.form.submit()"', `onchange="if(this.value==='custom'){this.form.querySelector('.custom').hidden=false}else this.form.submit()"`)}
      <span class="custom" ${f.range === "custom" ? "" : "hidden"}><input type="date" name="from" value="${esc(f.from)}"> to <input type="date" name="to" value="${esc(f.to)}"> <button class="btn">Apply</button></span>
      ${sel("pay", f.pay, [["", "Any payment"], ["bank", "Bank transfer"], ["cod", "Cash on delivery"]])}
      ${sel("src", f.src, [["", "Bot and manual"], ["bot", "From the bot"], ["manual", "Created manually"]])}
      ${sel("product", f.product, [["", "Any bag"], ...products])}
      <input name="city" value="${esc(f.city)}" placeholder="City" class="city">
      ${sel("sort", f.sort, ORDER_SORTS)}
      ${active ? `<a class="btn link" href="/admin/orders?tab=${esc(f.tab[0])}">Clear filters</a>` : ""}
    </div></details>
  </form>
  <script>if (innerWidth > 760) document.querySelectorAll("details.fmore").forEach((d) => (d.open = true));</script>
  ${tabs("/admin/orders?" + filterQuery(f, { tab: "" }), f.tab[0], ORDER_TABS.map(([id, l, fn]) => [id, l, base.filter(fn).length]))}
  <p class="muted sm resultline">${list.length} order${list.length === 1 ? "" : "s"}${active ? " match your filters" : ""} · ${esc(money(sum))}${list.some((o) => o.status === "cancelled") ? " (cancelled not counted)" : ""}</p>
  <div class="card table-wrap"><table class="ml ml-orders"><tr><th>Order</th><th>Customer</th><th>Items</th><th class="num">Total</th><th>Status</th></tr>
  ${rows || `<tr><td colspan="5" class="empty">${active ? "No orders match these filters." : "No orders here yet."}</td></tr>`}</table></div>
`));
});

// ----- Excel export (CSV opens straight in Excel / Google Sheets) -----
const csvCell = (v) => {
  let t = String(v ?? "");
  if (/^[=+\-@\t\r]/.test(t)) t = "'" + t; // stop Excel treating text as a formula
  return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
};
const sendCsv = (res, name, header, rows) => {
  res.setHeader("content-type", "text/csv; charset=utf-8");
  res.setHeader("content-disposition", `attachment; filename="${name}"`);
  res.send("\ufeff" + [header, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n"));
};
const plainDate = (iso) => (iso ? new Date(iso).toLocaleString("sv-SE", { timeZone: "Asia/Colombo" }).slice(0, 16) : "");
router.get("/orders.csv", async (req, res) => {
  const f = orderFilters(req.query);
  const list = applyOrderFilters(await shop.listOrders(), f);
  sendCsv(res, `orders-${colomboDay(Date.now())}.csv`,
    ["Order", "Date", "Status", "Customer", "WhatsApp", "Phone", "Address", "City", "Items", "Quantity", "Subtotal", "Delivery", "Total", "Payment", "Tracking", "Created"],
    list.map((o) => [o.id, plainDate(o.created_at), shop.STATUS_TEXT[o.status] || o.status, o.customer?.name, "+" + o.wa_id, o.customer?.phone, o.customer?.address, o.customer?.city,
      (o.items || []).map((i) => `${i.qty} x ${i.name} (${i.color})`).join("; "), (o.items || []).reduce((a, i) => a + i.qty, 0),
      o.subtotal, o.delivery_fee, o.total, o.payment_method === "cod" ? "Cash on delivery" : "Bank transfer", o.tracking, o.created_by ? "Manual" : "Bot"]));
});

// ----- create an order by hand -----
function itemOptions(sel) {
  const opts = [];
  for (const p of C().products) {
    for (const [c, n] of Object.entries(p.colors)) {
      const v = `${p.id}|${c}`;
      opts.push(`<option value="${esc(v)}"${v === sel ? " selected" : ""}${n <= 0 ? " disabled" : ""}>${esc(p.id)} · ${esc(p.name)} – ${esc(c)} · ${esc(money(shop.variantPrice(p, c)))} (${n} left)${shop.isActive(p) ? "" : " [hidden]"}</option>`);
    }
  }
  return `<option value="">Choose a product…</option>` + opts.join("");
}
async function orderForm(req, v = {}, err) {
  const items = v.items?.length ? v.items : [{}];
  const row = (it, i) => `<div class="row ${i === 0 ? "row-tpl" : ""}">
    <select name="item" class="grow">${itemOptions(it.key)}</select>
    <input name="qty" type="number" min="1" value="${esc(it.qty || 1)}" data-default="1" class="w80" title="Quantity">
    <input name="price" type="number" min="0" step="0.01" value="${esc(it.price || "")}" placeholder="Price (default)" class="w140" title="Unit price – leave empty for the catalog price">
    <button type="button" class="btn ghost" data-del-row>✕</button></div>`;
  const pmOpts = ["bank_transfer", "cod"].map((m) => `<option value="${m}"${v.payment_method === m ? " selected" : ""}>${PM[m]}</option>`).join("");
  const stOpts = [["awaiting_payment", "Waiting for payment"], ["paid", "Already paid"], ["cod_confirmed", "Confirmed (cash on delivery)"]]
    .map(([k, l]) => `<option value="${k}"${v.status === k ? " selected" : ""}>${l}</option>`).join("");
  return page(req, "New order", "orders", `
  <div class="head"><h1>New order</h1><a class="btn" href="/admin/orders">Cancel</a></div>
  ${err ? `<div class="flash err">${esc(err)}</div>` : ""}
  <form method="post" action="/admin/orders/new" class="grid2">
    <div class="card"><h2>Customer</h2>
      <label>Customer's WhatsApp number <span class="muted">(with country code)</span><input name="wa_id" required ${V.PHONE_ATTRS} value="${esc(v.wa_id || "")}"></label>
      <label>Name<input name="name" required maxlength="80" value="${esc(v.name || "")}"></label>
      <label>Address<input name="address" required minlength="5" maxlength="250" value="${esc(v.address || "")}"></label>
      <label>City<input name="city" required maxlength="60" value="${esc(v.city || "")}"></label>
      <label>Other phone <span class="muted">(optional, with country code)</span><input name="phone" ${V.PHONE_ATTRS.replace(' autocomplete="tel"', "")} value="${esc(v.phone || "")}"></label>
    </div>
    <div class="card"><h2>Items</h2>
      <div class="rows" id="items">${items.map(row).join("")}</div>
      <button type="button" class="btn ghost" data-add-row="items">+ Add item</button>
      <p class="muted sm">Stock is reserved as soon as the order is saved, and goes back if the order is cancelled.</p>
      <h2>Payment & delivery</h2>
      <label>Payment method<select name="payment_method">${pmOpts}</select></label>
      <label>Status<select name="status">${stOpts}</select></label>
      <label>Delivery fee <span class="muted">(leave empty to work it out from the city)</span><input name="delivery_fee" type="number" min="0" step="0.01" value="${esc(v.delivery_fee ?? "")}"></label>
      <label class="check"><input type="checkbox" name="notify" value="1"${v.notify ? " checked" : ""}> Send the invoice and payment details to the customer on WhatsApp <span class="muted">(only works if they messaged in the last 24 hours)</span></label>
      <label>Staff note (only you see this)<input name="staff_note" value="${esc(v.staff_note || "")}"></label>
      <button class="btn primary wide">Create order</button>
    </div>
  </form>`);
}
router.get("/orders/new", async (req, res) => {
  const v = {};
  if (req.query.wa) {
    const s = await shop.getSession(shop.normalizePhone(req.query.wa));
    Object.assign(v, { wa_id: s.wa_id, name: s.customer?.name || s.profile_name || "", address: s.customer?.address || "", city: s.customer?.city || "", phone: s.customer?.phone || "" });
    v.items = (s.cart || []).map((i) => ({ key: `${i.product_id}|${i.color}`, qty: i.qty }));
  }
  res.send(await orderForm(req, v));
});
router.post("/orders/new", async (req, res) => {
  const b = req.body;
  const keys = arr(b.item), qtys = arr(b.qty), prices = arr(b.price);
  const items = keys.map((k, i) => ({ key: k, qty: qtys[i], price: prices[i] })).filter((x) => x.key);
  const v = { ...b, items };
  const c = V.all({
    wa_id: V.phone(b.wa_id, { label: "Customer's WhatsApp number", required: true }),
    name: V.text(b.name, { label: "Name", required: true, max: 80 }),
    address: V.text(b.address, { label: "Address", required: true, min: 5, max: 250 }),
    city: V.text(b.city, { label: "City", required: true, max: 60 }),
    phone: V.phone(b.phone, { label: "Other phone" }),
    delivery_fee: V.num(b.delivery_fee, { label: "Delivery fee", def: "", max: 10000000 }),
  });
  if (c.error) return res.status(400).send(await orderForm(req, v, c.error));
  if (!items.length) return res.status(400).send(await orderForm(req, v, "Add at least one product."));
  for (const x of items) {
    const q = V.num(x.qty, { label: "Quantity", required: true, min: 1, max: 1000, int: true }); if (q.error) return res.status(400).send(await orderForm(req, v, q.error));
    const pr = V.num(x.price, { label: "Price", def: "", max: 100000000 }); if (pr.error) return res.status(400).send(await orderForm(req, v, pr.error));
  }
  b.wa_id = c.values.wa_id; b.phone = c.values.phone;
  const r = await shop.createOrder({
    wa_id: b.wa_id,
    customer: Object.fromEntries(["name", "address", "city", "phone"].map((k) => [k, String(b[k] || "").trim()]).filter(([, x]) => x)),
    items: items.map((x) => { const [product_id, color] = x.key.split("|"); return { product_id, color, qty: x.qty, unit_price: x.price }; }),
    payment_method: b.payment_method === "cod" ? "cod" : "bank_transfer",
    status: ["awaiting_payment", "paid", "cod_confirmed"].includes(b.status) ? b.status : undefined,
    delivery_fee: b.delivery_fee,
    notify: !!b.notify,
    created_by: req.user.username,
  });
  if (r.error) return res.status(400).send(await orderForm(req, v, r.error));
  if (b.staff_note) { r.order.staff_note = String(b.staff_note); await shop.saveOrder(r.order); }
  back(res, `/orders/${r.order.id}`, `Order ${r.order.id} created and stock updated.${b.notify ? (r.invoice_sent ? " Invoice sent to the customer." : " Couldn't send the invoice on WhatsApp (the customer hasn't messaged in 24 hours).") : ""}`);
});

router.get("/orders/:id", async (req, res) => {
  const o = await shop.getOrder(req.params.id);
  if (!o) return back(res, "/orders", `Order ${req.params.id} not found`, true);
  const opts = Object.entries(shop.STATUS_TEXT).map(([k, l]) => `<option value="${k}"${k === o.status ? " selected" : ""}>${l}</option>`).join("");
  const quick = {
    awaiting_payment: [["paid", "✅ Mark as paid"]],
    slip_received: [["paid", "✅ Payment OK – mark paid"], ["awaiting_payment", "Slip not OK – ask again"]],
    paid: [["shipped", "🚚 Mark shipped"]],
    cod_pending: [["cod_confirmed", "📞 Confirmed by phone"], ["cancelled", "❌ Cancel (not confirmed)"]],
    cod_confirmed: [["shipped", "🚚 Mark shipped"]],
    shipped: [["delivered", "📦 Mark delivered"]],
  }[o.status] || [];
  res.send(await page(req, o.id, "orders", `
  <div class="head"><h1>${esc(o.id)} ${statusPill(o.status)}</h1><div><a class="btn" href="/admin/orders/${esc(o.id)}/invoice.pdf" target="_blank">Invoice PDF</a> <a class="btn" href="/admin/orders">← All orders</a></div></div>
  <div class="grid2">
    <div>
      <div class="card"><h2>Items</h2><table>
        ${o.items.map((i) => `<tr><td>${i.qty} × ${esc(i.name)} <span class="muted">(${esc(i.color)})</span><div class="muted sm">${esc(i.product_id)}</div></td><td class="num">${esc(money(i.unit_price))}</td><td class="num">${esc(money(i.line_total))}</td></tr>`).join("")}
        <tr><td colspan="2">Subtotal</td><td class="num">${esc(money(o.subtotal))}</td></tr>
        <tr><td colspan="2">Delivery</td><td class="num">${esc(money(o.delivery_fee))}</td></tr>
        <tr class="total"><td colspan="2">Total · ${esc(PM[o.payment_method] || o.payment_method)}</td><td class="num">${esc(money(o.total))}</td></tr></table></div>
      ${o.has_slip ? `<div class="card"><h2>Payment slip</h2><a href="/admin/orders/${esc(o.id)}/slip" target="_blank"><img class="slip" src="/admin/orders/${esc(o.id)}/slip" alt="slip"></a></div>` : ""}
      <div class="card"><h2>History</h2><ul class="timeline">${o.history.map((h) => `<li>${statusPill(h.status)} <span class="muted sm">${esc(when(h.at))}${h.by ? " · by " + esc(h.by) : ""}</span>${h.note ? `<div class="sm">${esc(h.note)}</div>` : ""}</li>`).join("")}</ul>
        ${o.source ? `<p class="muted sm">Came from ad: ${esc(o.source.headline || o.source.ad_id)}</p>` : ""}</div>
    </div>
    <div>
      <div class="card"><h2>Update status</h2>
        ${quick.map(([st, l]) => `<form method="post" action="/admin/orders/${esc(o.id)}/status" class="inline">
          <input type="hidden" name="status" value="${st}">${st === "shipped" ? `<input name="note" placeholder="Tracking number (optional)" class="grow">` : ""}<button class="btn primary">${l}</button></form>`).join("")}
        <form method="post" action="/admin/orders/${esc(o.id)}/status" class="stack">
          <label>Status<select name="status">${opts}</select></label>
          <label>Tracking number / note<input name="note" value="${esc(o.tracking || "")}"></label>
          <button class="btn">Save status</button>
          <p class="muted sm">The customer gets a WhatsApp message for Paid, Confirmed, Shipped, Delivered and Cancelled. Cancelling puts the stock back.</p>
        </form>
        ${o.last_notice !== undefined ? `<p class="sm">Last update reached the customer as: <b>${o.last_notice === "text" ? "normal message" : o.last_notice === "template" ? "template (after 24h)" : "⚠️ not delivered"}</b></p>` : ""}
      </div>
      <div class="card"><h2>Customer</h2>
        <form method="post" action="/admin/orders/${esc(o.id)}/edit" class="stack">
          <p><a href="/admin/customers/${esc(o.wa_id)}">+${esc(o.wa_id)} → open chat</a></p>
          <label>Name<input name="name" value="${esc(o.customer?.name || "")}"></label>
          <label>Address<input name="address" value="${esc(o.customer?.address || "")}"></label>
          <label>City<input name="city" value="${esc(o.customer?.city || "")}"></label>
          <label>Other phone<input name="phone" value="${esc(o.customer?.phone || "")}"></label>
          <label>Staff note (only you see this)<textarea name="staff_note" rows="2">${esc(o.staff_note || "")}</textarea></label>
          <button class="btn">Save details</button></form></div>
    </div>
  </div>`));
});
router.post("/orders/:id/status", async (req, res) => {
  if (!shop.STATUS_TEXT[req.body.status]) return back(res, `/orders/${req.params.id}`, "Unknown status", true);
  const r = await shop.setOrderStatus(req.params.id, req.body.status, String(req.body.note || "").trim() || undefined, req.user.name);
  if (r.error) return back(res, `/orders/${req.params.id}`, r.error, true);
  const how = r.sent_as === "text" ? " Customer notified on WhatsApp." : r.sent_as === "template" ? " Customer notified with a template message." : r.sent_as === false ? " ⚠️ The WhatsApp message to the customer was not delivered." : "";
  back(res, `/orders/${r.order.id}`, `Status changed to "${shop.STATUS_TEXT[req.body.status]}".${how}`);
});
router.post("/orders/:id/edit", async (req, res) => {
  const o = await shop.getOrder(req.params.id);
  if (!o) return back(res, "/orders", "Order not found", true);
  for (const k of ["name", "address", "city", "phone"]) o.customer[k] = String(req.body[k] || "").trim();
  o.staff_note = String(req.body.staff_note || "");
  (o.history ||= []).push({ status: o.status, at: new Date().toISOString(), note: "details edited", by: req.user.name });
  await shop.saveOrder(o);
  back(res, `/orders/${o.id}`, "Saved.");
});
router.get("/orders/:id/slip", async (req, res) => {
  const img = await store.get("slip:" + String(req.params.id).toUpperCase());
  if (!img) return res.status(404).send("No slip");
  res.set("Content-Type", img.mime).send(Buffer.from(img.data, "base64"));
});
router.get("/orders/:id/invoice.pdf", async (req, res) => {
  const o = await shop.getOrder(req.params.id);
  if (!o) return res.status(404).send("Not found");
  res.set("Content-Type", "application/pdf").set("Content-Disposition", `inline; filename="Invoice-${o.id}.pdf"`).send(await buildInvoice(o, S()));
});

// =====================================================================
// PRODUCTS
// =====================================================================
router.get("/products.csv", async (_req, res) => {
  const rows = [];
  for (const p of C().products) for (const [c, n] of Object.entries(p.colors)) rows.push([p.id, p.name, shop.catName(p.category), c, n, shop.variantPrice(p, c), shop.isActive(p) ? "Shown" : "Hidden"]);
  sendCsv(res, `stock-${colomboDay(Date.now())}.csv`, ["Code", "Product", "Category", "Variant", "Stock", "Price", "Visible"], rows);
});
router.get("/products", async (req, res) => {
  const P = C().products;
  const t = [
    ["all", "All", () => true],
    ...C().categories.filter((c) => !c.parent).map((c) => [c.id, c.name, (p) => shop.catFamily(c.id).includes(p.category)]),
    ["low", "Low stock", (p) => Object.values(p.colors).some((n) => n > 0 && n <= lowAt())],
    ["out", "Out of stock", (p) => Object.values(p.colors).some((n) => n <= 0)],
    ["hidden", "Hidden", (p) => !shop.isActive(p)],
  ];
  const tab = t.find((x) => x[0] === req.query.tab) || t[0];
  const term = String(req.query.q || "").trim().toLowerCase();
  let list = P.filter(tab[2]);
  if (term) list = list.filter((p) => [p.id, p.name, p.description, ...Object.keys(p.colors)].join(" ").toLowerCase().includes(term));
  const psort = String(req.query.sort || "");
  const stockOf = (p) => Object.values(p.colors).reduce((a, n) => a + Math.max(0, n), 0);
  const pby = { price_hi: (a, b) => b.price - a.price, price_lo: (a, b) => a.price - b.price, stock_lo: (a, b) => stockOf(a) - stockOf(b), name: (a, b) => a.name.localeCompare(b.name) }[psort];
  if (pby) list = [...list].sort(pby);
  const edit = can(req.user, "/products/x");
  const plink = (p, inner) => (edit ? `<a href="/admin/products/${esc(p.id)}">${inner}</a>` : inner);
  const rows = list.map((p) => `<tr>
    <td>${plink(p, p.image ? `<img class="thumb" src="/s/${esc(tenant.current().slug)}/products/${esc(p.image)}${p.image_v ? "?v=" + p.image_v : ""}" alt="">` : `<div class="thumb none">no photo</div>`)}</td>
    <td>${plink(p, `<b>${esc(p.name)}</b>`)} ${shop.isActive(p) ? "" : `<span class="pill">Hidden</span>`}<div class="muted sm">${esc(p.id)} · ${esc(shop.catName(p.category))}</div></td>
    <td class="num"><b>${esc(money(p.price))}</b></td>
    <td><form method="post" action="/admin/products/${esc(p.id)}/stock" class="stock">
      ${Object.entries(p.colors).map(([c, n]) => `<label class="sk ${n <= 0 ? "out" : n <= lowAt() ? "low" : ""}">${esc(c)}<input type="number" min="0" name="s:${esc(c)}" value="${n}"></label>`).join("")}
      <button class="btn sm">Save</button></form></td></tr>`).join("");
  res.send(await page(req, "Products", "products", `
  <div class="head"><h1>Product catalog</h1>${edit ? `<div><a class="btn" href="/admin/products.csv">⬇ Stock list (Excel)</a> <a class="btn" href="/admin/products/categories">Categories</a> <a class="btn primary" href="/admin/products/new">+ Add product</a></div>` : ""}</div>
  ${tabs("/admin/products", tab[0], t.map(([id, l, f]) => [id, l, P.filter(f).length]))}
  <form class="search" method="get"><input type="hidden" name="tab" value="${esc(tab[0])}"><input name="q" value="${esc(req.query.q || "")}" placeholder="Search name, code, colour or size">${sel("sort", psort, [["", "Catalog order"], ["name", "Name A–Z"], ["price_lo", "Price: low to high"], ["price_hi", "Price: high to low"], ["stock_lo", "Least stock first"]])}<button class="btn">Search</button></form>
  <div class="card table-wrap"><table class="ml ml-products"><tr><th></th><th>Product</th><th class="num">Price</th><th>Stock by variant <span class="muted sm">(orange = ${lowAt()} or less)</span></th></tr>
  ${rows || `<tr><td colspan="4" class="empty">No products here.</td></tr>`}</table></div>
  <p class="muted sm">Hidden products are not shown to customers and the chatbot doesn't offer them.</p>`));
});
router.post("/products/:id/stock", async (req, res) => {
  const p = shop.findProduct(req.params.id);
  if (!p) return back(res, "/products", "Product not found", true);
  for (const [k, v] of Object.entries(req.body)) if (k.startsWith("s:") && k.slice(2) in p.colors) p.colors[k.slice(2)] = Math.max(0, Math.floor(Number(v) || 0));
  await shop.saveCatalog();
  const ref = req.get("referer") || "";
  const tab = (ref.match(/[?&]tab=([^&]+)/) || [])[1];
  back(res, `/products${tab ? "?tab=" + tab : ""}`, `Stock saved for ${p.name}.`);
});

function catOptions(cur, { none } = {}) {
  const cats = C().categories;
  const tops = cats.filter((c) => !c.parent || !cats.some((x) => x.id === c.parent));
  const opt = (c, pre = "") => `<option value="${esc(c.id)}"${c.id === cur ? " selected" : ""}>${pre}${esc(c.name)}</option>`;
  return (none ? `<option value="">${esc(none)}</option>` : "") +
    tops.map((t) => opt(t) + cats.filter((c) => c.parent === t.id).map((c) => opt(c, "&nbsp;&nbsp;↳ ")).join("")).join("");
}
function productForm(p, isNew, err) {
  const variants = Object.entries(p.colors || {});
  if (!variants.length) variants.push(["", 0]);
  const opts = (p.options?.length ? p.options : variants[0][0] ? [{ name: "Colour", values: variants.map(([v]) => v) }] : [{ name: "", values: [] }]).slice(0, 3);
  while (opts.length < 3) opts.push({ name: "", values: [] });
  const vp = p.variant_prices || {};
  return `
  <div class="head"><h1>${isNew ? "Add product" : esc(p.name)}</h1><a class="btn" href="/admin/products">← Products</a></div>
  ${err ? `<div class="flash err">${esc(err)}</div>` : ""}
  <form method="post" enctype="multipart/form-data" action="/admin/products/${isNew ? "new" : esc(p.id)}" class="grid2">
    <div class="card"><h2>Details</h2>
      <label>Name<input name="name" required maxlength="100" value="${esc(p.name || "")}"></label>
      <div class="pair"><label>Product ID<input name="id" value="${esc(p.id || "")}" ${isNew ? `placeholder="Auto, e.g. LB-004"` : "readonly"} pattern="[A-Za-z0-9-]{2,20}"></label>
      <label>Price (Rs.)<input name="price" type="number" min="1" step="0.01" required value="${esc(p.price ?? "")}"></label></div>
      <div class="pair"><label>Category<select name="category" required>${catOptions(p.category)}</select></label>
      <label>Weight (kg) <span class="muted">(for delivery fees by weight)</span><input name="weight_kg" type="number" min="0" step="0.01" value="${esc(p.weight_kg ?? "")}" placeholder="e.g. 0.8"></label></div>
      <label>Description <span class="muted">(what customers are told)</span><textarea name="description" rows="3">${esc(p.description || "")}</textarea></label>
      <label>What it looks like <span class="muted">(helps the bot match customers' photos: shape, colour, material)</span><textarea name="look" rows="2">${esc(p.look || "")}</textarea></label>
      <label>Search words / ad keywords <span class="muted">(comma separated)</span><input name="ad_keywords" value="${esc((p.ad_keywords || []).join(", "))}"></label>
      <label>Facebook ad IDs <span class="muted">(comma separated, links an ad to this product)</span><input name="ad_ids" value="${esc((p.ad_ids || []).join(", "))}"></label>
      <label class="check"><input type="checkbox" name="active" value="1"${p.active === false ? "" : " checked"}> Visible to customers</label>
    </div>
    <div>
      <div class="card"><h2>Options</h2>
        <p class="muted sm">Up to 3, like Colour, Size or Model. Values separated by commas. Leave empty for a product with one version.</p>
        <div id="opts">${opts.map((o, i) => `<div class="pair"><label>Option ${i + 1}<input name="opt_name" value="${esc(o.name)}" placeholder="${["Colour", "Size", "Model"][i]}"></label><label>Values<input name="opt_values" value="${esc(o.values.join(", "))}" placeholder="${["Black, Brown", "S, M, L, XL", "Classic, Pro"][i]}"></label></div>`).join("")}</div>
        <button type="button" class="btn ghost" id="build-variants">↻ Make variants from options</button>
      </div>
      <div class="card"><h2>Variants, stock and price</h2>
        <p class="muted sm">Leave the price empty to use the main price.</p>
        <div class="rows" id="colors">${variants.map(([c, n], i) => `<div class="row ${i === 0 ? "row-tpl" : ""}"><input name="color_name" value="${esc(c)}" placeholder="e.g. Black / M" class="grow"><input name="color_stock" type="number" min="0" value="${esc(n)}" data-default="0" class="w100" title="In stock"><input name="variant_price" type="number" min="0" step="0.01" value="${esc(vp[c] ?? "")}" class="w100" placeholder="Price" title="Price for this variant"><button type="button" class="btn ghost" data-del-row>✕</button></div>`).join("")}</div>
        <button type="button" class="btn ghost" data-add-row="colors">+ Add variant</button>
      </div>
      <div class="card"><h2>Photo</h2>
        ${p.image ? `<img class="photo" src="/s/${esc(tenant.current().slug)}/products/${esc(p.image)}${p.image_v ? "?v=" + p.image_v : ""}" alt=""><label class="check"><input type="checkbox" name="remove_photo" value="1"> Remove photo</label>` : `<p class="muted">No photo yet.</p>`}
        <label>${p.image ? "Change photo" : "Upload photo"} <span class="muted">(JPG or PNG, up to 3 MB, square looks best)</span><input type="file" name="photo" accept="image/jpeg,image/png"></label>
      </div>
      <button class="btn primary wide">${isNew ? "Add product" : "Save changes"}</button>
    </div>
  </form>
  <script>
  document.getElementById("build-variants").addEventListener("click", () => {
    const names = [...document.querySelectorAll("[name=opt_name]")], vals = [...document.querySelectorAll("[name=opt_values]")];
    const opts = names.map((n, i) => ({ n: n.value.trim(), v: vals[i].value.split(",").map((x) => x.trim()).filter(Boolean) })).filter((o) => o.n && o.v.length);
    if (!opts.length) return;
    const combos = opts.reduce((acc, o) => acc.flatMap((a) => o.v.map((v) => [...a, v])), [[]]).map((a) => a.join(" / "));
    const box = document.getElementById("colors"), tpl = box.querySelector(".row");
    const old = {}; box.querySelectorAll(".row").forEach((r) => { const k = r.querySelector("[name=color_name]").value.trim(); if (k) old[k] = [r.querySelector("[name=color_stock]").value, r.querySelector("[name=variant_price]").value]; });
    const rows = combos.map((k, i) => { const r = tpl.cloneNode(true); r.classList.toggle("row-tpl", i === 0); r.querySelector("[name=color_name]").value = k; r.querySelector("[name=color_stock]").value = old[k]?.[0] ?? 0; r.querySelector("[name=variant_price]").value = old[k]?.[1] ?? ""; return r; });
    box.replaceChildren(...rows);
  });
  </script>
  ${isNew ? "" : `<form method="post" action="/admin/products/${esc(p.id)}/delete" data-confirm="Delete ${esc(p.name)}? Old orders keep their details. To only stop selling it, untick 'Visible to customers' instead." class="danger-zone"><button class="btn danger">Delete product</button></form>`}`;
}
router.get("/products/new", async (req, res) => {
  const opts = (S().product_options || []).map((o) => ({ name: o.name, values: [...o.values] }));
  res.send(await page(req, "Add product", "products", productForm({ category: req.query.cat || C().categories[0]?.id, colors: {}, options: opts.length ? opts : undefined }, true)));
});
router.get("/products/categories", async (req, res) => {
  const cats = C().categories;
  const ordered = cats.filter((c) => !c.parent).flatMap((t) => [t, ...cats.filter((c) => c.parent === t.id)]);
  for (const c of cats) if (!ordered.includes(c)) ordered.push(c);
  const parentSel = (c) => `<select name="parent" class="w200"><option value="">Main category</option>${cats.filter((x) => !x.parent && x.id !== c.id && !cats.some((y) => y.parent === c.id)).map((x) => `<option value="${esc(x.id)}"${x.id === c.parent ? " selected" : ""}>Under ${esc(x.name)}</option>`).join("")}</select>`;
  const rows = ordered.map((c) => {
    const n = C().products.filter((p) => p.category === c.id).length + cats.filter((x) => x.parent === c.id).length;
    return `<tr><td><form method="post" action="/admin/products/categories/${esc(c.id)}" class="inline">
      ${c.parent ? "↳ " : ""}<input name="name" value="${esc(c.name)}" required class="w200">${parentSel(c)}<input name="description" value="${esc(c.description || "")}" placeholder="Short description" class="grow"><button class="btn sm">Save</button></form></td>
      <td class="num">${n}</td><td>${n ? "" : `<form method="post" action="/admin/products/categories/${esc(c.id)}/delete" data-confirm="Delete this category?"><button class="btn ghost sm">Delete</button></form>`}</td></tr>`;
  }).join("");
  res.send(await page(req, "Categories", "products", `
  <div class="head"><h1>Categories</h1><a class="btn" href="/admin/products">← Products</a></div>
  <div class="card table-wrap"><table><tr><th>Name and description</th><th class="num">Products</th><th></th></tr>${rows}</table></div>
  <div class="card"><h2>Add a category</h2><form method="post" action="/admin/products/categories/new" class="inline">
    <input name="name" required placeholder="e.g. Sports shoes" class="w200"><select name="parent" class="w200"><option value="">Main category</option>${cats.filter((x) => !x.parent).map((x) => `<option value="${esc(x.id)}">Under ${esc(x.name)}</option>`).join("")}</select><input name="description" placeholder="Short description" class="grow"><button class="btn primary">Add</button></form></div>
  <p class="muted sm">Sub-categories sit one level under a main category. WhatsApp lists show up to 10 categories and 10 products per category.</p>`));
});
router.post("/products/categories/new", async (req, res) => {
  const name = String(req.body.name || "").trim();
  let id = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "category";
  while (C().categories.some((c) => c.id === id)) id += "-2";
  const parent = C().categories.some((c) => c.id === req.body.parent && !c.parent) ? req.body.parent : undefined;
  C().categories.push({ id, name, description: String(req.body.description || "").trim(), ...(parent ? { parent } : {}) });
  await shop.saveCatalog();
  back(res, "/products/categories", `Category "${name}" added.`);
});
router.post("/products/categories/:id", async (req, res) => {
  const c = C().categories.find((x) => x.id === req.params.id);
  if (!c) return back(res, "/products/categories", "Not found", true);
  c.name = String(req.body.name || c.name).trim();
  c.description = String(req.body.description || "").trim();
  const par = String(req.body.parent || "");
  const ok = par && par !== c.id && C().categories.some((x) => x.id === par && !x.parent) && !C().categories.some((x) => x.parent === c.id);
  if (ok) c.parent = par; else delete c.parent;
  await shop.saveCatalog();
  back(res, "/products/categories", "Saved.");
});
router.post("/products/categories/:id/delete", async (req, res) => {
  if (C().products.some((p) => p.category === req.params.id) || C().categories.some((c) => c.parent === req.params.id)) return back(res, "/products/categories", "Move or delete its products and sub-categories first.", true);
  C().categories = C().categories.filter((c) => c.id !== req.params.id);
  await shop.saveCatalog();
  back(res, "/products/categories", "Category deleted.");
});

const photoUpload = (req, res, next) =>
  upload.single("photo")(req, res, (e) => {
    if (e) req.uploadError = e.code === "LIMIT_FILE_SIZE" ? "The photo is bigger than 3 MB." : e.message;
    next();
  });
function nextId(category) {
  const prefix = (category || "P").split("-").map((w) => w[0]).join("").toUpperCase().slice(0, 3) || "P";
  let n = 1;
  while (shop.findProduct(`${prefix}-${String(n).padStart(3, "0")}`)) n++;
  return `${prefix}-${String(n).padStart(3, "0")}`;
}
function readProduct(b, p) {
  const names = arr(b.color_name), stocks = arr(b.color_stock), prices = arr(b.variant_price);
  const list = (v) => String(v || "").split(",").map((x) => x.trim()).filter(Boolean);
  // Options (Colour / Size / Model …)
  const optNames = arr(b.opt_name), optVals = arr(b.opt_values);
  const options = optNames.map((n, i) => ({ name: String(n || "").trim(), values: [...new Set(list(optVals[i]))] })).filter((o) => o.name && o.values.length).slice(0, 3);
  const typed = {}, typedPrice = {};
  names.forEach((c, i) => {
    c = String(c || "").trim();
    if (!c) return;
    typed[c] = Math.max(0, Math.floor(Number(stocks[i]) || 0));
    if (String(prices[i] ?? "").trim() !== "" && Number(prices[i]) >= 0) typedPrice[c] = Number(prices[i]);
  });
  let colors = typed;
  if (options.length) {
    // The variants are every combination of the options; stock and price carry over by name
    colors = {};
    for (const k of shop.combos(options)) colors[k] = typed[k] ?? 0;
  }
  const variant_prices = {};
  for (const k of Object.keys(colors)) if (typedPrice[k] != null && typedPrice[k] !== Number(b.price)) variant_prices[k] = typedPrice[k];
  const w = String(b.weight_kg ?? "").trim();
  Object.assign(p, {
    name: String(b.name || "").trim(),
    category: b.category,
    price: Number(b.price),
    weight_kg: w === "" ? undefined : Math.max(0, Number(w) || 0),
    description: String(b.description || "").trim(),
    look: String(b.look || "").trim(),
    ad_keywords: list(b.ad_keywords),
    ad_ids: list(b.ad_ids),
    options: options.length ? options : undefined,
    colors,
    variant_prices: Object.keys(variant_prices).length ? variant_prices : undefined,
    active: !!b.active,
  });
  if (!p.name) return "Name is required.";
  if (p.name.length > 100) return "Name can be at most 100 characters.";
  { const r = V.num(b.price, { label: "Price", required: true, min: 1, max: 100000000 }); if (r.error) return r.error; p.price = r.value; }
  { const r = V.num(b.weight_kg, { label: "Weight", def: "", max: 1000 }); if (r.error) return r.error; }
  for (const x of arr(b.color_stock)) { const r = V.num(x, { label: "Stock", def: 0, max: 100000, int: true }); if (r.error) return r.error; }
  for (const x of arr(b.variant_price)) { const r = V.num(x, { label: "Variant price", def: "", max: 100000000 }); if (r.error) return r.error; }
  if (!C().categories.some((c) => c.id === p.category)) return "Choose a category.";
  if (!Object.keys(colors).length) colors.Standard = typed.Standard ?? 0; // one-version product
  if (Object.keys(colors).length > 100) return "That's more than 100 variants. Use fewer option values.";
  return null;
}
async function savePhoto(req, p) {
  if (req.body.remove_photo && !req.file) { if (p.image) await store.del("img:" + p.image); p.image = null; }
  if (!req.file) return null;
  const ext = { "image/jpeg": "jpg", "image/png": "png" }[req.file.mimetype];
  if (!ext) return "Photo must be a JPG or PNG (WhatsApp doesn't show other formats).";
  if (p.image && p.image !== `${p.id}.${ext}`) await store.del("img:" + p.image);
  p.image = `${p.id}.${ext}`;
  p.image_v = Date.now().toString(36);
  await store.set("img:" + p.image, { mime: req.file.mimetype, data: req.file.buffer.toString("base64") });
  return null;
}
router.post("/products/new", photoUpload, async (req, res) => {
  const maxP = plans.limit("products");
  if (C().products.length >= maxP) return back(res, "/products", `Your plan allows ${maxP} products. Delete one or upgrade to add more.`, true);
  const p = {};
  let err = req.uploadError || readProduct(req.body, p);
  let id = String(req.body.id || "").trim().toUpperCase() || nextId(p.category);
  if (!err && !/^[A-Z0-9-]{2,20}$/.test(id)) err = "Product ID can only have letters, numbers and dashes.";
  if (!err && shop.findProduct(id)) err = `ID ${id} is already used.`;
  p.id = id;
  if (!err) err = await savePhoto(req, p);
  if (err) return res.status(400).send(await page(req, "Add product", "products", productForm(p, true, err)));
  C().products.push(p);
  await shop.saveCatalog();
  back(res, `/products/${p.id}`, `${p.name} added. The chatbot can sell it now.`);
});
router.get("/products/:id", async (req, res) => {
  const p = shop.findProduct(req.params.id);
  if (!p) return back(res, "/products", "Product not found", true);
  res.send(await page(req, p.name, "products", productForm(p, false)));
});
router.post("/products/:id", photoUpload, async (req, res) => {
  const p = shop.findProduct(req.params.id);
  if (!p) return back(res, "/products", "Product not found", true);
  const draft = JSON.parse(JSON.stringify(p));
  const err = req.uploadError || readProduct(req.body, draft) || (await savePhoto(req, draft));
  if (err) return res.status(400).send(await page(req, p.name, "products", productForm(draft, false, err)));
  Object.assign(p, draft);
  await shop.saveCatalog();
  back(res, `/products/${p.id}`, "Saved.");
});
router.post("/products/:id/delete", async (req, res) => {
  const p = shop.findProduct(req.params.id);
  if (!p) return back(res, "/products", "Product not found", true);
  C().products = C().products.filter((x) => x !== p);
  if (p.image) await store.del("img:" + p.image);
  await shop.saveCatalog();
  back(res, "/products", `${p.name} deleted.`);
});

// =====================================================================
// CUSTOMERS
// =====================================================================
async function customerList() {
  const sessions = await store.list("session:");
  const orders = await shop.listOrders();
  const map = new Map();
  for (const s of sessions) map.set(s.wa_id, { wa_id: s.wa_id, s, orders: [] });
  for (const o of orders) {
    if (!map.has(o.wa_id)) map.set(o.wa_id, { wa_id: o.wa_id, s: null, orders: [] });
    map.get(o.wa_id).orders.push(o);
  }
  return [...map.values()].map((c) => {
    const s = c.s || {};
    const spent = c.orders.filter((o) => !["cancelled", "awaiting_payment"].includes(o.status)).reduce((a, o) => a + o.total, 0);
    return {
      ...c,
      name: s.customer?.name || c.orders[0]?.customer?.name || s.profile_name || "",
      city: s.customer?.city || c.orders[0]?.customer?.city || "",
      last: s.last_customer_at || s.updated_at || c.orders[0]?.created_at,
      waiting: !!c.s && shop.handoffActive({ ...s }),
      cart: (s.cart || []).length,
      spent,
      owner: shop.owners.includes(c.wa_id),
    };
  }).sort((a, b) => (Date.parse(b.last || 0) || 0) - (Date.parse(a.last || 0) || 0));
}
const CUST_TABS = [
  ["all", "All", () => true],
  ["waiting", "Waiting for staff", (c) => c.waiting],
  ["cart", "Has items in cart", (c) => c.cart > 0],
  ["buyers", "Ordered", (c) => c.orders.length > 0],
  ["repeat", "Ordered 2+ times", (c) => c.orders.filter((o) => o.status !== "cancelled").length >= 2],
  ["never", "Never ordered", (c) => !c.orders.length],
];
const CUST_SORTS = [["active", "Last active"], ["spent", "Most spent"], ["orders", "Most orders"], ["name", "Name A–Z"]];
function customerFilters(query, all) {
  const tab = CUST_TABS.find((x) => x[0] === query.tab) || CUST_TABS[0];
  const term = String(query.q || "").trim().toLowerCase().replace(/^\+/, "");
  const digits = term.replace(/\D/g, "").replace(/^0/, "");
  const city = String(query.city || "").trim().toLowerCase();
  const sort = String(query.sort || "active");
  let base = all;
  if (term) base = base.filter((c) => [c.wa_id, c.name, c.city].join(" ").toLowerCase().includes(term) || (digits.length >= 4 && c.wa_id.includes(digits)));
  if (city) base = base.filter((c) => String(c.city || "").toLowerCase().includes(city));
  const by = { spent: (a, b) => b.spent - a.spent, orders: (a, b) => b.orders.length - a.orders.length, name: (a, b) => String(a.name || "~").localeCompare(String(b.name || "~")) }[sort];
  if (by) base = [...base].sort(by);
  return { tab, term, city, sort, base, list: base.filter(tab[2]) };
}
router.get("/customers", async (req, res) => {
  const all = await customerList();
  const { tab, term, city, sort, base, list } = customerFilters(req.query, all);
  const qs = (extra) => { const o = { q: req.query.q || "", city: req.query.city || "", sort: sort === "active" ? "" : sort, tab: tab[0], ...extra }; for (const k of Object.keys(o)) if (!o[k]) delete o[k]; return q(o); };
  const rows = list.map((c) => `<tr class="click" onclick="location='/admin/customers/${esc(c.wa_id)}'">
    <td><a href="/admin/customers/${esc(c.wa_id)}"><b>${esc(c.name || "+" + c.wa_id)}</b></a>${c.owner ? ` <span class="pill">Owner</span>` : ""}${c.waiting ? ` <span class="pill st-slip_received">Waiting for staff</span>` : ""}<div class="muted sm">+${esc(c.wa_id)}${c.city ? " · " + esc(c.city) : ""}</div></td>
    <td class="sm">${esc((c.s?.history?.filter((h) => h.role === "user").at(-1)?.parts[0].text || "").slice(0, 80))}</td>
    <td class="sm muted">${esc(ago(c.last))}</td>
    <td class="num">${c.orders.length}${c.cart ? `<div class="muted sm">🛒 ${c.cart} in cart</div>` : ""}</td>
    <td class="num">${c.spent ? esc(money(c.spent)) : "–"}</td></tr>`).join("");
  res.send(await page(req, "Customers", "customers", `
  <div class="head"><h1>Customers</h1>${can(req.user, "/customers.csv") ? `<a class="btn" href="/admin/customers.csv?${esc(qs({}))}">⬇ Export to Excel</a>` : ""}</div>
  <form class="filters card" method="get"><input type="hidden" name="tab" value="${esc(tab[0])}">
    <div class="frow"><input name="q" value="${esc(req.query.q || "")}" placeholder="Search name or number" autocomplete="off"><input name="city" value="${esc(req.query.city || "")}" placeholder="City" class="city">${sel("sort", sort, CUST_SORTS)}<button class="btn primary">Search</button>${term || city ? `<a class="btn link" href="/admin/customers?tab=${esc(tab[0])}">Clear</a>` : ""}</div>
  </form>
  ${tabs("/admin/customers?" + qs({ tab: "" }), tab[0], CUST_TABS.map(([id, l, fn]) => [id, l, base.filter(fn).length]))}
  <p class="muted sm resultline">${list.length} customer${list.length === 1 ? "" : "s"}</p>
  <div class="card table-wrap"><table class="ml ml-customers"><tr><th>Customer</th><th>Last message</th><th>Active</th><th class="num">Orders</th><th class="num">Spent</th></tr>
  ${rows || `<tr><td colspan="5" class="empty">No customers here.</td></tr>`}</table></div>`));
});
router.get("/customers.csv", async (req, res) => {
  const { list } = customerFilters(req.query, await customerList());
  sendCsv(res, `customers-${colomboDay(Date.now())}.csv`,
    ["Name", "WhatsApp", "City", "Orders", "Spent", "Last order", "Last active", "Reminders"],
    list.map((c) => [c.name, "+" + c.wa_id, c.city, c.orders.length, c.spent, plainDate(c.orders[0]?.created_at), plainDate(c.last), c.s?.no_followups ? "Off" : "On"]));
});
router.get("/customers/:wa", async (req, res) => {
  const wa = shop.normalizePhone(req.params.wa);
  const s = await shop.getSession(wa);
  const waiting = shop.handoffActive({ ...s });
  const orders = (await shop.listOrders()).filter((o) => o.wa_id === wa);
  const open = await templates.windowOpen(wa);
  const chat = (s.history || []).map((h) => `<div class="msg ${h.role === "user" ? "in" : "out"}">${esc(h.parts?.[0]?.text || "").replace(/\n/g, "<br>")}</div>`).join("");
  const cart = (s.cart || []).map((i) => { const p = shop.findProduct(i.product_id); return `<li>${i.qty} × ${esc(p?.name || i.product_id)} (${esc(i.color)})</li>`; }).join("");
  res.send(await page(req, s.customer?.name || "+" + wa, "customers", `
  <div class="head"><h1>${esc(s.customer?.name || s.profile_name || "+" + wa)} ${waiting ? `<span class="pill st-slip_received">Waiting for staff</span>` : s.paused ? "" : `<span class="pill st-paid">Bot is replying</span>`}</h1><a class="btn" href="/admin/customers">← Customers</a></div>
  <div class="grid2">
    <div class="card"><h2>Chat</h2>
      <p class="muted sm">The bot remembers the last messages of each chat. ${open ? "The customer wrote in the last 24 hours, so you can reply." : "⚠️ No message from the customer in the last 24 hours: WhatsApp only delivers order-update templates now, not free text."}</p>
      <div class="chat">${chat || `<p class="muted">No messages yet.</p>`}</div>
      <form method="post" action="/admin/customers/${esc(wa)}/reply" class="stack"><textarea name="text" rows="2" required placeholder="Reply as the shop…"></textarea>
        <button class="btn primary">Send on WhatsApp</button><p class="muted sm">When you reply, the bot pauses in this chat so you can talk. It starts again when you press Resume${Number(process.env.HANDOFF_TIMEOUT_MIN ?? 30) > 0 ? ` or after ${process.env.HANDOFF_TIMEOUT_MIN || 30} min without a staff reply` : ""}.</p></form>
    </div>
    <div>
      <div class="card"><h2>Controls</h2>
        ${waiting ? `<p><b>Why:</b> ${esc(s.handoff_reason || "")} <span class="muted sm">(${esc(ago(s.paused_at))})</span></p>` : ""}
        <form method="post" action="/admin/customers/${esc(wa)}/${waiting ? "resume" : "pause"}" class="inline"><button class="btn ${waiting ? "primary" : ""}">${waiting ? "▶ Resume bot" : "⏸ Pause bot (I'll reply myself)"}</button></form>
        <form method="post" action="/admin/customers/${esc(wa)}/followups" class="inline"><button class="btn">${s.no_followups ? "Turn reminders on" : "Turn reminders off"}</button></form>
        <a class="btn" href="/admin/orders/new?wa=${esc(wa)}">+ New order</a>
        <p class="muted sm">Reminders: ${s.no_followups ? "off" : "on"} (payment and cart reminders).</p>
      </div>
      <div class="card"><h2>Details</h2>
        <p>WhatsApp: <b>+${esc(wa)}</b>${s.profile_name ? ` · ${esc(s.profile_name)}` : ""}</p>
        ${s.customer?.address ? `<p>${esc(s.customer.name || "")}<br>${esc(s.customer.address)}, ${esc(s.customer.city || "")}${s.customer.phone ? "<br>☎ " + esc(s.customer.phone) : ""}</p>` : `<p class="muted">No delivery details yet.</p>`}
        ${s.referral ? `<p class="muted sm">Came from ad: ${esc(s.referral.headline || s.referral.source_id)}</p>` : ""}
        ${cart ? `<h3>Cart</h3><ul>${cart}</ul>` : ""}
      </div>
      <div class="card"><h2>Orders</h2>${orders.length ? `<table>${orders.map((o) => `<tr><td><a href="/admin/orders/${esc(o.id)}">${esc(o.id)}</a><div class="muted sm">${esc(when(o.created_at))}</div></td><td class="num">${esc(money(o.total))}</td><td>${statusPill(o.status)}</td></tr>`).join("")}</table>` : `<p class="muted">No orders yet.</p>`}</div>
      ${can(req.user, "/customers/x/reset") ? "" : "<!--"}<form method="post" action="/admin/customers/${esc(wa)}/reset" data-confirm="Clear this chat's memory, cart and delivery details? Orders are kept." class="danger-zone"><button class="btn ghost sm">Clear chat memory</button></form>${can(req.user, "/customers/x/reset") ? "" : "-->"}
    </div>
  </div>`));
});
router.post("/customers/:wa/reply", async (req, res) => {
  const wa = shop.normalizePhone(req.params.wa), text = String(req.body.text || "").trim();
  if (!text) return back(res, `/customers/${wa}`, "Write a message first", true);
  const ok = await shop.staffReply(wa, text);
  back(res, `/customers/${wa}`, ok ? "Sent. The bot is paused in this chat." : "Not delivered. WhatsApp only allows free messages within 24 hours of the customer's last message.", !ok);
});
router.post("/customers/:wa/pause", async (req, res) => {
  await shop.pauseChat(shop.normalizePhone(req.params.wa), "paused by staff");
  back(res, `/customers/${req.params.wa}`, "Bot paused in this chat.");
});
router.post("/customers/:wa/resume", async (req, res) => {
  await shop.resumeChat(shop.normalizePhone(req.params.wa));
  back(res, `/customers/${req.params.wa}`, "Bot is replying again.");
});
router.post("/customers/:wa/followups", async (req, res) => {
  const s = await shop.getSession(shop.normalizePhone(req.params.wa));
  s.no_followups = !s.no_followups;
  await shop.saveSession(s);
  back(res, `/customers/${s.wa_id}`, `Reminders ${s.no_followups ? "off" : "on"}.`);
});
router.post("/customers/:wa/reset", async (req, res) => {
  await shop.resetSession(shop.normalizePhone(req.params.wa));
  back(res, `/customers/${req.params.wa}`, "Chat memory cleared.");
});

// =====================================================================
// SETTINGS
// =====================================================================
async function planBody(req) {
  const t = tenant.current();
  const cur = plans.planOf(t);
  const used = await plans.aiUsed();
  const team = (await platform.membersOfShop(t.id)).length;
  const lim = (k) => plans.limit(k, t);
  const bar = (n, max) => `<div class="meter"><i style="width:${Math.min(100, Math.round((n / Math.max(1, max)) * 100))}%"></i></div><small class="muted">${n.toLocaleString()} of ${max.toLocaleString()}</small>`;
  const cols = Object.entries(plans.PLANS).map(([id, p]) => `<th class="${id === t.plan ? "cur" : ""}">${esc(p.name)}<br><small>${esc(money(p.price))} / month</small></th>`).join("");
  const frow = (k, label) => `<tr><td>${esc(label)}</td>${Object.values(plans.PLANS).map((p) => `<td>${p.features.includes(k) ? "✓" : "–"}</td>`).join("")}</tr>`;
  const lrow = (k, label) => `<tr><td>${esc(label)}</td>${Object.values(plans.PLANS).map((p) => `<td>${p.limits[k].toLocaleString()}</td>`).join("")}</tr>`;
  return `<div class="card"><h2>Your plan: ${esc(cur.name)}${t.status === "trial" ? ` (free trial${plans.trialDaysLeft(t) > 0 ? `, ${plans.trialDaysLeft(t)} days left` : ", ended"})` : ""}</h2>
    <div class="grid3"><div><b>AI replies this month</b>${bar(used, lim("ai_replies"))}</div>
    <div><b>Products</b>${bar(C().products.length, lim("products"))}</div>
    <div><b>Team logins</b>${bar(team, lim("team"))}</div></div>
    <p class="muted sm">When the AI replies run out, the bot tells customers the team will reply soon, and you get a WhatsApp alert. They reset on the 1st of each month.</p></div>
  <div class="card table-wrap"><h2>Plans</h2><table class="plans"><tr><th></th>${cols}</tr>
    ${frow("_core", "AI chat in Sinhala, Tamil and English, orders, invoices, slips, reminders, voice notes, chatbot rules").replace(/<td>–<\/td>/g, "<td>✓</td>")}
    ${Object.entries(plans.FEATURES).map(([k, l]) => frow(k, l)).join("")}
    ${lrow("products", "Products")}${lrow("team", "Team logins")}${lrow("ai_replies", "AI replies a month")}</table>
    <p class="muted">To change your plan, message Syeta Labs on WhatsApp or email contact@syetalabs.org. Card payments are coming soon.</p></div>`;
}
const SET_TABS = [["shop", "Shop"], ["delivery", "Delivery & payment"], ["policies", "Policies & trust"], ["chatbot", "Chatbot rules"], ["whatsapp", "WhatsApp"], ["team", "Team"], ["plan", "Plan"]];
const setTabsFor = (user) => SET_TABS.filter(([id]) => can(user, "/settings", "GET", { tab: id }));
const field = (label, name, value, extra = "") => `<label>${label}<input name="${name}" value="${esc(value ?? "")}" ${extra}></label>`;
const area = (label, name, value, rows = 4, ph = "") => `<label>${label}<textarea name="${name}" rows="${rows}" placeholder="${esc(ph)}">${esc(value ?? "")}</textarea></label>`;

router.get("/settings", async (req, res) => {
  const tab = SET_TABS.find((t) => t[0] === req.query.tab)?.[0] || "shop";
  if (tab === "team") return res.send(await page(req, "Team", "settings", `<div class="head"><h1>Settings</h1></div>${tabs("/admin/settings", tab, setTabsFor(req.user))}${await teamBody(req)}`));
  if (tab === "plan") return res.send(await page(req, "Plan", "settings", `<div class="head"><h1>Settings</h1></div>${tabs("/admin/settings", tab, setTabsFor(req.user))}${await planBody(req)}`));
  const s = S(), d = s.delivery, b = s.bank, pol = s.policies, bot = s.bot || {};
  const pm = shop.paymentMethods();
  let body = "";
  if (tab === "shop") body = `
    ${field("Shop name", "name", s.name, 'required minlength="2" maxlength="60"')}
    ${field("Tagline", "tagline", s.tagline)}
    ${field("What you sell <span class='muted'>(the bot introduces the shop with this, e.g. \"bag shop\")</span>", "business_type", bot.business_type)}
    <div class="pair">${field("Phone number for calls <span class='muted'>(with country code; the bot gives it to customers who want to call)</span>", "phone", s.phone ? V.prettyPhone(V.phone(s.phone).value || s.phone) : "", V.PHONE_ATTRS)}${field("Opening hours", "hours", s.hours)}</div>
    ${field("Address", "address", s.address)}
    ${field("Low stock warning at", "low_stock", s.low_stock ?? 3, 'type="number" min="0" max="1000" step="1" required')}`;
  if (tab === "delivery") body = `
    <h2>Delivery</h2>
    <div class="pair">${field("Colombo area fee (Rs.)", "colombo_fee", d.colombo_fee, 'type="number" min="0"')}${field("Outstation fee (Rs.)", "outstation_fee", d.outstation_fee, 'type="number" min="0"')}</div>
    <div class="pair">${field("Colombo delivery time", "days_colombo", d.days_colombo)}${field("Outstation delivery time", "days_outstation", d.days_outstation)}</div>
    ${field("Free delivery for orders over (Rs., 0 = never)", "free_over", d.free_over, 'type="number" min="0"')}
    ${area("Cities charged the Colombo fee <span class='muted'>(comma separated)</span>", "colombo_cities", (d.colombo_cities || []).join(", "), 3)}
    <label class="check"><input type="checkbox" name="mode_district" value="1"${d.mode === "district" ? " checked" : ""}> Different fee for some districts</label>
    <details class="fmore"${d.mode === "district" ? " open" : ""}><summary>District fees <span class="muted">(leave empty to use the Colombo or outstation fee)</span></summary>
      <div class="dgrid">${lk.NAMES.map((n) => `<label>${esc(n)}<input name="dist:${esc(n)}" type="number" min="0" value="${esc(d.districts?.[n] ?? "")}"></label>`).join("")}</div>
    </details>
    <div class="pair">${field("Extra per kg (Rs., 0 = off)", "per_kg", d.weight?.per_kg || 0, 'type="number" min="0"')}${field("Weight included in the fee (kg)", "included_kg", d.weight?.included_kg ?? 1, 'type="number" min="0" step="0.1"')}</div>
    <p class="muted sm">Weight fees use each product's weight. Example: 1 kg included and Rs. 100 per extra kg, a 2.4 kg order pays Rs. 200 extra.</p>
    <h2>Payment</h2>
    <label class="check"><input type="checkbox" name="pm_bank" value="1"${pm.includes("bank_transfer") ? " checked" : ""}> Bank transfer</label>
    <label class="check"><input type="checkbox" name="pm_cod" value="1"${pm.includes("cod") ? " checked" : ""}> Cash on delivery</label>
    ${field("Cash on delivery only up to (Rs., 0 = no limit)", "cod_max", s.cod_max, 'type="number" min="0"')}
    <label class="check"><input type="checkbox" name="cod_confirm" value="1"${s.cod_confirm !== false ? " checked" : ""}> Ask customers to confirm cash-on-delivery orders (reminder after a few hours, cancelled if never confirmed)</label>
    <div class="pair">${field("Bank", "bank", b.bank)}${field("Branch", "branch", b.branch)}</div>
    <div class="pair">${field("Account name", "account_name", b.account_name, 'maxlength="80"')}${field("Account number", "account_number", b.account_number, 'inputmode="numeric" pattern="[0-9\\s\\-]{6,24}" title="Digits only, 6 or more" maxlength="24"')}</div>
    <p class="muted sm">Bank name, account name and account number are needed when bank transfer is on.</p>
    ${field("Customers must pay within (hours)", "payment_deadline_hours", pol.payment_deadline_hours, 'type="number" min="1" max="168" step="1" required')}`;
  if (tab === "policies") {
    const tr = s.trust || {};
    const link = `${shop.publicUrl()}/s/${tenant.current().slug}`;
    body = `
    ${area("Returns and exchanges", "returns", pol.returns, 3)}
    ${area("Warranty", "warranty", pol.warranty, 3)}
    <h2>Trust profile</h2>
    <p class="muted">Shown on your public shop page, <a href="/s/${esc(tenant.current().slug)}" target="_blank">${esc(link)}</a>. The chatbot shares this link when a customer asks whether the shop is real or safe to buy from.</p>
    <div class="pair">${field("Registered business name", "legal_name", tr.legal_name)}${field("Business registration number (BR)", "br_number", tr.br_number)}</div>
    <div class="pair">${field("Selling since (year)", "since", tr.since, 'type="number" min="1950" max="2100"')}${field("Couriers you use", "couriers", tr.couriers, 'placeholder="e.g. Pronto, Domex"')}</div>
    <div class="pair">${field("Facebook page link", "facebook", tr.facebook)}${field("Instagram link", "instagram", tr.instagram)}</div>
    <div class="pair">${field("TikTok link", "tiktok", tr.tiktok)}${field("Website", "website", tr.website)}</div>
    ${area("Why customers can trust you", "about", tr.about, 3, "e.g. 2,000+ happy customers since 2021. Showroom in Nugegoda. Every bag is checked before dispatch.")}
    <label class="check"><input type="checkbox" name="show_page" value="1"${tr.show_page !== false ? " checked" : ""}> Show the public shop page</label>`;
  }
  if (tab === "chatbot") body = `
    <p class="muted">Write in plain words, in English or Sinhala. The chatbot reads this before every reply and follows it.</p>
    ${area("Personality and tone", "persona", bot.persona, 3, "e.g. Friendly and polite, like a helpful shop assistant. Call customers 'sir' or 'madam'. Use Singlish if the customer does.")}
    ${area("Rules the chatbot must follow", "rules", bot.rules, 7, "e.g.\n- Never give discounts. If they ask, say prices are already the best.\n- Orders after 4 PM are sent the next working day.\n- Always suggest a matching wallet with a work bag.\n- Don't promise delivery on Sundays or Poya days.")}
    ${area("Extra information and FAQ", "info", bot.info, 9, "e.g.\n- We have a showroom in Nugegoda, open 10 AM to 7 PM.\n- Christmas sale: 10% off all travel bags until 31 December.\n- Q: Do you do custom logos? A: Yes, for 20+ bags, 7 days.")}
    <p class="muted sm">Prices, stock, delivery and payment are taken from the other settings and the catalog automatically, so you don't need to write them here.</p>`;
  if (tab === "whatsapp") {
    const t = tenant.current();
    const k = t.keys;
    const ts = templates.status();
    const hook = `${shop.publicUrl() || "https://YOUR-SERVER"}/wa/${t.id}`;
    const ok = (v) => (v ? `<b class="green">saved</b>` : `<b class="amber">missing</b>`);
    const easy = meta.enabled();
    const viaEs = t.settings.connected_via === "embedded";
    body = `
    ${easy ? connectCard(t) : ""}
    <h2 style="margin-top:${easy ? 22 : 0}px">Gemini AI key and order alerts</h2>
    <form method="post" action="/admin/settings/connection" class="stack settings">
      <label>Gemini API key ${ok(k.geminiKey)} <span class="muted sm">${esc(secrets.mask(k.geminiKey))} (from <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener">aistudio.google.com/apikey</a>)</span><input name="gemini_key" type="password" autocomplete="new-password" data-lpignore="true" placeholder="${k.geminiKey ? "leave empty to keep the saved key" : "Paste your key (starts with AQ. or AIza)"}"></label>
      <label>WhatsApp numbers for order alerts <span class="muted">(with country code, separate several with commas; not the shop's own number)</span><input name="owner_numbers" inputmode="tel" placeholder="+94 77 123 4567, +94 71 765 4321" title="${V.PHONE_HINT}" value="${esc(t.owners.map(V.prettyPhone).join(", "))}"></label>
      <button class="btn primary">Save</button>
    </form>
    ${easy ? `<details class="card" style="margin-top:16px"><summary><b>Advanced: use your own Meta app instead</b> <span class="muted sm">(only for developers; skip this if you used Connect with Facebook)</span></summary>` : `<h2 style="margin-top:22px">WhatsApp connection</h2>`}
    <p class="muted sm">Use your own Meta app and a permanent (System User) token. Secrets are stored encrypted, and only the last 4 characters are shown.</p>
    <form method="post" action="/admin/settings/connection" class="stack settings">
      <div class="pair"><label>Phone Number ID<input name="phone_number_id" value="${esc(k.phoneId)}" inputmode="numeric" autocomplete="off" placeholder="from WhatsApp > API Setup"></label>
      <label>WhatsApp Business Account ID<input name="waba_id" value="${esc(k.wabaId)}" inputmode="numeric" autocomplete="off" placeholder="from WhatsApp > API Setup"></label></div>
      <label>Permanent access token ${ok(k.waToken)} <span class="muted sm">${esc(secrets.mask(k.waToken))}</span><input name="wa_token" type="password" autocomplete="new-password" data-lpignore="true" placeholder="${k.waToken ? "leave empty to keep the saved token" : "EAA..."}"></label>
      <label>App secret ${ok(k.appSecret)} <span class="muted sm">${esc(secrets.mask(k.appSecret))} (App settings > Basic; used to check messages really come from Meta)</span><input name="app_secret" type="password" autocomplete="new-password" data-lpignore="true" placeholder="${k.appSecret ? "leave empty to keep the saved secret" : ""}"></label>
      <button class="btn">Save WhatsApp connection</button>
    </form>
    ${viaEs ? "" : `<div class="card sm" style="margin-top:12px"><b>Paste these into your Meta app</b> (WhatsApp > Configuration > Webhook), then subscribe to <code>messages</code>:<br>
      Callback URL: <code>${esc(hook)}</code><br>Verify token: <code>${esc(k.verifyToken)}</code></div>`}
    ${easy ? "</details>" : ""}
    <form method="post" action="/admin/settings/test" class="inline" style="margin-top:12px"><button class="btn">Test connection</button> <span class="muted sm">checks the token and number, sends a test message to the first owner number, and makes one small Gemini call</span></form>
    <h2 style="margin-top:22px">Order update templates <span class="muted sm">(used when the customer hasn't written in 24 hours)</span></h2>
    ${ts.account ? "" : "<p><b>Not set up:</b> add your WhatsApp Business Account ID above.</p>"}
    <table>${ts.templates.map((x) => `<tr><td><code>${esc(x.name)}</code></td><td class="sm">${esc(x.text)}</td><td><b class="${x.status === "APPROVED" ? "green" : /REJECT/.test(x.status) ? "red" : "amber"}">${esc(x.status)}</b></td></tr>`).join("")}</table>
    <h2 style="margin-top:22px">All message templates in your WhatsApp account</h2>
    ${await allTemplatesTable()}
    <details class="card" style="margin-top:12px" ${req.query.new_tpl ? "open" : ""}><summary><b>+ Create a message template</b></summary>
      <form method="post" action="/admin/settings/templates/new" class="stack" style="margin-top:10px">
        <div class="pair"><label>Name <span class="muted sm">(lowercase and _ only, e.g. order_packed)</span><input name="name" required pattern="[a-zA-Z0-9_ ]+" autocomplete="off"></label>
        <label>Category<select name="category"><option value="UTILITY">Utility (order updates)</option><option value="MARKETING">Marketing (offers)</option></select></label></div>
        <label>Language<select name="language"><option value="en">English</option><option value="en_US">English (US)</option><option value="si">Sinhala</option><option value="ta">Tamil</option></select></label>
        <label>Message text <span class="muted sm">(use {{1}}, {{2}} for things that change, like the name or order number; don't start or end with one)</span><textarea name="body" rows="3" required placeholder="Hi {{1}}, your order {{2}} is packed and will be handed to the courier today."></textarea></label>
        <label>Example values <span class="muted sm">(one per variable, separated by |, e.g. Nimal | ORD-1050)</span><input name="examples" autocomplete="off"></label>
        <button class="btn primary">Submit to Meta for approval</button>
      </form></details>
    <h2 style="margin-top:22px">Phone numbers in your WhatsApp account</h2>
    ${k.wabaId && k.waToken ? await numbersTable(k.wabaId) : `<p class="muted sm">Save your account ID and token to see them.</p>`}`;
  }
  const form = tab === "whatsapp"
    ? `<div class="card">${body}<form method="post" action="/admin/settings/templates"><button class="btn">Create missing templates / refresh status</button></form></div>`
    : `<form method="post" action="/admin/settings" class="card stack settings"><input type="hidden" name="section" value="${tab}">${body}<button class="btn primary">Save</button></form>`;
  res.send(await page(req, "Settings", "settings", `<div class="head"><h1>Settings</h1></div>${tabs("/admin/settings", tab, setTabsFor(req.user))}${form}`));
});
router.post("/settings", async (req, res) => {
  const b = req.body, s = S();
  const t = (k) => String(b[k] ?? "").trim();
  const n = (k, def = 0) => (t(k) === "" ? def : Math.max(0, Number(t(k)) || 0));
  const fail = (msg) => back(res, `/settings?tab=${b.section}`, msg, true);
  switch (b.section) {
    case "shop": {
      const c = V.all({
        name: V.text(b.name, { label: "Shop name", required: true, min: 2, max: 60 }),
        tagline: V.text(b.tagline, { label: "Tagline", max: 120 }),
        phone: V.phone(b.phone, { label: "Phone number for calls" }),
        hours: V.text(b.hours, { label: "Opening hours", max: 120 }),
        address: V.text(b.address, { label: "Address", max: 250 }),
        low_stock: V.num(b.low_stock, { label: "Low stock warning", def: 3, max: 1000, int: true }),
        business_type: V.text(b.business_type, { label: "What you sell", max: 60 }),
      });
      if (c.error) return fail(c.error);
      Object.assign(s, { name: c.values.name, tagline: c.values.tagline, phone: c.values.phone ? V.prettyPhone(c.values.phone) : "", hours: c.values.hours, address: c.values.address, low_stock: c.values.low_stock });
      s.bot = { ...s.bot, business_type: t("business_type") || "shop" };
      break;
    }
    case "delivery": {
      const money = (k, label) => V.num(b[k], { label, max: 10000000 });
      const c = V.all({
        colombo_fee: money("colombo_fee", "Colombo area fee"), outstation_fee: money("outstation_fee", "Outstation fee"),
        free_over: money("free_over", "Free delivery amount"), per_kg: money("per_kg", "Extra per kg"),
        included_kg: V.num(b.included_kg, { label: "Weight included", def: 1, max: 1000 }),
        cod_max: money("cod_max", "Cash on delivery limit"),
        hours: V.num(b.payment_deadline_hours, { label: "Pay within (hours)", def: 24, min: 1, max: 168, int: true }),
        days_colombo: V.text(b.days_colombo, { label: "Colombo delivery time", max: 60 }), days_outstation: V.text(b.days_outstation, { label: "Outstation delivery time", max: 60 }),
      });
      if (c.error) return fail(c.error);
      for (const dn of lk.NAMES) { const r = V.num(b["dist:" + dn], { label: `${dn} fee`, def: null, max: 10000000 }); if (r.error) return fail(r.error); }
      if (b.pm_bank) {
        const bk = V.all({
          bank: V.text(b.bank, { label: "Bank name (needed for bank transfer)", required: true, max: 80 }),
          account_name: V.text(b.account_name, { label: "Account name (needed for bank transfer)", required: true, max: 80 }),
          account_number: V.text(b.account_number, { label: "Account number (needed for bank transfer)", required: true, max: 24 }),
        });
        if (bk.error) return fail(bk.error);
        if (!/^[0-9][0-9\s-]{4,22}[0-9]$/.test(bk.values.account_number)) return fail("Account number should be digits only (6 or more).");
      }
      Object.assign(s.delivery, {
        colombo_fee: n("colombo_fee"), outstation_fee: n("outstation_fee"), days_colombo: t("days_colombo"), days_outstation: t("days_outstation"),
        free_over: n("free_over"), colombo_cities: t("colombo_cities").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean),
        mode: b.mode_district ? "district" : "simple",
        districts: Object.fromEntries(lk.NAMES.map((d) => [d, String(b["dist:" + d] ?? "").trim()]).filter(([, v]) => v !== "" && Number(v) >= 0).map(([k, v]) => [k, Number(v)])),
        weight: { per_kg: n("per_kg"), included_kg: Math.max(0, Number(b.included_kg) || 0) },
      });
      const pm = [b.pm_bank && "bank_transfer", b.pm_cod && "cod"].filter(Boolean);
      if (!pm.length) return back(res, "/settings?tab=delivery", "Turn on at least one payment method", true);
      s.payment_methods = pm;
      s.cod_max = n("cod_max");
      s.cod_confirm = !!b.cod_confirm;
      s.bank = { bank: t("bank"), branch: t("branch"), account_name: t("account_name"), account_number: t("account_number") };
      s.policies.payment_deadline_hours = n("payment_deadline_hours", 24) || 24;
      s.delivery_saved_at = new Date().toISOString(); // the setup guide's "Delivery and payment" step
      break;
    }
    case "policies": {
      Object.assign(s.policies, { returns: t("returns"), warranty: t("warranty") });
      const url = (k) => {
        const v = t(k);
        if (!v) return "";
        const full = /^https?:\/\//i.test(v) ? v : /^[a-z][a-z0-9+.-]*:/i.test(v) ? "" : "https://" + v;
        try { const u = new URL(full); return u.protocol === "https:" || u.protocol === "http:" ? (u.hostname.includes(".") ? u.href : "") : ""; } catch { return ""; }
      };
      for (const [k, label] of [["facebook", "Facebook page link"], ["instagram", "Instagram link"], ["tiktok", "TikTok link"], ["website", "Website"]]) { const r = V.url(b[k], { label }); if (r.error) return fail(r.error); }
      if (t("since") && !(Number(b.since) >= 1950 && Number(b.since) <= new Date().getFullYear())) return fail(`Selling since should be a year between 1950 and ${new Date().getFullYear()}.`);
      const yr = Number(b.since);
      s.trust = {
        legal_name: t("legal_name"), br_number: t("br_number"), since: yr >= 1950 && yr <= 2100 ? yr : "",
        couriers: t("couriers"), about: t("about"), facebook: url("facebook"), instagram: url("instagram"), tiktok: url("tiktok"), website: url("website"),
        show_page: !!b.show_page,
      };
      break;
    }
    case "chatbot":
      s.bot = { ...s.bot, persona: t("persona"), rules: t("rules"), info: t("info") };
      break;
    default:
      return back(res, "/settings", "Unknown section", true);
  }
  await shop.saveShop();
  if (b.section === "shop" && s.name !== tenant.current().name) await platform.renameShop(req.user.shopId, s.name);
  back(res, `/settings?tab=${b.section}`, b.section === "chatbot" ? "Saved. The chatbot follows the new rules from the next message." : "Saved.");
});
async function numbersTable(waba) {
  if (!waba) return "";
  const r = await wa.graph(`${encodeURIComponent(waba)}/phone_numbers?fields=display_phone_number,verified_name,code_verification_status,name_status,status,platform_type,quality_rating`);
  if (r.error) return `<p class="red sm">${esc(r.error)}</p>`;
  const cur = tenant.current().keys.phoneId;
  return `<table><tr><th>Number</th><th>Phone number ID</th><th>Status</th><th></th></tr>${(r.data || []).map((n) => `<tr>
    <td><b>${esc(n.display_phone_number)}</b><div class="muted sm">${esc(n.verified_name || "")} · name ${esc(n.name_status || "")}</div></td>
    <td><code>${esc(n.id)}</code>${n.id === cur ? ` <span class="pill st-paid">Bot uses this</span>` : ""}</td>
    <td class="sm">${esc(n.status || "")}<br>code ${esc(n.code_verification_status || "")}<br>${esc(n.platform_type || "")}</td>
    <td>${n.platform_type === "CLOUD_API" ? "Registered ✅" : `<form method="post" action="/admin/settings/register-number" class="inline"><input type="hidden" name="phone_id" value="${esc(n.id)}"><input type="hidden" name="waba" value="${esc(waba)}">
      <input name="pin" pattern="[0-9]{6}" required placeholder="Choose a 6-digit PIN" class="w140"><button class="btn primary sm">Connect to the bot</button></form>`}</td></tr>`).join("")}</table>
    <p class="muted sm">After connecting, the number's ID is saved as this shop's Phone Number ID. Keep the PIN safe: it's the number's two-step verification PIN.</p>`;
}
router.post("/settings/register-number", async (req, res) => {
  const { phone_id, pin, waba } = req.body;
  const back2 = "/settings?tab=whatsapp";
  if (!/^\d{6}$/.test(pin || "")) return back(res, back2, "The PIN must be 6 digits", true);
  const r = await wa.graph(`${encodeURIComponent(phone_id)}/register`, "POST", { messaging_product: "whatsapp", pin });
  if (r.error) return back(res, back2, "Meta said: " + r.error, true);
  const sub = waba ? await wa.graph(`${encodeURIComponent(waba)}/subscribed_apps`, "POST") : {};
  try { await platform.updateConnection(req.user.shopId, { phone_number_id: phone_id }); } catch (e) { return back(res, back2, e.message, true); }
  back(res, back2, `Number connected to the Cloud API${sub.error ? " (but webhook subscription failed: " + sub.error + ")" : " and messages will reach the bot"}. It's now this shop's number.`);
});
// One-click connect (Embedded Signup). Meta's window lets the owner log in to Facebook, pick or create
// their business and WhatsApp account, and either add a new number or bring the number they already
// use in the WhatsApp Business app (Coexistence: the app keeps working, and the bot answers too).
function connectCard(t, from = "settings") {
  const st = t.settings;
  const done = st.connected_via === "embedded" && t.keys.phoneId;
  const status = done
    ? `<p><b class="green">Connected</b> ${esc(st.wa_number || "")} ${st.wa_name ? "(" + esc(st.wa_name) + ")" : ""} · ${st.coexistence ? "also in your WhatsApp Business app" : "Cloud API number"} · since ${esc(plainDate(st.connected_at))}</p>
       ${st.coexistence ? `<p class="muted sm">You can keep chatting in the WhatsApp Business app. When you reply to a customer from the app, the bot steps back for that chat and picks up again later. Group chats, broadcast lists and calls stay in the app only.</p>` : ""}
       ${st.token_expires_at ? (() => { const d = Math.ceil((Date.parse(st.token_expires_at) - Date.now()) / 864e5); return `<p class="${d <= 7 ? "red" : "muted"} sm">Meta's access for Syeta Sell lasts until ${esc(plainDate(st.token_expires_at).slice(0, 10))}${d <= 7 ? ` (${Math.max(d, 0)} days left)` : ""}. Click "Connect a different number" and pick the same number again before then to renew it.</p>`; })() : ""}
       ${st.register_error ? `<p class="red sm">Number activation needs another try: ${esc(st.register_error)}</p>` : ""}`
    : `<p class="muted">Click the button, log in with Facebook, and a Meta window walks you through it. <b>You type your WhatsApp number inside that window</b>, not here. No Meta app, token or webhook to set up.</p>
       <ul class="sm">
         <li><b>Number already on the WhatsApp Business app?</b> Choose <i>Connect your existing WhatsApp Business app</i>, enter the number and scan the QR code with the app. You keep using the app, and the bot answers too.</li>
         <li><b>Number not on WhatsApp yet?</b> Choose to add a new number and enter the code Meta sends by SMS or call. That number then works only through Syeta Sell (you reply from this dashboard), not in a WhatsApp app.</li>
         <li><b>Number on normal (personal) WhatsApp?</b> Move it to the WhatsApp Business app first, then use the first option.</li>
       </ul>`;
  return `<div class="card" id="whatsapp">
    <h2>${done ? "WhatsApp connection" : "Connect WhatsApp in one click"}</h2>
    ${status}
    <button class="btn ${done ? "" : "primary"}" id="esBtn" type="button">${done ? "Connect a different number" : "Connect with Facebook"}</button>
    <span class="muted sm" id="esMsg"></span>
    <p class="muted sm" style="margin-top:8px">Meta bills WhatsApp messages to your own business: after connecting, add a payment method in WhatsApp Manager (Meta Business Suite → WhatsApp accounts → Payment settings).</p>
    <form id="esForm" method="post" action="/admin/settings/connect-whatsapp" hidden>
      <input name="from" value="${esc(from)}"><input name="code"><input name="waba_id"><input name="phone_number_id"><input name="is_on_biz_app"><input name="event"></form>
  </div>
  <script>
  (function () {
    var info = {}, btn = document.getElementById("esBtn"), msg = document.getElementById("esMsg"), f = document.getElementById("esForm");
    window.fbAsyncInit = function () { FB.init({ appId: ${JSON.stringify(meta.appId())}, autoLogAppEvents: true, xfbml: false, version: "v25.0" }); };
    window.addEventListener("message", function (e) {
      try { if (!/(^|\.)facebook\.com$/.test(new URL(e.origin).hostname)) return; } catch (x) { return; }
      var d; try { d = typeof e.data === "string" ? JSON.parse(e.data) : e.data; } catch (x) { return; }
      if (!d || d.type !== "WA_EMBEDDED_SIGNUP") return;
      if (d.event === "CANCEL" || d.event === "ERROR") { msg.textContent = d.data && d.data.error_message ? "Meta said: " + d.data.error_message : "Connection was not finished."; return; }
      info = Object.assign({ event: d.event }, d.data || {});
    });
    btn.onclick = function () {
      if (!window.FB) { msg.textContent = "Facebook is still loading. Try again in a moment (an ad blocker can stop it)."; return; }
      msg.textContent = "Follow the steps in the Facebook window...";
      FB.login(function (r) {
        if (!r.authResponse || !r.authResponse.code) { msg.textContent = "Connection was cancelled."; return; }
        msg.textContent = "Connecting your number...";
        setTimeout(function () {
          var ids = info.messaging_account_ids || info.waba_ids || [];
          f.code.value = r.authResponse.code;
          f.waba_id.value = info.waba_id || ids[0] || "";
          f.phone_number_id.value = info.phone_number_id || "";
          f.is_on_biz_app.value = (info.is_on_biz_app === true || info.is_on_biz_app === "true" || info.event === "FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING") ? "1" : "";
          f.event.value = info.event || "";
          f.submit();
        }, 800);
      }, { config_id: ${JSON.stringify(meta.configId())}, response_type: "code", override_default_response_type: true, extras: { version: "v5", setup: {} } });
    };
  })();
  </script>
  <script async defer crossorigin="anonymous" src="https://connect.facebook.net/en_US/sdk.js"></script>`;
}
router.post("/settings/connect-whatsapp", async (req, res) => {
  const b = req.body || {};
  const home = b.from === "setup" ? "/setup" : "/settings?tab=whatsapp";
  if (!meta.enabled()) return back(res, home, "One-click connect isn't set up on this server yet.", true);
  if (!b.code) return back(res, home, "Facebook didn't send a sign-in code. Please try again.", true);
  const shopId = req.user.shopId;
  let note;
  try {
    const token = await meta.exchangeCode(b.code);
    const { waba, phone } = await meta.findAssets(token, { waba_id: b.waba_id, phone_number_id: b.phone_number_id });
    const coexist = !!b.is_on_biz_app || phone.is_on_biz_app === true || b.event === "FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING";
    await platform.updateConnection(shopId, { wa_token: token, phone_number_id: phone.id, waba_id: waba });
    await meta.subscribe(waba, token);
    const extra = { connected_via: "embedded", coexistence: coexist, wa_number: phone.display_phone_number || "", wa_name: phone.verified_name || "", connected_at: new Date().toISOString(), token_expires_at: await meta.tokenExpiry(token), register_error: "" };
    if (coexist) {
      extra.sync = await meta.requestSync(phone.id, token);
    } else {
      const pin = String(crypto.randomInt(0, 1e6)).padStart(6, "0");
      extra.wa_pin = secrets.encrypt(pin); // two-step verification PIN, kept for re-registering later
      try { await meta.register(phone.id, token, pin); } catch (e) { extra.register_error = e.message; }
    }
    await platform.updateShopSettings(shopId, extra);
    await platform.audit(req.user.id, shopId, "connection.embedded", { waba, phone: phone.id, coexistence: coexist });
    const t = await platform.loadTenant(shopId, { fresh: true });
    tenant.run(t, () => templates.ensureTemplates()).catch(() => {});
    note = `WhatsApp connected${phone.display_phone_number ? ": " + phone.display_phone_number : ""}.${coexist ? " Your WhatsApp Business app keeps working; your contacts and recent chats are being copied in." : ""}${extra.register_error ? " The number still needs activating: " + extra.register_error : ""}`;
  } catch (e) {
    console.error("embedded signup failed:", e.message, e.meta ? JSON.stringify(e.meta).slice(0, 300) : "");
    return back(res, home, "Couldn't connect WhatsApp: " + e.message, true);
  }
  back(res, home, note);
});
router.post("/settings/connection", async (req, res) => {
  const b = req.body;
  try {
    // Only fields that were in the form change; blank secret boxes keep the saved value
    const str = (v) => (v === undefined ? undefined : String(v));
    await platform.updateConnection(req.user.shopId, {
      phone_number_id: str(b.phone_number_id), waba_id: str(b.waba_id),
      wa_token: String(b.wa_token || ""), app_secret: String(b.app_secret || ""), gemini_key: String(b.gemini_key || ""),
    });
    if (b.owner_numbers !== undefined) {
      const r = V.phoneList(b.owner_numbers, { label: "Order alert number" });
      if (r.error) return back(res, "/settings?tab=whatsapp", r.error, true);
      const own = String(tenant.current().settings.wa_number || "").replace(/\D/g, "");
      if (own && r.value.includes(own)) return back(res, "/settings?tab=whatsapp", "Order alerts can't go to the shop's own WhatsApp number. Use your personal WhatsApp number.", true);
      await platform.updateShopSettings(req.user.shopId, { owner_numbers: r.value });
    }
  } catch (e) {
    return back(res, "/settings?tab=whatsapp", e.message, true);
  }
  await platform.audit(req.user.id, req.user.shopId, "connection.update", { phone: !!b.phone_number_id, token: !!b.wa_token, secret: !!b.app_secret, gemini: !!b.gemini_key });
  const t = await platform.loadTenant(req.user.shopId, { fresh: true });
  if (t.keys.wabaId && t.keys.waToken) tenant.run(t, () => templates.ensureTemplates()).catch(() => {});
  back(res, "/settings?tab=whatsapp", "Connection saved.");
});
router.post("/settings/test", async (req, res) => {
  const t = await platform.loadTenant(req.user.shopId, { fresh: true });
  const lines = [];
  await tenant.run(t, async () => {
    const k = t.keys;
    if (!k.waToken || !k.phoneId) lines.push("WhatsApp: add the Phone Number ID and token first.");
    else {
      const r = await wa.graph(`${encodeURIComponent(k.phoneId)}?fields=display_phone_number,verified_name`);
      lines.push(r.error ? `WhatsApp: ${r.error}` : `WhatsApp: connected to ${r.display_phone_number || k.phoneId}${r.verified_name ? " (" + r.verified_name + ")" : ""}.`);
      // The bot can't message its own number, so skip owner numbers that are the shop's WhatsApp number
      const botNum = String(r.display_phone_number || t.settings.wa_number || "").replace(/\D/g, "");
      const target = t.owners.find((o) => o !== botNum);
      if (!r.error && t.owners.length && !target) lines.push(`Your order-alert number is the shop's own WhatsApp number (+${botNum}), and WhatsApp can't send a message to itself. Add your personal WhatsApp number under "Gemini AI key and order alerts" to get order alerts.`);
      else if (!r.error && target) lines.push((await wa.sendText(target, `✅ Test from Syeta Sell: ${S().name} is connected.`)) ? `Test message sent to +${target}.` : `Couldn't message +${target}. WhatsApp only lets a business message someone who wrote to it in the last 24 hours: send "hi" from +${target} to your shop number, then run the test again.`);
    }
    if (!k.geminiKey) lines.push("Gemini: add your API key.");
    else {
      try { await require("./gemini").ping(); lines.push("Gemini: key works."); } catch (e) { lines.push("Gemini: " + e.message); }
    }
  });
  const bad = lines.some((l) => /add|error|couldn't|invalid|not|fail/i.test(l) && !/works|connected/.test(l));
  await store.set("setup:test", { at: new Date().toISOString(), ok: !bad, lines });
  back(res, req.body.from === "setup" ? "/setup" : "/settings?tab=whatsapp", lines.join(" "), bad);
});
async function allTemplatesTable() {
  try {
    const list = await templates.listAll();
    if (!list.length) return `<p class="muted sm">No templates yet.</p>`;
    const cls = (st) => (st === "APPROVED" ? "green" : /REJECT|DISABLED|PAUSED/.test(st) ? "red" : "amber");
    const label = (st) => ({ PENDING: "In review", APPROVED: "Approved", REJECTED: "Rejected" }[st] || st);
    return `<div class="table-wrap"><table><tr><th>Name</th><th>Category</th><th>Language</th><th>Message</th><th>Status</th></tr>${list.map((t) => `<tr><td><code>${esc(t.name)}</code></td><td class="sm">${esc(t.category || "")}</td><td class="sm">${esc(t.language)}</td><td class="sm">${esc(t.text)}</td><td><b class="${cls(t.status)}">${esc(label(t.status))}</b>${t.reason ? `<div class="muted sm">${esc(t.reason)}</div>` : ""}</td></tr>`).join("")}</table></div>`;
  } catch (e) {
    return `<p class="muted sm">Couldn't load templates from Meta: ${esc(e.message)}</p>`;
  }
}
router.post("/settings/templates/new", async (req, res) => {
  try {
    const t = await templates.createTemplate(req.body);
    await platform.audit(req.user.id, req.user.shopId, "template.create", { name: t.name });
    back(res, "/settings?tab=whatsapp", `Template ${t.name} sent to Meta. Status: ${t.status === "PENDING" ? "In review" : t.status}.`);
  } catch (e) {
    res.redirect("/admin/settings?" + q({ tab: "whatsapp", new_tpl: 1, err: "Meta didn't accept the template: " + e.message }));
  }
});
router.post("/settings/templates", async (_req, res) => {
  await templates.ensureTemplates();
  back(res, "/settings?tab=whatsapp", "Template status refreshed.");
});

// ---------- Styles ----------
const CSS = `
:root{
  --ink:#12302b;--ink-2:#1b413a;--ink-text:#c9d8d3;
  --leaf:#1c7a5a;--leaf-2:#145e45;--leaf-soft:#e3f1ea;
  --mist:#f2f5f3;--card:#fff;--line:#dde5e0;--line-2:#eef2ef;
  --text:#1a2421;--muted:#5e6b66;
  --saffron:#e39b2d;--saffron-soft:#fdf1dc;--clay:#b8402f;--clay-soft:#fbe9e5;
  --red:#b8402f;--amber:#a5650f;--green:#1c7a5a;--brand:#1c7a5a;--brand2:#145e45;
  --r:14px;--r-sm:10px;--side:244px;
}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;font:15px/1.5 Manrope,system-ui,-apple-system,"Segoe UI",Roboto,"Noto Sans Sinhala","Noto Sans Tamil",sans-serif;background:var(--mist);color:var(--text);font-feature-settings:"tnum" 1}
a{color:var(--leaf);text-decoration:none;font-weight:600}a:hover{text-decoration:underline}
:focus-visible{outline:3px solid #9bd3bb;outline-offset:2px}
svg.i{width:20px;height:20px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round;flex:none}

/* ---------- App frame: sidebar on desktop, top bar + bottom tabs on phones ---------- */
.side{position:fixed;inset:0 auto 0 0;width:var(--side);background:var(--ink);color:var(--ink-text);display:flex;flex-direction:column;padding:20px 14px;z-index:6}
.brand{display:flex;align-items:center;gap:12px;color:#fff;font-weight:800;font-size:16px;line-height:1.2;letter-spacing:-.01em}.brand:hover{text-decoration:none}
.brand small{display:block;font-weight:500;font-size:12px;color:#8fb0a6;letter-spacing:0}
.mark{width:38px;height:38px;border-radius:11px;background:var(--saffron);color:var(--ink);display:grid;place-items:center;font-weight:800;font-size:18px;flex:none}
.side .brand{padding:4px 8px 22px}
.side nav{display:flex;flex-direction:column;gap:2px}
.side nav a{display:flex;align-items:center;gap:12px;padding:10px 12px;border-radius:10px;color:var(--ink-text);font-weight:600}
.side nav a:hover{background:#ffffff12;color:#fff;text-decoration:none}
.side nav a.on{background:#fff;color:var(--ink)}.side nav a.on svg.i{color:var(--leaf)}
.side nav a .badge{margin-left:auto}
.side-foot{margin-top:auto;border-top:1px solid #ffffff1f;padding-top:12px;display:flex;flex-direction:column;gap:2px}
.me{display:flex;align-items:center;gap:10px;color:var(--ink-text);padding:8px 12px;border-radius:10px;font-weight:500;min-width:0}.me:hover{background:#ffffff12;text-decoration:none;color:#fff}
.me b{display:block;color:#fff;font-weight:700;font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.me small{display:block;font-size:12px;color:#8fb0a6}.me>span{min-width:0}
.link{background:none;border:0;color:var(--ink-text);cursor:pointer;font:inherit;font-weight:600;display:flex;align-items:center;gap:12px;padding:9px 12px;border-radius:10px;width:100%;text-align:left}.link:hover{background:#ffffff12;color:#fff}
.badge{background:var(--leaf-soft);color:var(--leaf-2);border-radius:99px;font-size:12px;font-weight:800;padding:1px 8px;line-height:18px}
.side nav a.on .badge{background:var(--leaf);color:#fff}
.badge.warn{background:var(--saffron);color:var(--ink)}.badge.alert{background:var(--clay);color:#fff}
.top{display:none}
body.app main{margin-left:var(--side)}
main{max-width:calc(1160px + var(--side));padding:30px 36px 64px}
body.app main{max-width:none}
body.app main>*{max-width:1160px}

/* ---------- Type ---------- */
h1{font-size:28px;line-height:1.2;font-weight:800;letter-spacing:-.02em;margin:0;display:flex;align-items:center;gap:10px;flex-wrap:wrap;color:var(--ink)}
h2{font-size:17px;font-weight:700;margin:0 0 12px;letter-spacing:-.01em;color:var(--ink)}h3{font-size:15px;margin:14px 0 6px}
.head{display:flex;justify-content:space-between;align-items:center;gap:12px;margin-bottom:22px;flex-wrap:wrap}
.head.pad{padding:16px 18px 0;margin-bottom:12px}
.sec{font-size:14px;font-weight:700;color:var(--muted);margin:26px 0 10px}
.muted{color:var(--muted)}.sm{font-size:13px}.red{color:var(--red)}.green{color:var(--green)}.amber{color:var(--amber)}
code{background:var(--line-2);padding:2px 6px;border-radius:6px;font-size:13px;font-family:ui-monospace,Menlo,Consolas,monospace}
details summary{cursor:pointer;color:var(--muted);margin-top:8px;font-weight:600}

/* ---------- Surfaces ---------- */
.card{background:var(--card);border:1px solid var(--line);border-radius:var(--r);padding:22px;margin-bottom:18px}
.card>h2:first-child{margin-top:0}
.grid2{display:grid;grid-template-columns:1.2fr 1fr;gap:18px;align-items:start}.grid2>*{min-width:0}
.grid3{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:18px}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:14px;margin-bottom:18px}
.stat{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px 18px;color:var(--text);display:flex;flex-direction:column;gap:2px;font-weight:500}.stat:hover{text-decoration:none;border-color:#b9cbc2}
.stat span{color:var(--muted);font-size:13px;font-weight:600}.stat b{font-size:22px;white-space:nowrap;font-weight:800;letter-spacing:-.02em;color:var(--ink)}.stat small{color:var(--muted)}
.stat small.up{color:var(--green)}.stat small.down{color:var(--red)}
.stat.act.red{border-color:#efb7ab;background:var(--clay-soft)}.stat.act.red b{color:var(--clay)}
.stat.act.amber{border-color:#f0cf96;background:var(--saffron-soft)}.stat.act.amber b{color:var(--amber)}
.flash{padding:12px 16px;border-radius:12px;margin-bottom:16px;font-weight:500;border:1px solid transparent}
.flash.ok{background:var(--leaf-soft);color:#0f4a35;border-color:#c3e2d2}.flash.err{background:var(--clay-soft);color:#7a2618;border-color:#f1c6bc}
.flash form.inline{display:inline-flex;margin:0 0 0 8px}
.empty{text-align:center;color:var(--muted);padding:36px}

/* ---------- Tabs, segmented, filters ---------- */
.tabs{display:flex;gap:2px;border-bottom:1px solid var(--line);margin-bottom:18px;overflow-x:auto;scrollbar-width:none}
.tabs a{padding:10px 14px;color:var(--muted);border-bottom:2px solid transparent;white-space:nowrap;font-weight:600;margin-bottom:-1px}.tabs a:hover{text-decoration:none;color:var(--text)}
.tabs a.on{color:var(--ink);border-color:var(--leaf)}
.count{background:var(--line-2);border-radius:99px;padding:0 8px;font-size:12px;color:var(--muted);font-weight:700}.tabs a.on .count{background:var(--leaf-soft);color:var(--leaf-2)}
.seg{display:inline-flex;border:1px solid var(--line);border-radius:10px;overflow:hidden;background:var(--card);padding:3px;gap:2px}
.seg a{padding:6px 12px;color:var(--muted);font-size:14px;border-radius:7px}.seg a.on{background:var(--ink);color:#fff}.seg a:hover{text-decoration:none}
.filters{padding:14px 16px}.frow{display:flex;flex-wrap:wrap;gap:8px;align-items:center}.frow+.frow{margin-top:8px}
.frow input[name=q]{flex:1;min-width:220px}.frow select,.frow input{width:auto}.frow input.city{width:140px}
.resultline{margin:-6px 0 10px}
.search{display:flex;gap:8px;margin-bottom:16px;align-items:center}.search input[name=q]{flex:1;max-width:460px}.search select{width:auto;flex:none}
details.fmore>summary{list-style:none;display:none}details.fmore>summary::-webkit-details-marker{display:none}details.fmore .frow{margin-top:8px}

/* ---------- Tables ---------- */
.table-wrap{padding:0;overflow-x:auto}
table{border-collapse:collapse;width:100%}
th,td{padding:12px 14px;border-bottom:1px solid var(--line-2);text-align:left;vertical-align:top}
th{font-size:13px;color:var(--muted);font-weight:700;background:#f8faf9;border-bottom:1px solid var(--line)}
tr:last-child td{border-bottom:0}
.card table td{padding:9px 8px}.card table th{padding:9px 8px}
tr.click{cursor:pointer}tr.click:hover td{background:#f6faf8}
.num{text-align:right;white-space:nowrap}tr.total td{font-weight:800;font-size:16px}
table.plans td,table.plans th{text-align:center}table.plans td:first-child{text-align:left}table.plans th.cur{background:var(--leaf-soft);color:var(--leaf-2)}

/* ---------- Status pills ---------- */
.pill{display:inline-block;font-size:12px;font-weight:700;padding:3px 10px;border-radius:99px;background:var(--line-2);color:#3d4a45;white-space:nowrap}
.st-awaiting_payment,.st-cod_pending{background:var(--saffron-soft);color:#7a4a06}.st-slip_received{background:var(--clay-soft);color:#8a2b1c}
.st-paid,.st-cod_confirmed{background:#e3edf9;color:#1f4d8a}.st-shipped{background:#ece8f8;color:#4b3a8f}
.st-delivered{background:var(--leaf-soft);color:#0f4a35}.st-cancelled{background:#eef0ef;color:#6b7470}

/* ---------- Forms ---------- */
input,select,textarea{font:inherit;font-size:15px;padding:10px 12px;border:1px solid #cfd9d3;border-radius:var(--r-sm);background:#fff;color:var(--text);width:100%;min-height:42px;transition:border-color .12s,box-shadow .12s}
textarea{line-height:1.45}
input:hover,select:hover,textarea:hover{border-color:#b4c4bb}
input:focus,select:focus,textarea:focus{outline:none;border-color:var(--leaf);box-shadow:0 0 0 3px #1c7a5a26}
input:user-invalid,select:user-invalid,textarea:user-invalid{border-color:var(--clay);box-shadow:0 0 0 3px #b8402f1f}
input[readonly]{background:var(--mist);color:var(--muted)}
input[type=checkbox],input[type=radio]{width:18px;height:18px;min-height:0;accent-color:var(--leaf);padding:0}
input[type=file]{padding:8px;min-height:0}
label{display:block;font-size:14px;font-weight:700;margin-bottom:14px;color:var(--ink)}
label .muted{font-weight:500}
label input,label select,label textarea{margin-top:6px;font-weight:500}
label.check{display:flex;gap:10px;align-items:flex-start;font-weight:500;font-size:15px;color:var(--text)}label.check input{width:18px;margin-top:2px}
.pair{display:grid;grid-template-columns:1fr 1fr;gap:14px}
.rows .row{display:flex;gap:8px;margin-bottom:8px;align-items:center}.grow{flex:1;min-width:0}.w80{width:80px}.w100{width:100px}.w140{width:140px}.w200{width:200px}
form.inline{display:flex;gap:8px;align-items:center;margin-bottom:8px;flex-wrap:wrap}form.inline input{width:auto}form.inline .grow{flex:1}
form.stack{display:block}.settings{max-width:780px}.danger-zone{margin-top:10px}
.dgrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:6px 14px;margin:10px 0}.dgrid label{font-size:13px}

/* ---------- Buttons ---------- */
.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;font:inherit;font-size:15px;font-weight:700;padding:9px 16px;min-height:42px;border-radius:var(--r-sm);border:1px solid #cfd9d3;background:#fff;color:var(--ink);cursor:pointer;white-space:nowrap;transition:background .12s,border-color .12s,transform .06s;position:relative}
.btn:hover{background:#f3f7f5;border-color:#b4c4bb;text-decoration:none}.btn:active{transform:translateY(1px)}
.btn.primary{background:var(--leaf);border-color:var(--leaf);color:#fff}.btn.primary:hover{background:var(--leaf-2);border-color:var(--leaf-2)}
.btn.danger{background:#fff;border-color:#eab3a7;color:var(--clay)}.btn.danger:hover{background:var(--clay-soft)}
.btn.ghost{background:transparent;border-color:transparent;color:var(--muted)}.btn.ghost:hover{background:var(--line-2)}
.btn.sm{padding:5px 11px;font-size:13px;min-height:32px;border-radius:8px}.btn.wide{width:100%;padding:12px;min-height:48px}
.btn.link{background:none;border:0;color:var(--leaf);padding:0;min-height:0;width:auto}
.btn[disabled]{cursor:default;opacity:.75}
/* Loading: spinner while the page works */
.busy{pointer-events:none}
.btn.busy{color:transparent!important}
.btn.busy::after{content:"";position:absolute;width:18px;height:18px;border-radius:50%;border:2.5px solid currentColor;border-color:var(--leaf) var(--leaf) transparent transparent;animation:spin .7s linear infinite}
.btn.primary.busy::after,.btn.danger.busy::after{border-color:#fff #fff transparent transparent}.btn.danger.busy{background:var(--clay)}
.link.busy{opacity:.6}
@keyframes spin{to{transform:rotate(360deg)}}

/* ---------- Charts, meters, steps ---------- */
.chart{position:relative}.chart svg{width:100%;height:auto;display:block}.chart .g{stroke:#e9efeb}.chart .base{stroke:#c6d3cc}.chart .ax{fill:var(--muted);font-size:11px;font-family:inherit}
.chart .bar{fill:var(--leaf)}.chart .hit.on .bar{fill:var(--ink)}.chart .hit{cursor:pointer}
.chart .tip{position:absolute;pointer-events:none;background:var(--ink);color:#fff;font-size:12px;font-weight:600;padding:6px 9px;border-radius:8px;white-space:nowrap}
.meter{height:8px;background:var(--line-2);border-radius:99px;overflow:hidden;margin:8px 0 2px}.meter i{display:block;height:100%;background:var(--leaf);border-radius:99px}
ol.steps{margin:0;padding:0;list-style:none;counter-reset:st}
ol.steps li{position:relative;padding:12px 0 12px 46px;border-bottom:1px solid var(--line-2);counter-increment:st}ol.steps li:last-child{border-bottom:0}
ol.steps li::before{content:counter(st);position:absolute;left:0;top:11px;width:30px;height:30px;border-radius:50%;border:2px solid var(--line);display:grid;place-items:center;font-weight:800;font-size:13px;color:var(--muted);background:#fff}
ol.steps li.done::before{content:"✓";background:var(--leaf);border-color:var(--leaf);color:#fff}
ol.steps li b{color:var(--ink)}ol.steps li.done b{color:var(--leaf-2)}

/* ---------- Products, photos, stock ---------- */
.thumb{width:56px;height:56px;border-radius:10px;object-fit:cover;background:var(--line-2);display:grid;place-items:center;font-size:10px;color:var(--muted)}
.photo{max-width:100%;max-height:280px;border-radius:12px;display:block;margin-bottom:12px}.slip{max-width:100%;max-height:420px;border-radius:10px}
form.stock{display:flex;flex-wrap:wrap;gap:8px;align-items:flex-end}
.sk{font-size:12px;font-weight:600;margin:0;color:var(--muted)}.sk input{width:80px;padding:6px 9px;min-height:36px;margin-top:3px}
.sk.low input{border-color:#e7bd72;background:var(--saffron-soft)}.sk.out input{border-color:#eab3a7;background:var(--clay-soft)}
.timeline{list-style:none;padding:0;margin:0}.timeline li{padding:8px 0;border-bottom:1px dashed var(--line)}.timeline li:last-child{border:0}

/* ---------- Chat ---------- */
.chat{background:#ece5dd;border-radius:12px;padding:14px;max-height:540px;overflow-y:auto;display:flex;flex-direction:column;gap:6px;margin-bottom:14px}
.msg{max-width:78%;padding:8px 12px;border-radius:12px;font-size:14px;box-shadow:0 1px 0 #0000000f;white-space:normal;word-wrap:break-word}
.msg.in{background:#fff;align-self:flex-start;border-top-left-radius:4px}.msg.out{background:#d9fdd3;align-self:flex-end;border-top-right-radius:4px}

/* ---------- Log in and sign up ---------- */
body.login{display:grid;grid-template-columns:minmax(320px,42%) 1fr;min-height:100vh;background:var(--mist)}
.login-side{background:var(--ink);color:var(--ink-text);padding:56px 52px;display:flex;flex-direction:column;justify-content:center;gap:22px}
.login-side .brand.big{font-size:26px;gap:14px}.login-side .brand.big .mark{width:52px;height:52px;font-size:24px;border-radius:14px}
.login-side p{font-size:19px;line-height:1.55;max-width:30ch;margin:0;color:#dfe9e5;font-weight:500}
.login-main{display:grid;place-items:center;padding:32px 20px}
.login-card{width:100%;max-width:420px;padding:30px}.login-card h1{font-size:26px;margin-bottom:4px}.login-card>p.muted{margin:0 0 20px}

/* ---------- Phones and small tablets ---------- */
@media(max-width:980px){
  .side{display:none}
  body.app main{margin-left:0}
  .top{display:flex;align-items:center;gap:12px;background:var(--ink);color:#fff;padding:0 14px;height:56px;position:sticky;top:0;z-index:5}
  .top .brand{font-size:16px;min-width:0}.top .brand span:last-child{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.top .mark{width:32px;height:32px;font-size:15px;border-radius:9px}
  .top .me{margin-left:auto;padding:6px}.top .me>span{display:none}.top .me svg.i{width:24px;height:24px;color:#fff}
  main{padding:18px 14px calc(88px + env(safe-area-inset-bottom))}
  nav.bottom{display:flex;position:fixed;left:0;right:0;bottom:0;z-index:6;background:#fff;border-top:1px solid var(--line);padding:6px 6px calc(6px + env(safe-area-inset-bottom))}
  nav.bottom a{flex:1;display:flex;flex-direction:column;align-items:center;gap:2px;padding:6px 0 4px;color:var(--muted);font-size:11px;font-weight:700;border-radius:12px}
  nav.bottom a:hover{text-decoration:none}nav.bottom a.on{color:var(--ink);background:var(--leaf-soft)}nav.bottom a.on svg.i{color:var(--leaf)}
  nav.bottom .ic{position:relative;line-height:0}nav.bottom svg.i{width:23px;height:23px}
  nav.bottom .badge{position:absolute;top:-6px;left:15px;font-size:10px;padding:0 5px;line-height:16px;border:2px solid #fff}nav.bottom .badge:not(.warn):not(.alert){background:var(--leaf);color:#fff}
  .grid2{grid-template-columns:1fr}
}
nav.bottom{display:none}
@media(max-width:980px){nav.bottom{display:flex}}
@media(max-width:760px){
  h1{font-size:23px}
  input,select,textarea{font-size:16px}
  .head{margin-bottom:14px}.head .btn{padding:8px 12px}
  .card{padding:16px;border-radius:12px}
  .pair{grid-template-columns:1fr}
  main .stats{grid-template-columns:1fr 1fr;gap:10px}main .stat{padding:12px 14px}main .stat b{font-size:20px}main .chart .ax{font-size:20px}
  details.fmore>summary{display:inline-block;margin-top:8px}
  .frow input[name=q]{min-width:0;flex:1 1 100%}.frow select,.frow input.city{flex:1 1 45%;width:auto}
  .search{flex-wrap:wrap}.search input[name=q]{flex:1 1 100%;max-width:none}.search select{flex:1}
  body.login{grid-template-columns:1fr}.login-side{padding:28px 22px 24px;gap:10px}.login-side p{font-size:15px}.login-side .brand.big{font-size:21px}.login-side .brand.big .mark{width:42px;height:42px;font-size:20px}
  .login-main{place-items:start center;padding:18px 14px 32px}.login-card{padding:22px}
  /* list tables become cards */
  table.ml tr:first-child{display:none}
  table.ml tr{display:grid;gap:3px 10px;padding:14px 16px;border-bottom:1px solid var(--line-2)}table.ml tr:last-child{border-bottom:0}
  table.ml td{display:block;padding:0;border:0;background:none!important}
  table.ml td.empty{padding:24px 0}
  .ml-orders tr{grid-template-columns:1fr auto;grid-template-areas:"a d" "b e" "c c"}
  .ml-orders td:nth-child(1){grid-area:a}.ml-orders td:nth-child(2){grid-area:b}.ml-orders td:nth-child(3){grid-area:c;margin-top:4px;color:var(--muted)}.ml-orders td:nth-child(4){grid-area:d}.ml-orders td:nth-child(5){grid-area:e;text-align:right}
  .ml-latest tr{grid-template-columns:1fr auto;grid-template-areas:"a c" "b d"}
  .ml-latest td:nth-child(1){grid-area:a}.ml-latest td:nth-child(2){grid-area:b}.ml-latest td:nth-child(3){grid-area:c}.ml-latest td:nth-child(4){grid-area:d;text-align:right}
  .ml-customers tr{grid-template-columns:1fr auto;grid-template-areas:"a e" "b b" "c d"}
  .ml-customers td:nth-child(1){grid-area:a}.ml-customers td:nth-child(2){grid-area:b;color:var(--muted)}.ml-customers td:nth-child(3){grid-area:c}.ml-customers td:nth-child(4){grid-area:d}.ml-customers td:nth-child(4)::after{content:" orders";color:var(--muted);font-size:13px}.ml-customers td:nth-child(5){grid-area:e}
  .ml-products tr{grid-template-columns:56px 1fr auto;grid-template-areas:"t p r" "s s s"}
  .ml-products td:nth-child(1){grid-area:t}.ml-products td:nth-child(2){grid-area:p}.ml-products td:nth-child(3){grid-area:r}.ml-products td:nth-child(4){grid-area:s;margin-top:10px}
  .ml-products form.stock{gap:8px}.ml-products .sk input{width:74px}
  .chat{max-height:60vh}.msg{max-width:88%}
  .pill{white-space:normal}.card .table-wrap,.card table{max-width:100%}
  .tabs{margin-left:-14px;margin-right:-14px;padding:0 8px}
  .seg{width:100%}.seg a{flex:1;text-align:center;padding:7px 4px}
}
@media(prefers-reduced-motion:reduce){*{transition:none!important}.btn.busy::after{animation-duration:1.6s}}
`;

module.exports = router;
