import './env.js'; // يجب أن يبقى أول استيراد: يحمّل .env قبل قراءة الإعدادات
import express from 'express';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { query, tx, dbKind, initSchema, ensureTrips, nowLocal, addMinutes, DAY_NAMES } from './db.js';
import { HttpError, rateLimit, normDigits, samePhone } from './util.js';
import { admin } from './admin.js';
import { start as startBot, handleUpdate, webhookSecret, notifyOwner, bookingSummary, sourceLabel } from './bot.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '20kb' }));

// ترويسات أمان أساسية
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'same-origin',
    'Content-Security-Policy':
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
      "font-src https://fonts.gstatic.com; img-src 'self' data:; frame-ancestors 'none'",
  });
  next();
});

const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function newCode() {
  const bytes = crypto.randomBytes(6);
  let s = '';
  for (const b of bytes) s += ALPHABET[b % ALPHABET.length];
  return `DR-${s}`;
}

const TRIP_SELECT = `
  SELECT t.id, t.label, t.service_date, t.checkin_at, t.departs_at, t.price, t.seats_total,
         t.status, (t.run_id IS NULL) AS is_extra,
         c.id AS carrier_id, c.name AS carrier_name,
         t.seats_total - COALESCE((SELECT SUM(b.qty)::int FROM bookings b WHERE b.trip_id = t.id AND b.status = 'confirmed'), 0) AS seats_left
    FROM trips t
    JOIN carriers c ON c.id = t.carrier_id`;

// يضيف وجهات شركة كل رحلة باستعلام واحد
async function withCities(rows) {
  const ids = [...new Set(rows.map((r) => r.carrier_id))];
  const map = new Map();
  if (ids.length) {
    const links = await query(
      `SELECT cc.carrier_id, ci.id, ci.name FROM carrier_cities cc JOIN cities ci ON ci.id = cc.city_id
        WHERE cc.carrier_id = ANY($1::int[]) ORDER BY ci.id`,
      [ids]
    );
    for (const l of links) {
      if (!map.has(l.carrier_id)) map.set(l.carrier_id, []);
      map.get(l.carrier_id).push({ id: l.id, name: l.name });
    }
  }
  return rows.map((r) => ({ ...r, cities: map.get(r.carrier_id) || [] }));
}

// ---------- واجهات API العامة ----------
// لا تلمس قاعدة البيانات عمداً: فحوص الصحة الدورية لن توقظ Neon ولن تستهلك ساعاته المجانية
app.get('/api/health', (req, res) => {
  res.json({ ok: true, db: dbKind, time: nowLocal() });
});

app.get('/api/cities', async (req, res) => {
  res.json(
    await query(
      `SELECT DISTINCT ci.id, ci.name FROM cities ci
         JOIN carrier_cities cc ON cc.city_id = ci.id JOIN carriers c ON c.id = cc.carrier_id
        WHERE c.active ORDER BY ci.id`
    )
  );
});

// الشركات الناقلة مع وجهاتها ومواعيدها الثابتة ورحلاتها الاستثنائية القادمة (للعرض)
app.get('/api/carriers', async (req, res) => {
  const [carriers, runs, links, extras] = await Promise.all([
    query('SELECT id, name, price, seats, note FROM carriers WHERE active ORDER BY id'),
    query('SELECT id, carrier_id, label, days, checkin, depart, next_day FROM carrier_runs ORDER BY id'),
    query('SELECT cc.carrier_id, ci.id, ci.name FROM carrier_cities cc JOIN cities ci ON ci.id = cc.city_id ORDER BY ci.id'),
    query(
      `SELECT carrier_id, label, service_date, checkin_at, departs_at FROM trips
        WHERE run_id IS NULL AND status = 'active' AND departs_at > $1 ORDER BY departs_at`,
      [nowLocal()]
    ),
  ]);
  res.json(
    carriers.map((c) => ({
      ...c,
      runs: runs
        .filter((r) => r.carrier_id === c.id)
        .map((r) => ({
          label: r.label,
          days: r.days.length === 7 ? 'يومياً' : r.days.map((d) => DAY_NAMES[d]).join(' · '),
          checkin: r.checkin,
          depart: r.depart,
          next_day: r.next_day,
        })),
      cities: links.filter((l) => l.carrier_id === c.id).map((l) => ({ id: l.id, name: l.name })),
      extras: extras.filter((e) => e.carrier_id === c.id).slice(0, 5),
    }))
  );
});

