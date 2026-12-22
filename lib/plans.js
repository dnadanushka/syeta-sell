// Plans: which features a shop has and its limits. Super admins can override any of them per shop
// (shops.settings.features / shops.settings.limits). Trials get the Growth plan's features.
const tenant = require("./tenant");
const store = require("./store");

const FEATURES = {
  ad_card: "Facebook and Instagram ad product card",
  photo_search: "Photo search",
  followups: "Cart and browse follow-ups",
  handoff: "Human handoff and staff alerts",
  full_dashboard: "Full sales dashboard and Excel exports",
  discounts: "Discount codes",
  broadcasts: "Broadcasts to past customers",
};
const PLANS = {
  starter: { name: "Starter", price: 4900, features: [], limits: { products: 30, team: 1, ai_replies: 1000 } },
  growth: { name: "Growth", price: 8900, features: ["ad_card", "photo_search", "followups", "handoff", "full_dashboard", "discounts"], limits: { products: 150, team: 3, ai_replies: 3000 } },
  pro: { name: "Pro", price: 14900, features: Object.keys(FEATURES), limits: { products: 500, team: 5, ai_replies: 10000 } },
};
const planOf = (t = tenant.current()) => PLANS[t.plan] || PLANS.growth;

function has(feature, t = tenant.current()) {
  const o = t.settings?.features?.[feature];
  if (o === true || o === false) return o;
  return planOf(t).features.includes(feature);
}
function limit(key, t = tenant.current()) {
  const o = t.settings?.limits?.[key];
  if (o != null && o !== "" && Number(o) >= 0) return Number(o);
  return planOf(t).limits[key];
}
const month = (d = new Date()) => d.toLocaleString("sv-SE", { timeZone: "Asia/Colombo" }).slice(0, 7); // 2026-12
const trialOver = (t = tenant.current()) => t.status === "trial" && t.trialEndsAt && new Date(t.trialEndsAt) < new Date();
const trialDaysLeft = (t = tenant.current()) => (t.trialEndsAt ? Math.max(0, Math.ceil((new Date(t.trialEndsAt) - Date.now()) / 864e5)) : null);

async function aiUsed() {
  return Number((await store.get("usage:ai:" + month())) || 0);
}
// Count one AI reply. false = this month's limit is used up (nothing counted).
async function useAI() {
  const max = limit("ai_replies");
  if ((await aiUsed()) >= max) return false;
  await store.incr("usage:ai:" + month(), 1);
  return true;
}
module.exports = { FEATURES, PLANS, planOf, has, limit, month, aiUsed, useAI, trialOver, trialDaysLeft };
