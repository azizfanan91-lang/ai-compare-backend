require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');

const authRoutes = require('./authRoutes');
const chatRoutes = require('./chatRoutes');
const adminRoutes = require('./adminRoutes');
const paymentRoutes = require('./paymentRoutes');
const imageRoutes = require('./imageRoutes');
const savedRoutes = require('./savedRoutes');
const agentRoutes = require('./agentRoutes');

const app = express();

// Render كيحط proxy قدام السيرفر: بلا هادي rate limit والمعاينة كيشوفو IP ديال Render
app.set('trust proxy', 1);

app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false,
  crossOriginResourcePolicy: { policy: 'cross-origin' }
}));

// CORS: allowlist صريحة. أي origin خارجها كيتخطى بلا Access-Control-Allow-Origin (بلا error)
const allowedOrigins = [
  'https://usequerymix.com',
  'https://www.usequerymix.com',
  'https://querymix.pages.dev'
];
app.use(cors({
  origin(origin, cb) {
    // بلا Origin (curl, health check, server-to-server) => كيدوز كيف كان
    if (!origin) return cb(null, true);
    // origin مسموح => كيرجع نفس origin؛ غير مسموح => بلا header
    return cb(null, allowedOrigins.includes(origin));
  },
  methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
  // credentials ما كيناش: الفرونت كيستعمل Authorization: Bearer، بلا cookies
}));

// الحجم كيسع النصوص الطويلة + النتائج المحفوظة (100000 حرف)
app.use(express.json({ limit: '1mb' }));

const mk = (windowMs, max) => rateLimit({
  windowMs, max, standardHeaders: true, legacyHeaders: false,
  message: { error: 'طلبات بزاف، عاود جرب من بعد شوية' }
});
app.use('/api/auth', mk(15 * 60 * 1000, 30));
app.use('/api/auth/forgot', mk(15 * 60 * 1000, 5));
app.use('/api/auth/reset', mk(15 * 60 * 1000, 10));
app.use('/api/admin', mk(15 * 60 * 1000, 30));
app.use('/api', mk(60 * 1000, 120));

app.use('/api/auth', authRoutes);
app.use('/api', chatRoutes);                 // /usage /preview /chat
app.use('/api/admin', adminRoutes);
app.use('/api/payment', paymentRoutes);
app.use('/api/images', imageRoutes);         // /models /usage /generate
app.use('/api/saved-results', savedRoutes);
app.use('/api/agents', agentRoutes);

// خفيف: لـ cron-job / UptimeRobot، ما كيمس DB
app.get('/health', (req, res) => res.status(200).send('ok'));

app.get('/', (req, res) => {
  res.json({ status: 'ok', message: 'AI Compare Backend خدام' });
});

app.use((err, req, res, next) => {
  console.error(err.message);
  res.status(err.message === 'Origin غير مسموح' ? 403 : 500).json({ error: 'وقع مشكل فالسيرفر' });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`السيرفر خدام على http://localhost:${PORT}`));
