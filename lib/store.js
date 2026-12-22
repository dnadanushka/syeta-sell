// Key-value store for the current shop's documents (sessions, orders, settings, catalog, images).
// Every call is scoped to tenant.current(), so a shop only ever sees its own keys.

const db = require("./db");
const tenant = require("./tenant");

const sid = () => tenant.current().id;

module.exports = {
  kind: "postgres",
  async get(k) {
    const r = await db.query("SELECT v FROM shop_kv WHERE shop_id=$1 AND k=$2", [sid(), k]);
    return r.rows[0]?.v ?? null;
  },
  async set(k, v) {
    await db.query(
      `INSERT INTO shop_kv(shop_id,k,v,updated_at) VALUES($1,$2,$3,now())
       ON CONFLICT(shop_id,k) DO UPDATE SET v=EXCLUDED.v, updated_at=now()`,
      [sid(), k, JSON.stringify(v)]
    );
  },
  async del(k) {
    await db.query("DELETE FROM shop_kv WHERE shop_id=$1 AND k=$2", [sid(), k]);
  },
  async list(prefix) {
    const r = await db.query(
      "SELECT v FROM shop_kv WHERE shop_id=$1 AND k LIKE $2 ORDER BY updated_at DESC LIMIT 2000",
      [sid(), prefix.replace(/[\\%_]/g, "\\$&") + "%"]
    );
    return r.rows.map((x) => x.v);
  },
  async incr(k, start) {
    const r = await db.query(
      `INSERT INTO shop_kv(shop_id,k,v) VALUES($1,$2,to_jsonb($3::int))
       ON CONFLICT(shop_id,k) DO UPDATE SET v = to_jsonb((shop_kv.v)::text::int + 1), updated_at=now()
       RETURNING v`,
      [sid(), k, start]
    );
    return Number(r.rows[0].v);
  },
};
