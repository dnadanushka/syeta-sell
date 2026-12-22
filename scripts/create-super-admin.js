// Make (or promote) a Syeta Labs super admin, who can open every shop.
//   DATABASE_URL=... MASTER_KEY=... node scripts/create-super-admin.js you@syetalabs.org "Your Name"
// Prints a temporary password for a new account. Change it under My account after logging in.
const platform = require("../lib/platform");
const db = require("../lib/db");
(async () => {
  const [email, name = "Syeta Labs"] = process.argv.slice(2);
  if (!email) throw new Error("Usage: node scripts/create-super-admin.js <email> [name]");
  await db.ready;
  let u = await platform.getUserByEmail(email), pw;
  if (!u) { pw = require("crypto").randomBytes(9).toString("base64url"); u = await platform.createUser({ email, name, password: pw }); }
  await db.query("UPDATE users SET is_super=true WHERE id=$1", [u.id]);
  console.log(pw ? `Super admin ${email} created. Temporary password: ${pw}` : `${email} is now a super admin.`);
  await db.pool.end();
})().catch((e) => { console.error(e.message); process.exit(1); });
