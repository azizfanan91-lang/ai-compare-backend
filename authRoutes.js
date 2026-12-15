const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const db = require('./database');
const rateLimit = require('express-rate-limit');

const router = express.Router();

// صلاحية الجلسة: 7 أيام بدل 30 (تقدر تبدلها من Render بـ JWT_EXPIRES_IN، مثلا 14d)
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '7d';
const MIN_PASSWORD = 8;
const MAX_PASSWORD = 72;          // bcrypt كيقطع كلمات السر لـ 72 بايت
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

// hash وهمي: كنقارنو بيه ملي الإيميل ماكاينش، باش وقت الجواب ما يكشفش واش الإيميل مسجل
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 10);

function normalizeEmail(value) {
  return String(value || '').trim().toLowerCase();
}

function signToken(userId) {
  return jwt.sign({ userId }, process.env.JWT_SECRET, { expiresIn: JWT_EXPIRES_IN, algorithm: 'HS256' });
}

router.post('/signup', async (req, res) => {
  const email = normalizeEmail(req.body && req.body.email);
  const password = req.body && req.body.password;
  if (!email || typeof password !== 'string' || !password) {
    return res.status(400).json({ error: 'خاصك تعمر الإيميل وكلمة السر' });
  }
  if (email.length > 254 || !EMAIL_RE.test(email)) {
    return res.status(400).json({ error: 'الإيميل ماشي صحيح' });
  }
  if (password.length < MIN_PASSWORD) {
    return res.status(400).json({ error: `كلمة السر خاصها تكون ${MIN_PASSWORD} حروف/أرقام على الأقل` });
  }
  if (Buffer.byteLength(password) > MAX_PASSWORD) {
    return res.status(400).json({ error: 'كلمة السر طويلة بزاف' });
  }
  try {
    const existing = await db.query('SELECT id FROM users WHERE LOWER(email) = $1', [email]);
    if (existing.rows.length > 0) {
      return res.status(409).json({ error: 'هاد الإيميل مسجل من قبل' });
    }
    const passwordHash = await bcrypt.hash(password, 10);
    const result = await db.query(
      'INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id',
      [email, passwordHash]
    );
    // الحساب كيبدا "غير مؤكد": كنصيفطو رابط التأكيد (بلا await: التسجيل ما كيتعطلش إلا فشل الإيميل)
    issueVerification(result.rows[0].id, email, normLang(req.body && req.body.lang))
      .catch(e => console.error('خطأ فإرسال التأكيد:', e.message));
    res.json({ token: signToken(result.rows[0].id), email, is_premium: false, email_verified: false });
  } catch (err) {
    // تسجيلين فـ نفس اللحظة بنفس الإيميل
    if (err && err.code === '23505') {
      return res.status(409).json({ error: 'هاد الإيميل مسجل من قبل' });
    }
    console.error('خطأ فـ التسجيل:', err.message);
    res.status(500).json({ error: 'وقع مشكل فالسيرفر، جرب مرة أخرى' });
  }
});

router.post('/login', async (req, res) => {
  const email = normalizeEmail(req.body && req.body.email);
  const password = req.body && req.body.password;
  if (!email || typeof password !== 'string' || !password) {
    return res.status(400).json({ error: 'خاصك تعمر الإيميل وكلمة السر' });
  }
  if (Buffer.byteLength(password) > MAX_PASSWORD) {
    return res.status(401).json({ error: 'الإيميل ولا كلمة السر غالطين' });
  }
  try {
    const result = await db.query(
      'SELECT id, email, password_hash, is_premium, email_verified_at FROM users WHERE LOWER(email) = $1',
      [email]
    );
    const user = result.rows[0];
    const valid = await bcrypt.compare(password, user ? user.password_hash : DUMMY_HASH);
    if (!user || !valid) return res.status(401).json({ error: 'الإيميل ولا كلمة السر غالطين' });
    res.json({ token: signToken(user.id), email: user.email, is_premium: !!user.is_premium, email_verified: !!user.email_verified_at });
  } catch (err) {
    console.error('خطأ فـ الدخول:', err.message);
    res.status(500).json({ error: 'وقع مشكل فالسيرفر، جرب مرة أخرى' });
  }
});

// ================= نسيت كلمة السر =================
const RESET_TTL_MIN = 60;              // صلاحية الرابط: ساعة
const RESET_MAX_PER_HOUR = 3;          // 3 طلبات فالساعة لكل حساب
const FRONTEND_URL = (process.env.FRONTEND_URL || 'https://usequerymix.com').replace(/\/+$/, '');
const MAIL_FROM = process.env.MAIL_FROM || 'QueryMix <onboarding@resend.dev>';

const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex');

