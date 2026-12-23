// WhatsApp message templates.
// Normal messages can only be sent within 24 hours of the person's last message. After that,
// WhatsApp only delivers pre-approved "templates". This file:
//   - defines the bot's templates and creates them in your WhatsApp Business Account on startup
//     (Meta reviews them; utility templates are usually approved within minutes),
//   - sends a normal message when the 24h window is open, and the matching template when it isn't.

const store = require("./store");
const wa = require("./whatsapp");

const tenant = require("./tenant");
// The current shop's WhatsApp account ("Messaging account ID" / WABA ID from WhatsApp > API Setup)
const wabaId = () => tenant.current().keys.wabaId;
const {
  GRAPH_VERSION = "v25.0",
  GRAPH_BASE = "https://graph.facebook.com",
  TEMPLATE_LANGUAGE = "en",
} = process.env;

// Variables may not be at the very start or end of a template, so each ends with a fixed sentence.
const DEFS = {
  order_payment_received: {
    text: "Payment received for your order {{1}} ({{2}}). Thank you! We are packing it now and will message you when it ships.",
    example: ["ORD-1001", "Rs. 7,400.00"],
  },
  order_confirmed_cod: {
    text: "Your order {{1}} is confirmed for cash on delivery ({{2}}). We will message you when it ships.",
    example: ["ORD-1001", "Rs. 7,400.00"],
  },
  order_shipped: {
    text: "Good news! Your order {{1}} has been shipped. Tracking: {{2}}. Expected delivery: {{3}}. Reply here if you have any questions.",
    example: ["ORD-1001", "Pronto PX123", "2-4 working days"],
  },
  order_delivered: {
    text: "Your order {{1}} has been delivered. We hope you love it! Reply here if you need any help.",
    example: ["ORD-1001"],
  },
  order_cancelled: {
    text: "Your order {{1}} has been cancelled. Reason: {{2}}. Reply here if you would like to order again.",
    example: ["ORD-1001", "not paid within 24 hours"],
  },
  staff_alert: {
    text: "New update from your shop assistant: {{1}}. Reply here or open the admin page to manage it.",
    example: ["New order ORD-1001, Rs. 7,400.00, cash on delivery"],
  },
};

const WINDOW_MS = 23.5 * 3600 * 1000;
const graph = (p) => `${GRAPH_BASE}/${GRAPH_VERSION}/${p}`;
const authH = () => ({ Authorization: `Bearer ${tenant.current().keys.waToken}` });
// Per shop: name -> APPROVED / PENDING / REJECTED / MISSING, and when it was last checked
const mem = () => tenant.current().mem;
const tplState = () => (mem().tpl ||= { status: {}, sync: 0 });

// Template parameters may not contain new lines, tabs or more than 4 spaces in a row.
const clean = (s) => String(s ?? "-").replace(/[\n\r\t]+/g, " ").replace(/ {4,}/g, "   ").trim().slice(0, 900) || "-";

async function fetchTemplates() {
  if (!wabaId()) return null;
  const r = await fetch(graph(`${wabaId()}/message_templates?fields=name,status,language,rejected_reason&limit=200`), { headers: authH() });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`template list ${r.status}: ${JSON.stringify(data).slice(0, 300)}`);
  return (data.data || []).filter((t) => t.language === TEMPLATE_LANGUAGE);
}

// Creates any missing templates. Safe to run on every start.
async function ensureTemplates() {
  if (!wabaId()) {
    console.log("templates: connect a WhatsApp account ID to enable updates after 24 hours");
    return status();
  }
  try {
    const existing = await fetchTemplates();
    const have = new Map(existing.map((t) => [t.name, t]));
    for (const [name, def] of Object.entries(DEFS)) {
      if (have.has(name)) continue;
      const r = await fetch(graph(`${wabaId()}/message_templates`), {
        method: "POST",
        headers: { ...authH(), "Content-Type": "application/json" },
        body: JSON.stringify({
          name,
          language: TEMPLATE_LANGUAGE,
          category: "UTILITY",
          components: [{ type: "BODY", text: def.text, example: { body_text: [def.example] } }],
        }),
      });
      const data = await r.json().catch(() => ({}));
      console.log(`templates: create ${name} -> ${r.status} ${JSON.stringify(data).slice(0, 200)}`);
    }
  } catch (e) {
    console.error("templates:", e.message);
  }
  return refresh();
}

