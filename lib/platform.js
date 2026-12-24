// Platform registry: shops, users and who belongs to which shop.
// loadTenant() builds the object that tenant.run() carries for one shop.

const crypto = require("crypto");
const db = require("./db");
const tenant = require("./tenant");
const secrets = require("./secrets");

const TRIAL_DAYS = Number(process.env.TRIAL_DAYS || 14);
const ROLES = ["owner", "manager", "staff"];
const newId = () => crypto.randomUUID();
const digits = (s) => String(s || "").replace(/\D/g, "");
// WhatsApp numbers in international form: 0771234567 or 771234567 (Sri Lanka) become 94771234567
const phoneNum = (s) => {
  let d = String(s || "").replace(/\D/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  if (d.length === 10 && d.startsWith("0")) d = "94" + d.slice(1);
  if (d.length === 9 && d.startsWith("7")) d = "94" + d;
  return d;
};
const cleanEmail = (e) => String(e || "").trim().toLowerCase();

// ---------- Passwords (scrypt) ----------
function hashPw(pw) {
  const salt = crypto.randomBytes(16).toString("hex");
  return `scrypt:${salt}:${crypto.scryptSync(String(pw), salt, 32).toString("hex")}`;
}
function checkPw(pw, stored) {
  const [kind, salt, hash] = String(stored || "").split(":");
  if (kind !== "scrypt" || !salt || !hash) return false;
  const got = crypto.scryptSync(String(pw), salt, 32);
  const want = Buffer.from(hash, "hex");
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

// ---------- Slugs ----------
function slugify(name) {
  return String(name || "shop").toLowerCase().normalize("NFKD").replace(/[^\w\s-]/g, "")
    .trim().replace(/[\s_]+/g, "-").replace(/-+/g, "-").slice(0, 40) || "shop";
}
async function uniqueSlug(name) {
  const base = slugify(name);
  for (let i = 0; i < 50; i++) {
    const s = i ? `${base}-${i + 1}` : base;
    const r = await db.query("SELECT 1 FROM shops WHERE slug=$1", [s]);
    if (!r.rowCount) return s;
  }
  return `${base}-${crypto.randomBytes(3).toString("hex")}`;
}

// ---------- Shops ----------
async function createShop({ name, ownerNumbers = [], plan = "growth", seed } = {}) {
  const id = newId();
  const slug = await uniqueSlug(name);
  const settings = {
    verify_token: crypto.randomBytes(12).toString("hex"),
    owner_numbers: ownerNumbers.map(phoneNum).filter(Boolean),
  };
  await db.query(
    `INSERT INTO shops(id,slug,name,plan,trial_ends_at,settings) VALUES($1,$2,$3,$4, now() + ($5 || ' days')::interval, $6)`,
    [id, slug, String(name).trim(), plan, String(TRIAL_DAYS), settings]
  );
  // The first load writes the shop's starting settings and catalog.
  const t = await loadTenant(id, { seed });
  return t;
}

async function getShopRow(id) {
  return (await db.query("SELECT * FROM shops WHERE id=$1", [id])).rows[0] || null;
}
async function shopIdByPhone(phoneNumberId) {
  if (!phoneNumberId) return null;
  return (await db.query("SELECT id FROM shops WHERE phone_number_id=$1", [String(phoneNumberId)])).rows[0]?.id || null;
}
async function shopIdBySlug(slug) {
  return (await db.query("SELECT id FROM shops WHERE slug=$1", [String(slug || "")])).rows[0]?.id || null;
}
async function listShopIds({ status } = {}) {
  const r = status
    ? await db.query("SELECT id FROM shops WHERE status = ANY($1) ORDER BY created_at", [status])
    : await db.query("SELECT id FROM shops ORDER BY created_at");
  return r.rows.map((x) => x.id);
}

// Save WhatsApp / Gemini connection details. Secrets are encrypted; blank fields keep the old value.
async function updateConnection(id, { wa_token, app_secret, gemini_key, phone_number_id, waba_id } = {}) {
  const row = await getShopRow(id);
  if (!row) throw new Error("shop not found");
  const sec = { ...row.secrets };
  if (wa_token) sec.wa_token = secrets.encrypt(wa_token.trim());
  if (app_secret) sec.app_secret = secrets.encrypt(app_secret.trim());
  if (gemini_key) sec.gemini_key = secrets.encrypt(gemini_key.trim());
  const settings = { ...row.settings };
  if (waba_id !== undefined) settings.waba_id = digits(waba_id);
  const phone = phone_number_id !== undefined ? digits(phone_number_id) || null : row.phone_number_id;
  if (phone) {
    const other = await shopIdByPhone(phone);
    if (other && other !== id) throw new Error("That WhatsApp number is already connected to another shop.");
  }
  await db.query("UPDATE shops SET secrets=$2, settings=$3, phone_number_id=$4, updated_at=now() WHERE id=$1", [id, sec, settings, phone]);
  forget(id);
}

async function updateShopSettings(id, patch) {
  const row = await getShopRow(id);
  if (!row) throw new Error("shop not found");
  const settings = { ...row.settings, ...patch };
  if (patch.owner_numbers) settings.owner_numbers = patch.owner_numbers.map(phoneNum).filter(Boolean);
  await db.query("UPDATE shops SET settings=$2, updated_at=now() WHERE id=$1", [id, settings]);
  forget(id);
}

// Super admin: plan, status, trial end, feature and limit overrides for one shop
const STATUSES = ["trial", "active", "paused"];
async function adminUpdateShop(id, { plan, status, trial_ends_at, features, limits, note } = {}) {
  const row = await getShopRow(id);
  if (!row) throw new Error("shop not found");
  const settings = { ...row.settings };
  if (features) settings.features = features;
  if (limits) settings.limits = limits;
  if (note !== undefined) settings.admin_note = String(note).slice(0, 2000);
  const p = plan && require("./plans").PLANS[plan] ? plan : row.plan;
  const st = STATUSES.includes(status) ? status : row.status;
  const te = trial_ends_at === undefined ? row.trial_ends_at : trial_ends_at ? new Date(trial_ends_at) : null;
  if (te && Number.isNaN(te.getTime())) throw new Error("Bad trial end date");
  await db.query("UPDATE shops SET plan=$2, status=$3, trial_ends_at=$4, settings=$5, updated_at=now() WHERE id=$1", [id, p, st, te, settings]);
  forget(id);
}
async function listShops() {
  return (await db.query("SELECT id, slug, name, status, plan, trial_ends_at, phone_number_id, settings, created_at, (secrets ? 'wa_token') AS has_token, (secrets ? 'gemini_key') AS has_gemini FROM shops ORDER BY created_at DESC")).rows;
}
async function auditFor(shopId, limit = 30) {
  return (await db.query("SELECT a.at, a.action, a.detail, u.email FROM audit_log a LEFT JOIN users u ON u.id = a.user_id WHERE a.shop_id=$1 ORDER BY a.at DESC LIMIT $2", [shopId, limit])).rows;
}

// Delete a shop and everything in it (orders, customers, chats, products, settings, team links).
// Logins that belonged only to this shop are removed too; Syeta admins are kept.
async function deleteShop(id) {
  const members = (await db.query("SELECT user_id FROM memberships WHERE shop_id=$1", [id])).rows.map((r) => r.user_id);
  const r = await db.query("DELETE FROM shops WHERE id=$1", [id]);
  for (const uid of members) {
    await db.query("DELETE FROM users WHERE id=$1 AND NOT is_super AND NOT EXISTS (SELECT 1 FROM memberships WHERE user_id=$1)", [uid]);
  }
  forget(id);
  return r.rowCount > 0;
}

async function renameShop(id, name) {
  await db.query("UPDATE shops SET name=$2, updated_at=now() WHERE id=$1", [id, String(name).trim()]);
  forget(id);
}

// ---------- Tenants (cached, rebuilt after any change) ----------
const cache = new Map(); // id -> { t, at }
const TTL = 60 * 1000;
const forget = (id) => { const h = cache.get(id); if (h) h.at = 0; }; // reload the row on next use

function keysFrom(row) {
  const s = row.secrets || {};
  const dec = (v) => { try { return secrets.decrypt(v); } catch (e) { console.error("secret decrypt failed for shop", row.id, e.message); return ""; } };
  return {
    waToken: dec(s.wa_token),
    appSecret: dec(s.app_secret),
    geminiKey: dec(s.gemini_key),
    phoneId: row.phone_number_id || "",
    wabaId: row.settings?.waba_id || "",
    verifyToken: row.settings?.verify_token || "",
  };
}

// One tenant object per shop for the life of the server. Refreshing it (after a settings change,
// or every minute) updates it in place, so requests already running keep a valid view.
// The shop's settings and catalog documents are only loaded once: this server is the only writer.
function applyRow(t, row) {
  Object.assign(t, {
    slug: row.slug,
    name: row.name,
    status: row.status,
    plan: row.plan,
    trialEndsAt: row.trial_ends_at,
    settings: row.settings || {},
    keys: keysFrom(row),
    owners: (row.settings?.owner_numbers || []).map(phoneNum).filter(Boolean),
  });
}
const loading = new Map(); // id -> promise, so two first requests don't load the same shop twice
async function loadTenant(id, { seed, fresh } = {}) {
  const hit = cache.get(id);
  if (hit && !fresh && Date.now() - hit.at < TTL) return hit.t;
  if (loading.has(id)) return loading.get(id);
  const p = (async () => {
    const row = await getShopRow(id);
    if (!row) { cache.delete(id); return null; }
    if (hit) {
      applyRow(hit.t, row);
      // Re-read settings and catalog too, so changes made outside this server (another instance, SQL) show up
      await tenant.run(hit.t, () => require("./shop").loadConfig({ seed, name: row.name }));
      hit.at = Date.now();
      return hit.t;
    }
    const t = {
      id: row.id,
      shop: null,      // shop settings document (filled by shop.loadConfig)
      catalog: null,   // catalog document
      byId: new Map(),
      // per-shop memory that must not leak between shops
      mem: { seen: new Set(), users: new Map() },
    };
    applyRow(t, row);
    await tenant.run(t, () => require("./shop").loadConfig({ seed, name: row.name }));
    cache.set(id, { t, at: Date.now() });
    return t;
  })().finally(() => loading.delete(id));
  loading.set(id, p);
  return p;
}

// ---------- Users ----------
async function createUser({ email, name = "", password, isSuper = false }) {
  const e = cleanEmail(email);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw new Error("Please enter a valid email address.");
  if (String(password || "").length < 8) throw new Error("The password must be at least 8 characters.");
  const exists = await db.query("SELECT 1 FROM users WHERE email=$1", [e]);
  if (exists.rowCount) throw new Error("An account with that email already exists. Please log in.");
  const id = newId();
  await db.query("INSERT INTO users(id,email,name,password_hash,is_super) VALUES($1,$2,$3,$4,$5)", [id, e, String(name).trim(), hashPw(password), isSuper]);
  return getUser(id);
}
async function getUser(id) {
  return (await db.query("SELECT * FROM users WHERE id=$1", [id])).rows[0] || null;
}
async function getUserByEmail(email) {
  return (await db.query("SELECT * FROM users WHERE email=$1", [cleanEmail(email)])).rows[0] || null;
}
async function setPassword(userId, password) {
  if (String(password || "").length < 8) throw new Error("The password must be at least 8 characters.");
  await db.query("UPDATE users SET password_hash=$2, ver=ver+1 WHERE id=$1", [userId, hashPw(password)]);
}
async function updateUser(userId, { name, disabled }) {
  if (name !== undefined) await db.query("UPDATE users SET name=$2 WHERE id=$1", [userId, String(name).trim()]);
  if (disabled !== undefined) await db.query("UPDATE users SET disabled=$2, ver=ver+1 WHERE id=$1", [userId, !!disabled]);
}

// Check a login. Locks the account for 15 minutes after 8 wrong passwords in a row.
async function authenticate(email, password) {
  const u = await getUserByEmail(email);
  if (!u) { checkPw(password, "scrypt:00:00"); return { error: "Wrong email or password." }; }
  if (u.locked_until && new Date(u.locked_until) > new Date()) return { error: "Too many wrong passwords. Try again in 15 minutes." };
  if (!checkPw(password, u.password_hash)) {
    await db.query(
      `UPDATE users SET failed_logins = failed_logins + 1,
         locked_until = CASE WHEN failed_logins + 1 >= 8 THEN now() + interval '15 minutes' ELSE NULL END WHERE id=$1`,
      [u.id]
    );
    return { error: "Wrong email or password." };
  }
  if (u.disabled) return { error: "This account is blocked. Ask the shop owner." };
  await db.query("UPDATE users SET failed_logins=0, locked_until=NULL WHERE id=$1", [u.id]);
  return { user: u };
}

// ---------- Memberships ----------
async function addMember(userId, shopId, role) {
  if (!ROLES.includes(role)) throw new Error("unknown role");
  await db.query(
    `INSERT INTO memberships(user_id,shop_id,role) VALUES($1,$2,$3)
     ON CONFLICT(user_id,shop_id) DO UPDATE SET role=EXCLUDED.role`,
    [userId, shopId, role]
  );
  await db.query("UPDATE users SET ver=ver+1 WHERE id=$1", [userId]);
}
async function removeMember(userId, shopId) {
  await db.query("DELETE FROM memberships WHERE user_id=$1 AND shop_id=$2", [userId, shopId]);
  await db.query("UPDATE users SET ver=ver+1 WHERE id=$1", [userId]);
}
async function membership(userId, shopId) {
  return (await db.query("SELECT role FROM memberships WHERE user_id=$1 AND shop_id=$2", [userId, shopId])).rows[0]?.role || null;
}
async function shopsOfUser(userId) {
  return (await db.query(
    `SELECT s.id, s.name, s.slug, m.role FROM memberships m JOIN shops s ON s.id=m.shop_id
     WHERE m.user_id=$1 ORDER BY m.created_at`, [userId])).rows;
}
async function membersOfShop(shopId) {
  return (await db.query(
    `SELECT u.id, u.email, u.name, u.disabled, m.role FROM memberships m JOIN users u ON u.id=m.user_id
     WHERE m.shop_id=$1 ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'manager' THEN 1 ELSE 2 END, u.name, u.email`, [shopId])).rows;
}

// Sign-up: a new user, a new shop, and the user as its owner.
async function signUp({ email, password, name, shopName, whatsapp }) {
  if (!String(shopName || "").trim()) throw new Error("Please enter your shop name.");
  const u = await createUser({ email, password, name });
  const t = await createShop({ name: shopName, ownerNumbers: whatsapp ? [whatsapp] : [] });
  await addMember(u.id, t.id, "owner");
  await audit(u.id, t.id, "signup", {});
  return { user: u, shop: t };
}

async function audit(userId, shopId, action, detail = {}) {
  await db.query("INSERT INTO audit_log(user_id,shop_id,action,detail) VALUES($1,$2,$3,$4)", [userId || null, shopId || null, action, detail]).catch((e) => console.error("audit:", e.message));
}

module.exports = {
  deleteShop,
  ROLES, hashPw, checkPw, slugify,
  createShop, getShopRow, shopIdByPhone, shopIdBySlug, listShopIds, updateConnection, updateShopSettings, renameShop,
  STATUSES, adminUpdateShop, listShops, auditFor,
  loadTenant, forget, keysFrom,
  createUser, getUser, getUserByEmail, setPassword, updateUser, authenticate,
  addMember, removeMember, membership, shopsOfUser, membersOfShop, signUp, audit,
};