const MAIL = {
  ar: { subject: 'إعادة تعيين كلمة السر ديال QueryMix',
        body: (url) => `<div dir="rtl" style="font-family:Tahoma,Arial,sans-serif;line-height:1.8"><p>توصلنا بطلب باش تبدل كلمة السر ديالك فـ QueryMix.</p><p><a href="${url}" style="display:inline-block;background:#4A2490;color:#fff;padding:12px 22px;border-radius:10px;text-decoration:none;font-weight:bold">بدل كلمة السر</a></p><p>الرابط صالح لمدة ساعة وحدة. إلا ما طلبتيش هادشي، تجاهل هاد الرسالة وكلمة السر ديالك ما غاديش تتبدل.</p></div>` },
  fr: { subject: 'Réinitialisation de votre mot de passe QueryMix',
        body: (url) => `<div style="font-family:Arial,sans-serif;line-height:1.7"><p>Nous avons reçu une demande de réinitialisation de votre mot de passe QueryMix.</p><p><a href="${url}" style="display:inline-block;background:#4A2490;color:#fff;padding:12px 22px;border-radius:10px;text-decoration:none;font-weight:bold">Changer le mot de passe</a></p><p>Ce lien est valable 1 heure. Si vous n'êtes pas à l'origine de cette demande, ignorez ce message : votre mot de passe ne sera pas modifié.</p></div>` },
  en: { subject: 'Reset your QueryMix password',
        body: (url) => `<div style="font-family:Arial,sans-serif;line-height:1.7"><p>We received a request to reset your QueryMix password.</p><p><a href="${url}" style="display:inline-block;background:#4A2490;color:#fff;padding:12px 22px;border-radius:10px;text-decoration:none;font-weight:bold">Reset password</a></p><p>This link is valid for 1 hour. If you didn't request this, ignore this email and your password will not change.</p></div>` }
};

async function sendResetEmail(to, url, lang) {
  if (!process.env.RESEND_API_KEY) {
    console.error('RESEND_API_KEY ماشي معرّف: ما تصيفطش الإيميل');
    return;
  }
  const m = MAIL[lang] || MAIL.ar;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + process.env.RESEND_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: MAIL_FROM, to: [to], subject: m.subject, html: m.body(url) }),
      signal: ctrl.signal
    });
    if (!r.ok) console.error('Resend رفض الإرسال:', r.status, (await r.text()).slice(0, 200));
  } catch (err) {
    console.error('خطأ فإرسال الإيميل:', err.message);
  } finally {
    clearTimeout(timer);
  }
}

// نفس الجواب دايما (باش ما نكشفوش واش الإيميل مسجل)
router.post('/forgot', async (req, res) => {
  const email = normalizeEmail(req.body && req.body.email);
  const lang = ['ar', 'fr', 'en'].includes(req.body && req.body.lang) ? req.body.lang : 'ar';
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
    return res.status(400).json({ error: 'الإيميل ماشي صحيح' });
  }
  try {
    const u = await db.query('SELECT id FROM users WHERE LOWER(email) = $1', [email]);
    const user = u.rows[0];
    if (user) {
      const recent = await db.query(
        "SELECT COUNT(*)::int AS n FROM password_resets WHERE user_id = $1 AND created_at > NOW() - INTERVAL '1 hour'",
        [String(user.id)]
      );
      if (recent.rows[0].n < RESET_MAX_PER_HOUR) {
        const raw = crypto.randomBytes(32).toString('hex');
        await db.query(
          `INSERT INTO password_resets (user_id, token_hash, expires_at)
           VALUES ($1, $2, NOW() + ($3 || ' minutes')::interval)`,
          [String(user.id), sha256(raw), String(RESET_TTL_MIN)]
        );
        // بلا await: باش وقت الجواب يبقى نفسو سواء كان الإيميل مسجل ولا لا
        sendResetEmail(email, `${FRONTEND_URL}/#reset=${raw}`, lang);
      }
    }
  } catch (err) {
    console.error('خطأ فـ forgot:', err.message);
  }
  res.json({ ok: true });
});

router.post('/reset', async (req, res) => {
  const tokenRaw = String((req.body && req.body.token) || '');
  const password = req.body && req.body.password;
  if (!/^[a-f0-9]{64}$/.test(tokenRaw)) {
    return res.status(400).json({ error: 'الرابط ماشي صالح ولا سالا' });
  }
  if (typeof password !== 'string' || password.length < MIN_PASSWORD) {
    return res.status(400).json({ error: `كلمة السر خاصها تكون ${MIN_PASSWORD} حروف/أرقام على الأقل` });
  }
  if (Buffer.byteLength(password) > MAX_PASSWORD) {
    return res.status(400).json({ error: 'كلمة السر طويلة بزاف' });
  }
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    // كنستهلكو التوكن بشكل ذري: مرة وحدة فقط
    const used = await client.query(
      `UPDATE password_resets SET used_at = NOW()
       WHERE token_hash = $1 AND used_at IS NULL AND expires_at > NOW()
       RETURNING user_id`,
      [sha256(tokenRaw)]
    );
    if (used.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'الرابط ماشي صالح ولا سالا' });
    }
    const userId = used.rows[0].user_id;
    const hash = await bcrypt.hash(password, 10);
    await client.query('UPDATE users SET password_hash = $1 WHERE id::text = $2', [hash, userId]);
    await client.query('DELETE FROM password_resets WHERE user_id = $1', [userId]);
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (e) {}
    console.error('خطأ فـ reset:', err.message);
    res.status(500).json({ error: 'وقع مشكل فالسيرفر، جرب مرة أخرى' });
  } finally {
    client.release();
  }
});