async function refresh() {
  try {
    const list = await fetchTemplates();
    if (list) {
      tplState().status = Object.fromEntries(Object.keys(DEFS).map((n) => {
        const t = list.find((x) => x.name === n);
        return [n, t ? t.status + (t.rejected_reason && t.rejected_reason !== "NONE" ? ` (${t.rejected_reason})` : "") : "MISSING"];
      }));
      tplState().sync = Date.now();
    }
  } catch (e) {
    console.error("templates:", e.message);
  }
  return status();
}

function status() {
  return { account: wabaId() || null, language: TEMPLATE_LANGUAGE, templates: Object.keys(DEFS).map((n) => ({ name: n, text: DEFS[n].text, status: tplState().status[n] || (wabaId() ? "UNKNOWN" : "NOT SET UP") })) };
}

async function sendTemplate(to, name, params) {
  // re-check approval at most every 10 minutes (a template can be approved after start-up)
  if (tplState().status[name] !== "APPROVED" && Date.now() - tplState().sync > 10 * 60 * 1000) await refresh();
  if (tplState().status[name] !== "APPROVED") {
    console.error(`template ${name} not approved yet (${tplState().status[name] || "unknown"}), message to ${to} not delivered`);
    return false;
  }
  return wa.sendTemplate(to, name, TEMPLATE_LANGUAGE, params.map(clean));
}

// Remember when someone last wrote to us (opens their 24h window)
async function touch(waId) {
  await store.set("inbound:" + waId, new Date().toISOString());
}
async function windowOpen(waId) {
  const last = Date.parse((await store.get("inbound:" + waId)) || 0) || 0;
  return Date.now() - last < WINDOW_MS;
}

// Sends `text` if the 24h window is open, otherwise the template. Falls back to the
// template if WhatsApp rejects the normal message as outside the window.
async function notify(to, text, template) {
  if (await windowOpen(to)) {
    if (await wa.sendText(to, text)) return "text";
    if (!template || !wa.lastErrorIsWindowClosed()) return false;
  }
  if (!template) return false;
  return (await sendTemplate(to, template.name, template.params)) ? "template" : false;
}

// Every template in the shop's WhatsApp account (not only the bot's own), newest first
async function listAll() {
  if (!wabaId()) return [];
  const r = await fetch(graph(`${wabaId()}/message_templates?fields=name,status,language,category,components,rejected_reason&limit=200`), { headers: authH() });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error?.message || `Meta said ${r.status}`);
  return (data.data || []).map((t) => ({
    name: t.name, status: t.status, language: t.language, category: t.category,
    reason: t.rejected_reason && t.rejected_reason !== "NONE" ? t.rejected_reason : "",
    text: (t.components || []).find((c) => c.type === "BODY")?.text || "",
  }));
}

// Create a template from the dashboard. Meta reviews it; utility templates are usually approved in minutes.
async function createTemplate({ name, category, language, body, examples }) {
  if (!wabaId()) throw new Error("Add your WhatsApp Business Account ID first.");
  name = String(name || "").trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
  if (!name) throw new Error("Give the template a name, like order_packed.");
  body = String(body || "").trim();
  if (!body) throw new Error("Write the message text.");
  const vars = [...new Set((body.match(/\{\{(\d+)\}\}/g) || []))].length;
  const ex = String(examples || "").split("|").map((x) => x.trim()).filter(Boolean);
  if (vars && ex.length < vars) throw new Error(`Your text has ${vars} variable(s) like {{1}}. Give ${vars} example value(s), separated by |.`);
  const comp = { type: "BODY", text: body };
  if (vars) comp.example = { body_text: [ex.slice(0, vars)] };
  const r = await fetch(graph(`${wabaId()}/message_templates`), {
    method: "POST",
    headers: { ...authH(), "Content-Type": "application/json" },
    body: JSON.stringify({ name, language: language || TEMPLATE_LANGUAGE, category: category === "MARKETING" ? "MARKETING" : "UTILITY", components: [comp] }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error?.error_user_msg || data.error?.message || `Meta said ${r.status}`);
  return { name, id: data.id, status: data.status || "PENDING" };
}

module.exports = { listAll, createTemplate, DEFS, ensureTemplates, refresh, status, sendTemplate, notify, touch, windowOpen };
