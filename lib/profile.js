// The public "trust profile" page of a shop: /s/<slug>
const { money } = require("./invoice");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const safeUrl = (u) => {
  try { const x = new URL(u); return /^https?:$/.test(x.protocol) && x.hostname.includes(".") ? x.href : ""; } catch { return ""; }
};

function render(t) {
  const s = t.shop, tr = s.trust || {}, d = s.delivery || {}, pol = s.policies || {};
  const pm = (s.payment_methods || []).map((m) => (m === "cod" ? `Cash on delivery${s.cod_max ? ` (orders up to ${money(s.cod_max)})` : ""}` : "Bank transfer"));
  const wa = (t.owners || [])[0];
  const rows = [
    tr.legal_name && ["Registered name", esc(tr.legal_name)],
    tr.br_number && ["Business registration", esc(tr.br_number)],
    tr.since && ["Selling since", esc(tr.since)],
    s.address && ["Address", esc(s.address)],
    s.hours && ["Hours", esc(s.hours)],
    s.phone && ["Phone", esc(s.phone)],
  ].filter(Boolean);
  const links = [["Facebook", tr.facebook], ["Instagram", tr.instagram], ["TikTok", tr.tiktok], ["Website", tr.website]]
    .filter(([, u]) => safeUrl(u)).map(([n, u]) => `<a href="${esc(u)}" rel="nofollow noopener" target="_blank">${n}</a>`).join(" · ");
  const delivery = [
    `Colombo area ${money(d.colombo_fee || 0)}${d.days_colombo ? `, ${esc(d.days_colombo)}` : ""}`,
    `Outstation ${money(d.outstation_fee || 0)}${d.days_outstation ? `, ${esc(d.days_outstation)}` : ""}`,
    d.mode === "district" && d.districts && Object.keys(d.districts).length ? `Some districts: ${Object.entries(d.districts).map(([k, v]) => `${esc(k)} ${money(v)}`).join(", ")}` : "",
    Number(d.weight?.per_kg) > 0 ? `${money(d.weight.per_kg)} per kg above ${Number(d.weight.included_kg) || 0} kg` : "",
    d.free_over > 0 ? `Free delivery over ${money(d.free_over)}` : "",
    tr.couriers ? `Couriers: ${esc(tr.couriers)}` : "",
  ].filter(Boolean);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(s.name)}</title><meta name="description" content="${esc(s.tagline || s.name)}">
<style>
body{margin:0;font:16px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#f6f7f9;color:#1f2933}
main{max-width:640px;margin:0 auto;padding:24px 16px 48px}
h1{margin:0 0 4px;font-size:28px}h2{font-size:17px;margin:0 0 8px}.tag{color:#52606d;margin:0 0 16px}
.card{background:#fff;border:1px solid #e4e7eb;border-radius:12px;padding:16px;margin:12px 0}
dl{display:grid;grid-template-columns:max-content 1fr;gap:6px 16px;margin:0}dt{color:#52606d}dd{margin:0}
ul{margin:0;padding-left:20px}.btn{display:inline-block;background:#128c7e;color:#fff;text-decoration:none;padding:10px 16px;border-radius:8px;font-weight:600}
.badge{display:inline-block;background:#e6f6f4;color:#0b6b5f;border-radius:999px;padding:2px 10px;font-size:13px;margin-right:6px}
footer{color:#7b8794;font-size:13px;text-align:center;margin-top:24px}
</style></head><body><main>
<h1>${esc(s.name)}</h1>${s.tagline ? `<p class="tag">${esc(s.tagline)}</p>` : ""}
<p>${tr.br_number ? `<span class="badge">Registered business</span>` : ""}${tr.since ? `<span class="badge">Since ${esc(tr.since)}</span>` : ""}</p>
${wa ? `<p><a class="btn" href="https://wa.me/${esc(wa)}">Chat on WhatsApp</a></p>` : ""}
${tr.about ? `<div class="card"><h2>About us</h2><p>${esc(tr.about)}</p></div>` : ""}
${rows.length ? `<div class="card"><h2>Business details</h2><dl>${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("")}</dl></div>` : ""}
<div class="card"><h2>Delivery</h2><ul>${delivery.map((x) => `<li>${x}</li>`).join("")}</ul></div>
<div class="card"><h2>Payment</h2><ul>${pm.map((x) => `<li>${esc(x)}</li>`).join("")}</ul></div>
${pol.returns || pol.warranty ? `<div class="card"><h2>Returns and warranty</h2>${pol.returns ? `<p>${esc(pol.returns)}</p>` : ""}${pol.warranty ? `<p>${esc(pol.warranty)}</p>` : ""}</div>` : ""}
${links ? `<div class="card"><h2>Find us online</h2><p>${links}</p></div>` : ""}
<footer>Shop page by Syeta Sell</footer>
</main></body></html>`;
}
module.exports = { render };
