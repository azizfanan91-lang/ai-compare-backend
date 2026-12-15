const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

async function init() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      is_premium INTEGER DEFAULT 0,
      stripe_customer_id TEXT,
      paypal_subscription_id TEXT,
      gumroad_subscription_id TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  // إضافة العمود إلا كانت قاعدة البيانات قديمة ومازال ماعندهاش هاد العمود
  await pool.query(`
    ALTER TABLE users ADD COLUMN IF NOT EXISTS gumroad_subscription_id TEXT;
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS usage_log (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      date TEXT NOT NULL,
      count INTEGER DEFAULT 0,
      UNIQUE(user_id, date)
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS image_usage_log (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      date TEXT NOT NULL,
      count INTEGER DEFAULT 0,
      UNIQUE(user_id, date)
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS preview_usage (
      ip TEXT NOT NULL,
      date DATE NOT NULL,
      count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (ip, date)
    );
  `);
  // ---- تأكيد الإيميل ----
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMPTZ;`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS email_verifications (
      id BIGSERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at TIMESTAMPTZ NOT NULL,
      used_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS email_verifications_user_idx ON email_verifications (user_id, created_at);`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS pending_premium (
      email TEXT PRIMARY KEY,
      subscription_id TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  // Supabase: بلا RLS الجداول كتبان للـ API العمومي. الباكند (DATABASE_URL) كيدوز عادي.
  await pool.query(`ALTER TABLE IF EXISTS email_verifications ENABLE ROW LEVEL SECURITY;`);
  await pool.query(`ALTER TABLE IF EXISTS pending_premium ENABLE ROW LEVEL SECURITY;`);
  await pool.query(`ALTER TABLE IF EXISTS preview_usage ENABLE ROW LEVEL SECURITY;`);
  console.log('قاعدة البيانات (Postgres) جاهزة ✅');
}

init().catch(err => console.error('خطأ فـ تجهيز قاعدة البيانات:', err));

module.exports = pool;