app.get('/api/trips', async (req, res) => {
  const to = Number(req.query.to);
  const date = String(req.query.date || '');
  if (!Number.isInteger(to)) throw new HttpError(400, 'اختر الوجهة');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new HttpError(400, 'تاريخ غير صالح');
  const rows = await query(
    `${TRIP_SELECT}
      JOIN carrier_cities cc ON cc.carrier_id = t.carrier_id
     WHERE cc.city_id = $1 AND t.service_date = $2 AND t.departs_at > $3
       AND t.status = 'active' AND c.active
     ORDER BY t.departs_at, t.id`,
    [to, date, nowLocal()]
  );
  res.json(await withCities(rows));
});

app.get('/api/trips/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) throw new HttpError(404, 'الرحلة غير موجودة');
  const [trip] = await query(`${TRIP_SELECT} WHERE t.id = $1 AND t.status = 'active' AND c.active`, [id]);
  if (!trip) throw new HttpError(404, 'الرحلة غير متاحة');
  res.json((await withCities([trip]))[0]);
});

async function loadBooking(code) {
  const [b] = await query(
    `SELECT b.*, ci.name AS city_name FROM bookings b JOIN cities ci ON ci.id = b.city_id WHERE b.code = $1`,
    [String(code).toUpperCase()]
  );
  if (!b) return null;
  const [trip] = await query(`${TRIP_SELECT} WHERE t.id = $1`, [b.trip_id]);
  return { ...b, trip: (await withCities([trip]))[0] };
}

// الطلبات القادمة من البوت فقط (بسرّ الـ Webhook) تحمل معرّف تيلجرام
const isBot = (req) => req.get('x-bot-secret') === webhookSecret();

// سجل الأحداث: حجز وإلغاء. لا يُوقف الخادم إن فشل التسجيل
async function logEvent(kind, code, detail) {
  await query('INSERT INTO events (kind, code, detail) VALUES ($1, $2, $3)', [kind, code ?? null, detail ?? null]).catch(() => {});
}

app.post('/api/bookings', rateLimit('book', 15, 60_000), async (req, res) => {
  const { tripId, cityId, qty, name, phone } = req.body ?? {};
  const tgId = isBot(req) && Number(req.body?.tg_id) ? Number(req.body.tg_id) : null;
  const cleanName = String(name ?? '').trim();
  if (cleanName.length < 2 || cleanName.length > 60) throw new HttpError(400, 'أدخل اسماً صحيحاً');
  if (normDigits(phone).length < 8 || normDigits(phone).length > 15)
    throw new HttpError(400, 'رقم الهاتف غير صحيح');
  const count = Number(qty);
  if (!Number.isInteger(count) || count < 1 || count > 200) throw new HttpError(400, 'عدد المقاعد غير صالح');
  if (!Number.isInteger(Number(tripId)) || !Number.isInteger(Number(cityId))) throw new HttpError(400, 'بيانات غير صالحة');

  const code = await tx(async (t) => {
    // قفل صف الرحلة يسلسل الحجوزات المتزامنة عليها، فلا يتجاوز المجموع سعة الحافلة أبداً
    const [trip] = await t.query('SELECT * FROM trips WHERE id = $1 FOR UPDATE', [Number(tripId)]);
    if (!trip) throw new HttpError(404, 'الرحلة غير موجودة');
    const [car] = await t.query('SELECT active FROM carriers WHERE id = $1', [trip.carrier_id]);
    if (trip.status !== 'active' || !car?.active) throw new HttpError(400, 'هذه الرحلة غير متاحة للحجز');
    if (trip.departs_at <= nowLocal()) throw new HttpError(400, 'انطلقت هذه الرحلة بالفعل');
    const served = await t.query('SELECT 1 FROM carrier_cities WHERE carrier_id = $1 AND city_id = $2', [trip.carrier_id, Number(cityId)]);
    if (!served.length) throw new HttpError(400, 'هذه الشركة لا تسافر إلى الوجهة المختارة');

    const [{ booked }] = await t.query(
      "SELECT COALESCE(SUM(qty), 0)::int AS booked FROM bookings WHERE trip_id = $1 AND status = 'confirmed'",
      [trip.id]
    );
    const left = trip.seats_total - booked;
    if (count > left)
      throw new HttpError(409, left > 0 ? 'عدد المقاعد المطلوب غير متاح في هذه الرحلة. جرّب عدداً أقل.' : 'اكتملت هذه الرحلة.');

    const c = newCode();
    await t.query(
      'INSERT INTO bookings (code, trip_id, city_id, name, phone, qty, total, tg_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
      [c, trip.id, Number(cityId), cleanName, normDigits(phone), count, trip.price * count, tgId]
    );
    return c;
  });
  const made = await loadBooking(code);
  const via = sourceLabel(req);
  notifyOwner(`✅ حجز جديد ${via}\n${bookingSummary(made)}`);
  await logEvent('booking', code, `${count} مقعد · ${tgId ? 'بوت' : 'موقع'}`);
  res.status(201).json(made);
});

