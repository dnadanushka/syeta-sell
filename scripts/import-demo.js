// Copy the old single-shop bot (whatsapp-ai-bot) into Syeta Sell as one shop.
//   OLD_DATABASE_URL=<old Neon URL> DATABASE_URL=<new URL> MASTER_KEY=<key> \
//   node scripts/import-demo.js --name "Lanka Bag House" --owner-email you@example.com [--owner-numbers 9477...]
// Copies every row of the old kv table (orders, customers, chats, catalog, settings, photos) into the new
// shop. It never writes to the old database. Run it once; running again refuses if the shop exists.
const { Client } = require("pg");
const platform = require("../lib/platform");
const db = require("../lib/db");

const arg = (k, d) => { const i = process.argv.indexOf("--" + k); return i > 0 ? process.argv[i + 1] : d; };

(async () => {
  const oldUrl = process.env.OLD_DATABASE_URL;
  if (!oldUrl) throw new Error("Set OLD_DATABASE_URL to the old bot's database.");
  const name = arg("name", "Lanka Bag House");
  const email = arg("owner-email");
  if (!email) throw new Error("Pass --owner-email (the person who will log in to this shop).");
  await db.ready;
  if (await platform.shopIdBySlug(platform.slugify(name))) throw new Error(`A shop called "${name}" already exists.`);

  const old = new Client({ connectionString: oldUrl, ssl: /localhost|127\.0\.0\.1/.test(oldUrl) ? false : { rejectUnauthorized: false } });
  await old.connect();
  const { rows } = await old.query("SELECT k, v, updated_at FROM kv");
  await old.end();

  const owners = String(arg("owner-numbers", "")).split(/[,\s]+/).filter(Boolean);
  const t = await platform.createShop({ name, ownerNumbers: owners, seed: "none" });
  const skip = new Set(["cfg:users"]); // old dashboard logins are replaced by real accounts
  let n = 0;
  for (const r of rows) {
    if (skip.has(r.k) || r.k.startsWith("user:")) continue;
    await db.query(
      "INSERT INTO shop_kv(shop_id,k,v,updated_at) VALUES($1,$2,$3,$4) ON CONFLICT(shop_id,k) DO UPDATE SET v=EXCLUDED.v, updated_at=EXCLUDED.updated_at",
      [t.id, r.k, JSON.stringify(r.v), r.updated_at]
    );
    n++;
  }
  let user = await platform.getUserByEmail(email);
  let pw;
  if (!user) {
    pw = require("crypto").randomBytes(9).toString("base64url");
    user = await platform.createUser({ email, name: "Owner", password: pw });
  }
  await platform.addMember(user.id, t.id, "owner");
  console.log(`Imported ${n} records into shop "${name}" (id ${t.id}).`);
  console.log(pw ? `Created login ${email} with a temporary password: ${pw}  (change it under My account)` : `Added ${email} as the owner.`);
  console.log("Next: open Settings → WhatsApp in the dashboard and paste this shop's WhatsApp, Meta and Gemini keys.");
  await db.pool.end();
})().catch(async (e) => { console.error("Import failed:", e.message); process.exit(1); });
