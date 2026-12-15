const express = require('express');
const crypto = require('crypto');
const multer = require('multer');
const db = require('./database');
const { requireAuth } = require('./authMiddleware');

const limits = require('./usageLimits');

const router = express.Router();
// Gumroad كايبعت الـ Ping بصيغة multipart/form-data
const upload = multer();

const GUMROAD_API = 'https://api.gumroad.com/v2';
// حالات الاشتراك اللي كتعني أن المشترك مازال خالص (حسب توثيق Gumroad)
const ACTIVE_STATUSES = new Set(['alive', 'pending_cancellation', 'pending_failure']);

function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// كنسولو Gumroad مباشرة: الـ Ping وحدو ما كيتصدقش (ما فيهش توقيع)
async function gumroadGet(path) {
  if (!process.env.GUMROAD_ACCESS_TOKEN) throw new Error('GUMROAD_ACCESS_TOKEN ناقص');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const r = await fetch(GUMROAD_API + path, {
      headers: { Authorization: 'Bearer ' + process.env.GUMROAD_ACCESS_TOKEN },
      signal: controller.signal
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok || !data.success) throw new Error('Gumroad API ' + r.status);
    return data;
  } finally {
    clearTimeout(timer);
  }
}

function productMatches(productId) {
  // إلا حطيتي GUMROAD_PRODUCT_ID فـ Render كنفرضو المنتج الصحيح غير
  const expected = process.env.GUMROAD_PRODUCT_ID;
  return !expected || productId === expected;
}

// GET /api/payment/config
router.get('/config', (req, res) => {
  const usageLimits = {
    trialDays: limits.TRIAL_DAYS,
    freeChatDailyLimit: limits.FREE_CHAT_DAILY_LIMIT,
    freeImageDailyLimit: limits.FREE_IMAGE_DAILY_LIMIT,
    premiumImageDailyLimit: limits.PREMIUM_IMAGE_DAILY_LIMIT
  };
  if (!process.env.GUMROAD_PRODUCT_URL) {
    return res.status(500).json({ error: 'الدفع ماشي معمر مزيان فالسيرفر', usageLimits });
  }
  res.json({ productUrl: process.env.GUMROAD_PRODUCT_URL, usageLimits });
});

// GET /api/payment/my-subscription
router.get('/my-subscription', requireAuth, async (req, res) => {
  try {
    const result = await db.query(
      'SELECT is_premium, gumroad_subscription_id FROM users WHERE id = $1',
      [req.userId]
    );
    res.json(result.rows[0] || { is_premium: false, gumroad_subscription_id: null });
  } catch (err) {
    console.error('خطأ فـ my-subscription:', err.message);
    res.status(500).json({ error: 'وقع مشكل فالسيرفر' });
  }
});

async function setPremium(email, on, subscriptionId) {
  if (on) {
    // Premium كيتعطى غير لحساب إيميلو مؤكد. غير هكا: كيتحط فـ pending_premium
    // وكيتفعل أوتوماتيكيا ملي الإيميل يتأكد (authRoutes: GET /verify).
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      // FOR UPDATE: كيتسناو مع عملية التأكيد باش ما يبقاش pending ضايع
      const users = await client.query(
        'SELECT id, email_verified_at FROM users WHERE LOWER(email) = $1 FOR UPDATE',
        [email]
      );
      const verified = users.rows.filter(u => u.email_verified_at);
      let result;
      if (verified.length > 0) {
        const r = await client.query(
          'UPDATE users SET is_premium = 1, gumroad_subscription_id = $1 WHERE id = ANY($2::int[])',
          [subscriptionId, verified.map(u => u.id)]
        );
        result = { rowCount: r.rowCount, pending: false };
      } else {
        await client.query(
          `INSERT INTO pending_premium (email, subscription_id) VALUES ($1, $2)
           ON CONFLICT (email) DO UPDATE SET subscription_id = EXCLUDED.subscription_id, created_at = NOW()`,
          [email, subscriptionId]
        );
        result = { rowCount: 0, pending: true };
      }
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (e) {}
      throw err;
    } finally {
      client.release();
    }
  }
  // الإلغاء: كنمسحو حتى الـ pending ديال نفس الاشتراك
  await db.query(
    'DELETE FROM pending_premium WHERE email = $1 AND (subscription_id = $2::text OR $2::text IS NULL)',
    [email, subscriptionId]
  );
  // الإلغاء كيمس غير الاشتراك المطابق (ولا اللي ما مسجلش ليه معرف)
  return db.query(
    `UPDATE users SET is_premium = 0
     WHERE LOWER(email) = $1 AND (gumroad_subscription_id = $2 OR gumroad_subscription_id IS NULL)`,
    [email, subscriptionId]
  );
}