app.post('/api/bookings/lookup', rateLimit('lookup', 30, 60_000), async (req, res) => {
  const b = await loadBooking(req.body?.code ?? '');
  if (!b || !samePhone(b.phone, req.body?.phone)) throw new HttpError(404, 'لم نجد حجزاً بهذه البيانات');
  res.json(b);
});

// حجوزات الزبون المرتبطة بحسابه في تيلجرام (للبوت فقط)
app.get('/api/bot/my-bookings', async (req, res) => {
  if (!isBot(req)) return res.sendStatus(403);
  const rows = await query('SELECT code FROM bookings WHERE tg_id = $1 ORDER BY id DESC LIMIT 10', [Number(req.query.tg)]);
  const out = [];
  for (const r of rows) out.push(await loadBooking(r.code));
  res.json(out.filter(Boolean));
});

// ركاب الرحلة (للبوت، وللمالك فقط)
app.get('/api/bot/trip-passengers', async (req, res) => {
  if (!isBot(req)) return res.sendStatus(403);
  const rows = await query(
    "SELECT code, name, phone, qty FROM bookings WHERE trip_id = $1 AND status <> 'cancelled' ORDER BY id",
    [Number(req.query.trip)]
  );
  res.json(rows);
});

app.post('/api/bookings/cancel', rateLimit('cancel', 15, 60_000), async (req, res) => {
  const b = await loadBooking(req.body?.code ?? '');
  if (!b || !samePhone(b.phone, req.body?.phone)) throw new HttpError(404, 'لم نجد حجزاً بهذه البيانات');
  if (b.status === 'cancelled') throw new HttpError(400, 'الحجز ملغى مسبقاً');
  if (addMinutes(nowLocal(), 120) >= b.trip.departs_at)
    throw new HttpError(400, 'لا يمكن الإلغاء قبل أقل من ساعتين من الانطلاق');
  await query("UPDATE bookings SET status = 'cancelled' WHERE id = $1", [b.id]);
  const done = await loadBooking(b.code);
  const via = sourceLabel(req);
  await logEvent('cancel', b.code, via);
  notifyOwner(`❌ إلغاء حجز ${via}\n${bookingSummary(done)}\n\nعادت المقاعد للبيع.`);
  res.json(done);
});

// ---------- لوحة الإدارة ----------
app.use('/api/admin', admin);

app.use('/api', (req, res, next) => next(new HttpError(404, 'غير موجود')));

// ---------- الواجهة الثابتة (/admin يخدم admin.html) ----------
app.use(express.static(path.join(__dirname, 'public'), { maxAge: '1h', extensions: ['html'] }));

// ---------- معالج الأخطاء ----------
app.use((err, req, res, next) => {
  if (err instanceof SyntaxError) err = new HttpError(400, 'بيانات غير صالحة');
  const status = err.status || 500;
  if (status === 500) console.error(err);
  res.status(status).json({ error: status === 500 ? 'خطأ في الخادم' : err.message });
});

async function refreshTrips() {
  await ensureTrips(14);
}

// قد تحتاج قاعدة Neon المجانية لحظات لتستيقظ، فنعيد المحاولة قبل الاستسلام
for (let attempt = 1; ; attempt++) {
  try {
    await initSchema();
    await refreshTrips();
    break;
  } catch (e) {
    console.error(`تعذّر الاتصال بقاعدة البيانات (محاولة ${attempt}/4): ${e.message}`);
    if (attempt >= 4) {
      console.error('تحقق من قيمة DATABASE_URL في إعدادات البيئة.');
      process.exit(1);
    }
    await new Promise((r) => setTimeout(r, 3000 * attempt));
  }
}
setInterval(() => refreshTrips().catch((e) => console.error('ensureTrips failed:', e.message)), 6 * 3600e3).unref();

// مسار استقبال تحديثات تيلجرام (Webhook)، يتحقق من السر الذي سجّلناه عند تيلجرام
app.post('/telegram', (req, res) => {
  if (req.get('x-telegram-bot-api-secret-token') !== webhookSecret()) return res.sendStatus(403);
  res.sendStatus(200);
  handleUpdate(req.body).catch((e) => console.error('telegram:', e.message));
});

const port = Number(process.env.PORT) || 3000;
app.listen(port, '0.0.0.0', () => console.log(`دروب يعمل على المنفذ ${port} (قاعدة البيانات: ${dbKind})`));
startBot(port); // يعمل فقط إذا وُجد TELEGRAM_BOT_TOKEN
