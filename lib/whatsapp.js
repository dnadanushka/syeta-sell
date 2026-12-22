// WhatsApp Cloud API helpers: text, images, buttons, lists, documents, media download.

const tenant = require("./tenant");
const {
  GRAPH_VERSION = "v25.0",
  GRAPH_BASE = "https://graph.facebook.com", // overridden in tests
} = process.env;

const base = () => `${GRAPH_BASE}/${GRAPH_VERSION}`;
// The current shop's own WhatsApp token and number
const keys = () => tenant.current().keys;
const authH = () => ({ Authorization: `Bearer ${keys().waToken}` });

async function post(body) {
  const r = await fetch(`${base()}/${keys().phoneId}/messages`, {
    method: "POST",
    headers: { ...authH(), "Content-Type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", ...body }),
  });
  if (!r.ok) {
    const t = await r.text();
    console.error("WhatsApp send error:", r.status, t.slice(0, 500));
    let code = null;
    try { code = JSON.parse(t).error?.code; } catch {}
    tenant.current().mem.lastWaError = code;
    return false;
  }
  tenant.current().mem.lastWaError = null;
  return true;
}
// 131047 = "more than 24 hours have passed since the customer last replied"
const lastErrorIsWindowClosed = () => tenant.current().mem.lastWaError === 131047;

function sendTemplate(to, name, language, params) {
  return post({
    to,
    type: "template",
    template: {
      name,
      language: { code: language },
      components: params.length ? [{ type: "body", parameters: params.map((text) => ({ type: "text", text })) }] : undefined,
    },
  });
}

const cut = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

async function sendText(to, body) {
  let ok = true;
  for (let i = 0; i < body.length; i += 4000) {
    ok = (await post({ to, type: "text", text: { body: body.slice(i, i + 4000), preview_url: false } })) && ok;
  }
  return ok;
}

function sendImage(to, link, caption) {
  return post({ to, type: "image", image: { link, caption: caption ? cut(caption, 1024) : undefined } });
}

// buttons: [{id, title}] (max 3, title max 20 chars)
function sendButtons(to, body, buttons, imageLink) {
  return post({
    to,
    type: "interactive",
    interactive: {
      type: "button",
      header: imageLink ? { type: "image", image: { link: imageLink } } : undefined,
      body: { text: cut(body, 1024) },
      action: {
        buttons: buttons.slice(0, 3).map((b) => ({ type: "reply", reply: { id: b.id, title: cut(b.title, 20) } })),
      },
    },
  });
}

// sections: [{title, rows:[{id,title,description}]}] (max 10 rows in total)
function sendList(to, body, buttonText, sections) {
  return post({
    to,
    type: "interactive",
    interactive: {
      type: "list",
      body: { text: cut(body, 1024) },
      action: {
        button: cut(buttonText, 20),
        sections: sections.map((s) => ({
          title: cut(s.title, 24),
          rows: s.rows.slice(0, 10).map((r) => ({
            id: r.id,
            title: cut(r.title, 24),
            description: r.description ? cut(r.description, 72) : undefined,
          })),
        })),
      },
    },
  });
}

async function uploadMedia(buffer, mime, filename) {
  const form = new FormData();
  form.append("messaging_product", "whatsapp");
  form.append("type", mime);
  form.append("file", new Blob([buffer], { type: mime }), filename);
  const r = await fetch(`${base()}/${keys().phoneId}/media`, { method: "POST", headers: authH(), body: form });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || !data.id) throw new Error(`media upload failed ${r.status}: ${JSON.stringify(data).slice(0, 300)}`);
  return data.id;
}

async function sendDocument(to, buffer, filename, caption) {
  const id = await uploadMedia(buffer, "application/pdf", filename);
  return post({ to, type: "document", document: { id, filename, caption } });
}

async function sendImageBuffer(to, buffer, mime, caption) {
  const id = await uploadMedia(buffer, mime || "image/jpeg", "photo.jpg");
  return post({ to, type: "image", image: { id, caption } });
}

// Incoming photo -> { buffer, mime }
async function downloadMedia(mediaId) {
  const meta = await fetch(`${base()}/${mediaId}`, { headers: authH() }).then((r) => r.json());
  if (!meta.url) throw new Error("no media url: " + JSON.stringify(meta).slice(0, 200));
  const r = await fetch(meta.url, { headers: authH() });
  if (!r.ok) throw new Error("media download " + r.status);
  return { buffer: Buffer.from(await r.arrayBuffer()), mime: meta.mime_type || r.headers.get("content-type") || "image/jpeg" };
}

// Blue ticks + "typing..." (lasts up to ~25s or until we reply)
function typing(messageId) {
  post({ status: "read", message_id: messageId, typing_indicator: { type: "text" } }).catch(() => {});
}

// Blue ticks only (no "typing...")
function markRead(messageId) {
  post({ status: "read", message_id: messageId }).catch(() => {});
}

// Raw Graph API call (used by the admin page to set up phone numbers)
async function graph(path, method = "GET", body) {
  const r = await fetch(`${base()}/${path}`, {
    method,
    headers: { ...authH(), ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  return r.ok ? j : { error: j.error?.error_user_msg || j.error?.message || `HTTP ${r.status}` };
}

module.exports = { graph, sendTemplate, lastErrorIsWindowClosed, markRead, sendText, sendImage, sendButtons, sendList, sendDocument, sendImageBuffer, downloadMedia, typing };
