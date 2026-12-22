// Postgres connection and the schema. Every table that holds shop data has a shop_id.

const { Pool } = require("pg");

const { DATABASE_URL } = process.env;
if (!DATABASE_URL) throw new Error("DATABASE_URL is required (Postgres, e.g. a free Neon database)");

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: /localhost|127\.0\.0\.1/.test(DATABASE_URL) ? false : { rejectUnauthorized: false },
  max: Number(process.env.DB_POOL_MAX || 10),
  connectionTimeoutMillis: 15000,
  idleTimeoutMillis: 60000,
});

// Migrations run in order, once each. Add new ones at the end; never edit an old one.
const MIGRATIONS = [
  `CREATE TABLE shops (
     id TEXT PRIMARY KEY,
     slug TEXT UNIQUE NOT NULL,
     name TEXT NOT NULL,
     status TEXT NOT NULL DEFAULT 'trial',          -- trial | active | paused
     plan TEXT NOT NULL DEFAULT 'growth',
     trial_ends_at TIMESTAMPTZ,
     phone_number_id TEXT UNIQUE,                   -- WhatsApp Phone Number ID (routes webhooks)
     secrets JSONB NOT NULL DEFAULT '{}',           -- encrypted: wa_token, app_secret, gemini_key
     settings JSONB NOT NULL DEFAULT '{}',          -- not secret: waba_id, verify_token, owner_numbers
     created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE users (
     id TEXT PRIMARY KEY,
     email TEXT UNIQUE NOT NULL,                    -- stored lower-case
     name TEXT NOT NULL DEFAULT '',
     password_hash TEXT NOT NULL,
     is_super BOOLEAN NOT NULL DEFAULT false,       -- Syeta Labs staff (super admin)
     disabled BOOLEAN NOT NULL DEFAULT false,
     ver INTEGER NOT NULL DEFAULT 1,                -- bumped to log the user out everywhere
     failed_logins INTEGER NOT NULL DEFAULT 0,
     locked_until TIMESTAMPTZ,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE memberships (
     user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     shop_id TEXT NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
     role TEXT NOT NULL,                            -- owner | manager | staff
     created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     PRIMARY KEY (user_id, shop_id)
   )`,
  // Shop data the bot already keeps as JSON documents (sessions, orders, settings, catalog,
  // images, slips). Phase 3 moves the catalog into its own tables.
  `CREATE TABLE shop_kv (
     shop_id TEXT NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
     k TEXT NOT NULL,
     v JSONB NOT NULL,
     updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     PRIMARY KEY (shop_id, k)
   )`,
  `CREATE INDEX shop_kv_recent ON shop_kv (shop_id, updated_at DESC)`,
  `CREATE TABLE audit_log (
     id BIGSERIAL PRIMARY KEY,
     at TIMESTAMPTZ NOT NULL DEFAULT now(),
     user_id TEXT,
     shop_id TEXT,
     action TEXT NOT NULL,
     detail JSONB NOT NULL DEFAULT '{}'
   )`,
];

async function migrate() {
  const c = await pool.connect();
  try {
    await c.query("SELECT pg_advisory_lock(4815162342)"); // one server migrates at a time
    await c.query("CREATE TABLE IF NOT EXISTS schema_migrations (n INTEGER PRIMARY KEY, at TIMESTAMPTZ DEFAULT now())");
    const done = new Set((await c.query("SELECT n FROM schema_migrations")).rows.map((r) => r.n));
    for (let i = 0; i < MIGRATIONS.length; i++) {
      if (done.has(i + 1)) continue;
      await c.query("BEGIN");
      try {
        await c.query(MIGRATIONS[i]);
        await c.query("INSERT INTO schema_migrations(n) VALUES($1)", [i + 1]);
        await c.query("COMMIT");
      } catch (e) {
        await c.query("ROLLBACK");
        throw e;
      }
    }
  } finally {
    await c.query("SELECT pg_advisory_unlock(4815162342)").catch(() => {});
    c.release();
  }
}

const ready = migrate();
const query = async (sql, params) => { await ready; return pool.query(sql, params); };

module.exports = { pool, query, ready };
