// Encrypts shop secrets (WhatsApp token, app secret, Gemini key) before they go in the database.
// AES-256-GCM with MASTER_KEY, which lives only in the server's environment (Render).
// MASTER_KEY: 64 hex characters (32 bytes), or any random string of 32+ characters (for example the
// value Render generates), which is hashed to 32 bytes. Make one with:
//   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"

const crypto = require("crypto");

let key = null;
function masterKey() {
  if (key) return key;
  const raw = process.env.MASTER_KEY || "";
  if (/^[0-9a-f]{64}$/i.test(raw)) key = Buffer.from(raw, "hex");
  else if (raw.length >= 32) key = crypto.createHash("sha256").update(raw, "utf8").digest();
  else throw new Error("MASTER_KEY must be 64 hex characters or a random string of at least 32 characters");
  return key;
}

function encrypt(plain) {
  if (plain == null || plain === "") return null;
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", masterKey(), iv);
  const ct = Buffer.concat([c.update(String(plain), "utf8"), c.final()]);
  return ["v1", iv.toString("base64"), c.getAuthTag().toString("base64"), ct.toString("base64")].join(":");
}

function decrypt(box) {
  if (!box) return "";
  const [v, iv, tag, ct] = String(box).split(":");
  if (v !== "v1") throw new Error("unknown secret format");
  const d = crypto.createDecipheriv("aes-256-gcm", masterKey(), Buffer.from(iv, "base64"));
  d.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([d.update(Buffer.from(ct, "base64")), d.final()]).toString("utf8");
}

// For showing a saved secret in the dashboard: "••••1a2b"
const mask = (s) => (s ? "••••" + String(s).slice(-4) : "");

module.exports = { encrypt, decrypt, mask };