// ---------- توقيع الـ Ping (اختياري): Gumroad -> Settings -> Advanced -> Sign pings ----------
// الهيدر: X-Gumroad-Signature: t=<unix>,v1=<hex>   و  v1 = HMAC-SHA256(secret, "<t>.<raw body>")
const PING_SIGNATURE_TOLERANCE_SEC = 10 * 60;
function verifyPingSignature(req) {
  const secret = process.env.GUMROAD_PING_SECRET;
  if (!secret) return { ok: true, skipped: true };   // التوقيع مامفعّلش
  const header = String(req.headers['x-gumroad-signature'] || '');
  const t = /(?:^|,)\s*t=(\d{1,12})/.exec(header);
  const v1 = /(?:^|,)\s*v1=([a-f0-9]{64})/i.exec(header);
  if (!t || !v1 || !req.rawBody) return { ok: false, reason: 'ماكاينش توقيع صالح' };
  const age = Math.abs(Math.floor(Date.now() / 1000) - parseInt(t[1], 10));
  if (age > PING_SIGNATURE_TOLERANCE_SEC) return { ok: false, reason: 'توقيع قديم' };
  const expected = crypto.createHmac('sha256', secret)
    .update(t[1] + '.').update(req.rawBody).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(v1[1].toLowerCase());
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, reason: 'توقيع ماشي مطابق' };
  return { ok: true };
}

// POST /api/payment/gumroad-webhook
router.post('/gumroad-webhook',
  express.urlencoded({ extended: true, limit: '100kb', verify: (req, res, buf) => { req.rawBody = buf; } }),
  upload.none(),
  async (req, res) => {
  const body = req.body || {};

  // 0) توقيع الـ Ping (إلا كان GUMROAD_PING_SECRET معرّف)
  const sig = verifyPingSignature(req);
  if (!sig.ok) {
    console.warn('Ping مرفوض:', sig.reason);
    return res.status(403).send('Forbidden');
  }

  // 1) الفحص الأول: seller_id (ماشي كافي وحدو، كنتحققو من Gumroad من بعد)
  if (!process.env.GUMROAD_SELLER_ID || !safeEqual(body.seller_id, process.env.GUMROAD_SELLER_ID)) {
    console.warn('Ping مرفوض: seller_id ماشي مطابق | content-type:', req.headers['content-type'], '| keys:', Object.keys(body).length, '| env set:', !!process.env.GUMROAD_SELLER_ID);
    return res.status(403).send('Forbidden');
  }

  const event = body.resource_name || 'sale';

  try {
    // 2) refund / dispute: كنتحققو من البيع نفسو عند Gumroad
    if (event === 'refund' || event === 'dispute' || event === 'dispute_won') {
      if (!body.sale_id) return res.status(200).send('OK');
      const { sale } = await gumroadGet('/sales/' + encodeURIComponent(body.sale_id));
      if (!sale || !productMatches(sale.product_id)) return res.status(200).send('OK');
      const bad = sale.refunded || sale.chargedback || (sale.disputed && !sale.dispute_won);
      const email = String(sale.email || '').toLowerCase().trim();
      if (bad && email) {
        const r = await setPremium(email, false, sale.subscription_id || null);
        console.log('إلغاء بسبب', event, 'لـ', email, 'rows:', r.rowCount);
      }
      return res.status(200).send('OK');
    }

    // 3) باقي الأحداث (sale, cancellation, ...): الحالة الحقيقية كتجي من Gumroad
    const subscriptionId = body.subscription_id;
    if (!subscriptionId) {
      console.log('Ping بلا subscription_id، تجاهلناه:', event);
      return res.status(200).send('OK');
    }

    const { subscriber } = await gumroadGet('/subscribers/' + encodeURIComponent(subscriptionId));
    console.log('Gumroad product_id:', subscriber && subscriber.product_id, '| فعّل GUMROAD_PRODUCT_ID:', !!process.env.GUMROAD_PRODUCT_ID);
    if (!subscriber || !productMatches(subscriber.product_id)) {
      console.warn('اشتراك ماشي ديال المنتج ديالنا، تجاهلناه');
      return res.status(200).send('OK');
    }

    const email = String(subscriber.email || subscriber.user_email || '').toLowerCase().trim();
    if (!email) return res.status(200).send('OK');

    const active = ACTIVE_STATUSES.has(subscriber.status);
    const r = await setPremium(email, active, subscriptionId);
    if (r.pending) console.warn('Premium معلّق: الإيميل ماشي مؤكد (ولا الحساب ماكايناش بعد). غادي يتفعل أوتوماتيكيا بعد التأكيد');
    else if (r.rowCount === 0) console.warn('ما لقيناش مستخدم مطابق للإيميل ديال الاشتراك');
    else console.log(active ? 'تفعل الاشتراك' : 'تلغى الاشتراك', '| status:', subscriber.status);

    res.status(200).send('OK');
  } catch (err) {
    // 500 باش Gumroad يعاود يبعت الـ Ping بدل ما نضيعو الحدث
    console.error('خطأ فـ gumroad-webhook:', err.message);
    res.status(500).send('Error');
  }
});

module.exports = router;