// ================= تأكيد الإيميل =================
// بلا تأكيد: الحساب كيخدم (دخول + التجربة المجانية) ولكن عمرو ما كياخد Premium.
const VERIFY_TTL_HOURS = 24;            // صلاحية رابط التأكيد
const VERIFY_MAX_PER_HOUR = 3;          // 3 رسائل فالساعة لكل حساب
const API_PUBLIC_URL = (process.env.API_PUBLIC_URL || 'https://ai-compare-backend-x063.onrender.com').replace(/\/+$/, '');

const VERIFY_MAIL = {
  ar: { subject: 'أكد الإيميل ديالك فـ QueryMix',
        body: (url) => `<div dir="rtl" style="font-family:Tahoma,Arial,sans-serif;line-height:1.8"><p>مرحبا بك فـ QueryMix! أكد الإيميل ديالك باش نقدرو نفعلو ليك الاشتراك.</p><p><a href="${url}" style="display:inline-block;background:#4A2490;color:#fff;padding:12px 22px;border-radius:10px;text-decoration:none;font-weight:bold">أكد الإيميل</a></p><p>الرابط صالح لمدة 24 ساعة ويخدم مرة وحدة. إلا ما سجلتيش فـ QueryMix، تجاهل هاد الرسالة.</p></div>` },
  fr: { subject: 'Confirmez votre adresse e-mail QueryMix',
        body: (url) => `<div style="font-family:Arial,sans-serif;line-height:1.7"><p>Bienvenue sur QueryMix ! Confirmez votre adresse e-mail pour pouvoir activer votre abonnement.</p><p><a href="${url}" style="display:inline-block;background:#4A2490;color:#fff;padding:12px 22px;border-radius:10px;text-decoration:none;font-weight:bold">Confirmer l'e-mail</a></p><p>Ce lien est valable 24 heures et ne fonctionne qu'une fois. Si vous ne vous êtes pas inscrit sur QueryMix, ignorez ce message.</p></div>` },
  en: { subject: 'Confirm your QueryMix email',
        body: (url) => `<div style="font-family:Arial,sans-serif;line-height:1.7"><p>Welcome to QueryMix! Confirm your email address so we can activate your subscription.</p><p><a href="${url}" style="display:inline-block;background:#4A2490;color:#fff;padding:12px 22px;border-radius:10px;text-decoration:none;font-weight:bold">Confirm email</a></p><p>This link is valid for 24 hours and works once. If you didn't sign up for QueryMix, ignore this message.</p></div>` }
};

const VERIFY_PAGE = {
  ok:   { title: 'Email confirmed ✅ · تم تأكيد الإيميل · E-mail confirmé', status: 200 },
  fail: { title: 'Invalid or expired link · الرابط ماشي صالح ولا سالا · Lien invalide ou expiré', status: 400 }
};
function verifyPage(kind) {
  const p = VERIFY_PAGE[kind];
  const hint = kind === 'ok'
    ? 'You can now return to QueryMix. · رجع لـ QueryMix. · Retournez sur QueryMix.'
    : 'Log in to QueryMix and request a new confirmation email. · دخل لـ QueryMix وطلب رسالة جديدة. · Connectez-vous et demandez un nouvel e-mail.';
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>QueryMix</title></head><body style="font-family:Arial,Tahoma,sans-serif;background:#080D1C;color:#fff;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;padding:16px"><main style="max-width:480px;text-align:center;line-height:1.8"><h1 style="font-size:22px">${p.title}</h1><p>${hint}</p><p><a href="${FRONTEND_URL}" style="color:#22D3EE">${FRONTEND_URL.replace(/^https?:\/\//, '')}</a></p></main></body></html>`;
}

// إرسال عام (Resend). بلا RESEND_API_KEY: warning واضح وبلا crash.
async function sendMail(to, subject, html) {
  if (!process.env.RESEND_API_KEY) {
    console.warn('RESEND_API_KEY ماشي معرّف: إيميل التأكيد ما تصيفطش (التسجيل خدام عادي)');
    return;
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + process.env.RESEND_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: MAIL_FROM, to: [to], subject, html }),
      signal: ctrl.signal
    });
    if (!r.ok) console.error('Resend رفض إيميل التأكيد:', r.status, (await r.text()).slice(0, 200));
  } catch (err) {
    console.error('خطأ فإرسال إيميل التأكيد:', err.message);
  } finally {
    clearTimeout(timer);
  }
}

