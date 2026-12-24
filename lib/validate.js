// Form checks shared by the dashboard routes and the HTML inputs.
// Each check returns { value } or { error } with a message a shop owner can act on.

const PHONE_HINT = "Use the full number with country code, like +94 77 123 4567";

// Phone numbers must include the country code. Returns digits only (e.g. "94771234567").
function phone(v, { label = "Phone number", required = false } = {}) {
  let s = String(v ?? "").trim();
  if (!s) return required ? { error: `${label} is required. ${PHONE_HINT}.` } : { value: "" };
  s = s.replace(/[\s\-().]/g, "");
  if (s.startsWith("00")) s = "+" + s.slice(2);
  if (!/^\+?\d+$/.test(s)) return { error: `${label} can only have digits, spaces and a + at the start. ${PHONE_HINT}.` };
  const d = s.replace(/^\+/, "");
  if (d.startsWith("0")) return { error: `${label} needs the country code instead of the first 0. ${PHONE_HINT}.` };
  if (d.length < 10 || d.length > 15) return { error: `${label} looks too ${d.length < 10 ? "short" : "long"}. ${PHONE_HINT}.` };
  if (d.startsWith("94") && d.length !== 11) return { error: `${label}: Sri Lankan numbers have 9 digits after +94. ${PHONE_HINT}.` };
  return { value: d };
}
// "+94 77 123 4567" for showing a stored number
function prettyPhone(d) {
  d = String(d || "").replace(/\D/g, "");
  if (d.startsWith("94") && d.length === 11) return `+94 ${d.slice(2, 4)} ${d.slice(4, 7)} ${d.slice(7)}`;
  return d ? "+" + d : "";
}
// A comma- or line-separated list of phone numbers
function phoneList(v, opts = {}) {
  const parts = String(v ?? "").split(/[,;\n]+/).map((x) => x.trim()).filter(Boolean);
  const out = [];
  for (const p of parts) {
    const r = phone(p, opts);
    if (r.error) return { error: `"${p}": ${r.error}` };
    if (!out.includes(r.value)) out.push(r.value);
  }
  if (opts.required && !out.length) return { error: `${opts.label || "Phone number"} is required. ${PHONE_HINT}.` };
  return { value: out };
}
function email(v, { label = "Email", required = true } = {}) {
  const s = String(v ?? "").trim().toLowerCase();
  if (!s) return required ? { error: `${label} is required.` } : { value: "" };
  if (s.length > 200 || !/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(s)) return { error: `${label} doesn't look right. Use a format like name@example.com.` };
  return { value: s };
}
// Non-negative number. Blank gives def (or an error when required).
function num(v, { label = "Number", required = false, def = 0, min = 0, max = 1e9, int = false } = {}) {
  const s = String(v ?? "").trim().replace(/,/g, "");
  if (s === "") return required ? { error: `${label} is required.` } : { value: def };
  const n = Number(s);
  if (!Number.isFinite(n)) return { error: `${label} must be a number.` };
  if (int && !Number.isInteger(n)) return { error: `${label} must be a whole number.` };
  if (n < min) return { error: `${label} can't be less than ${min}.` };
  if (n > max) return { error: `${label} can't be more than ${max.toLocaleString("en-US")}.` };
  return { value: n };
}
function text(v, { label = "This field", required = false, min = 0, max = 500 } = {}) {
  const s = String(v ?? "").trim();
  if (!s) return required ? { error: `${label} is required.` } : { value: "" };
  if (s.length < min) return { error: `${label} needs at least ${min} characters.` };
  if (s.length > max) return { error: `${label} can be at most ${max} characters.` };
  return { value: s };
}
// Web link: adds https:// when missing; only http(s) links with a real domain.
function url(v, { label = "Link" } = {}) {
  const s = String(v ?? "").trim();
  if (!s) return { value: "" };
  const full = /^https?:\/\//i.test(s) ? s : /^[a-z][a-z0-9+.-]*:/i.test(s) ? "" : "https://" + s;
  try {
    const u = new URL(full);
    if ((u.protocol === "https:" || u.protocol === "http:") && /\.[a-z]{2,}$/i.test(u.hostname)) return { value: u.href };
  } catch {}
  return { error: `${label} doesn't look like a web address. Use a format like facebook.com/yourshop.` };
}

// Runs several checks; returns { values, error } with the first error.
function all(checks) {
  const values = {};
  for (const [k, r] of Object.entries(checks)) {
    if (r.error) return { error: r.error, field: k };
    values[k] = r.value;
  }
  return { values };
}

// HTML attributes for a phone input that browsers check before sending
const PHONE_ATTRS = `type="tel" inputmode="tel" autocomplete="tel" pattern="\\s*(\\+|00)[1-9][\\d\\s\\-]{8,18}\\s*" placeholder="+94 77 123 4567" title="${PHONE_HINT}"`;

module.exports = { phone, prettyPhone, phoneList, email, num, text, url, all, PHONE_HINT, PHONE_ATTRS };
