// Syeta Sell's own Meta app (Tech Provider): one-click "Connect WhatsApp" (Embedded Signup),
// including numbers already used in the WhatsApp Business app (Coexistence).
//
// Settings (Render environment):
//   META_APP_ID      the Syeta Assist app id
//   META_APP_SECRET  its app secret (checks that webhooks really come from Meta, and swaps the signup code)
//   META_CONFIG_ID   the Facebook Login for Business configuration id (WhatsApp Embedded Signup)
//   META_VERIFY_TOKEN optional; otherwise derived from SESSION_SECRET
// Every call here uses the shop's own business token, passed in, never the logged-in user's.

const crypto = require("crypto");

const env = (k) => String(process.env[k] || "").trim();
const base = () => `${env("GRAPH_BASE") || "https://graph.facebook.com"}/${env("GRAPH_VERSION") || "v25.0"}`;

const appId = () => env("META_APP_ID");
const appSecret = () => env("META_APP_SECRET") || env("APP_SECRET");
const configId = () => env("META_CONFIG_ID");
const enabled = () => !!(appId() && appSecret() && configId());

// The code Meta asks for when the shared webhook is first saved in the app dashboard
function verifyToken() {
  if (env("META_VERIFY_TOKEN")) return env("META_VERIFY_TOKEN");
  const key = env("SESSION_SECRET") || env("MASTER_KEY") || "syeta-sell";
  return crypto.createHmac("sha256", key).update("meta-webhook-verify").digest("hex").slice(0, 32);
}

async function call(path, { method = "GET", token, body, query } = {}) {
  const u = new URL(`${base()}/${path}`);
  for (const [k, v] of Object.entries(query || {})) u.searchParams.set(k, v);
  const r = await fetch(u, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) {
    const e = new Error(j.error?.error_user_msg || j.error?.message || `Meta returned HTTP ${r.status}`);
    e.meta = j.error || null;
    throw e;
  }
  return j;
}

// 1. The signup code (valid ~30 seconds) -> the shop's business integration token
async function exchangeCode(code) {
  const j = await call("oauth/access_token", { query: { client_id: appId(), client_secret: appSecret(), code: String(code) } });
  if (!j.access_token) throw new Error("Meta didn't return an access token");
  return j.access_token;
}

// 2. Which WhatsApp account and number the shop picked. The signup window usually tells us;
// if it didn't, read them from what the token was granted.
async function findAssets(token, hint = {}) {
  let waba = String(hint.waba_id || "").replace(/\D/g, "");
  if (!waba) {
    const d = await call("debug_token", { query: { input_token: token, access_token: `${appId()}|${appSecret()}` } });
    const scopes = d.data?.granular_scopes || [];
    const s = scopes.find((x) => x.scope === "whatsapp_business_management") || scopes.find((x) => x.scope === "whatsapp_business_messaging");
    waba = String(s?.target_ids?.[0] || "");
  }
  if (!waba) throw new Error("Couldn't find the WhatsApp Business Account you picked. Please try again.");
  const list = (await call(`${waba}/phone_numbers`, { token, query: { fields: "id,display_phone_number,verified_name,platform_type,is_on_biz_app,code_verification_status" } })).data || [];
  const want = String(hint.phone_number_id || "").replace(/\D/g, "");
  const phone = list.find((p) => p.id === want) || (want ? { id: want } : list[0]);
  if (!phone?.id) throw new Error("That WhatsApp account has no phone number yet. Add one in the signup window and try again.");
  return { waba, phone };
}

// When the shop's token stops working (null = never, or unknown)
async function tokenExpiry(token) {
  try {
    const d = await call("debug_token", { query: { input_token: token, access_token: `${appId()}|${appSecret()}` } });
    const at = Number(d.data?.expires_at || 0);
    return at > 0 ? new Date(at * 1000).toISOString() : null;
  } catch { return null; }
}

// 3. Send this account's messages to our webhook
const subscribe = (waba, token) => call(`${waba}/subscribed_apps`, { method: "POST", token });

// 4. Turn on the Cloud API for a new number (not for WhatsApp Business app numbers: they already are)
const register = (phoneId, token, pin) => call(`${phoneId}/register`, { method: "POST", token, body: { messaging_product: "whatsapp", pin } });

// 5. Coexistence: ask Meta to send the app's contacts and up to 180 days of chats. Each can run once,
// and must start within 24 hours of signup.
async function requestSync(phoneId, token) {
  const out = {};
  for (const type of ["smb_app_state_sync", "history"]) {
    try {
      const j = await call(`${phoneId}/smb_app_data`, { method: "POST", token, body: { messaging_product: "whatsapp", sync_type: type } });
      out[type] = j.request_id || "requested";
    } catch (e) {
      out[type] = "error: " + e.message;
    }
  }
  return out;
}

module.exports = { tokenExpiry, enabled, appId, appSecret, configId, verifyToken, exchangeCode, findAssets, subscribe, register, requestSync };