const normLang = (v) => (['ar', 'fr', 'en'].includes(v) ? v : 'en');

// كيصاوب توكن جديد (كيتخزن غير الـ hash) وكيصيفط الرابط
async function issueVerification(userId, email, lang) {
  const raw = crypto.randomBytes(32).toString('hex');
  await db.query(
    'DELETE FROM email_verifications WHERE user_id = $1 AND (used_at IS NOT NULL OR expires_at < NOW())',
    [userId]
  );
  await db.query(
    `INSERT INTO email_verifications (user_id, token_hash, expires_at)
     VALUES ($1, $2, NOW() + ($3 || ' hours')::interval)`,
    [userId, sha256(raw), String(VERIFY_TTL_HOURS)]
  );
  const m = VERIFY_MAIL[lang] || VERIFY_MAIL.en;
  await sendMail(email, m.subject, m.body(`${API_PUBLIC_URL}/api/auth/verify?token=${raw}`));
}

// GET /api/auth/verify?token=...  (توكن واحد، مرة وحدة، 24 ساعة)
router.get('/verify', async (req, res) => {
  res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'Content-Type': 'text/html; charset=utf-8' });
  const tokenRaw = String((req.query && req.query.token) || '');
  if (!/^[a-f0-9]{64}$/.test(tokenRaw)) return res.status(400).send(verifyPage('fail'));
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    // كنستهلكو التوكن بشكل ذري: مرة وحدة فقط
    const used = await client.query(
      `UPDATE email_verifications SET used_at = NOW()
       WHERE token_hash = $1 AND used_at IS NULL AND expires_at > NOW()
       RETURNING user_id`,
      [sha256(tokenRaw)]
    );
    if (used.rows.length === 0) { await client.query('ROLLBACK'); return res.status(400).send(verifyPage('fail')); }
    const userId = used.rows[0].user_id;
    // هاد الـ UPDATE كيقفل صف المستخدم: الـ webhook ديال Gumroad كيتسنى
    const u = await client.query(
      'UPDATE users SET email_verified_at = COALESCE(email_verified_at, NOW()) WHERE id = $1 RETURNING email',
      [userId]
    );
    if (u.rows.length === 0) { await client.query('ROLLBACK'); return res.status(400).send(verifyPage('fail')); }
    // إلا كان شراء Gumroad معلّق لهاد الإيميل: كنفعلوه دابا
    const pending = await client.query(
      'DELETE FROM pending_premium WHERE email = $1 RETURNING subscription_id',
      [String(u.rows[0].email).toLowerCase()]
    );
    if (pending.rows.length > 0) {
      await client.query(
        'UPDATE users SET is_premium = 1, gumroad_subscription_id = $1 WHERE id = $2',
        [pending.rows[0].subscription_id, userId]
      );
    }
    await client.query('COMMIT');
    res.send(verifyPage('ok'));
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (e) {}
    console.error('خطأ فـ verify:', err.message);
    res.status(500).send(verifyPage('fail'));
  } finally {
    client.release();
  }
});

// POST /api/auth/resend-verification  (حد خاص: 5 طلبات/15 دقيقة لكل IP + 3/ساعة لكل حساب)
const resendLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 5, standardHeaders: true, legacyHeaders: false,
  message: { error: 'طلبات بزاف، عاود جرب من بعد شوية' }
});
// نفس الجواب دايما (باش ما نكشفوش واش الإيميل مسجل ولا مؤكد)
router.post('/resend-verification', resendLimiter, async (req, res) => {
  const email = normalizeEmail(req.body && req.body.email);
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
    return res.status(400).json({ error: 'الإيميل ماشي صحيح' });
  }
  try {
    const u = await db.query('SELECT id, email_verified_at FROM users WHERE LOWER(email) = $1', [email]);
    const user = u.rows[0];
    if (user && !user.email_verified_at) {
      const recent = await db.query(
        "SELECT COUNT(*)::int AS n FROM email_verifications WHERE user_id = $1 AND created_at > NOW() - INTERVAL '1 hour'",
        [user.id]
      );
      if (recent.rows[0].n < VERIFY_MAX_PER_HOUR) {
        // بلا await: باش وقت الجواب يبقى نفسو
        issueVerification(user.id, email, normLang(req.body && req.body.lang))
          .catch(err => console.error('خطأ فـ resend-verification:', err.message));
      }
    }
  } catch (err) {
    console.error('خطأ فـ resend-verification:', err.message);
  }
  res.json({ ok: true });
});

module.exports = router;
